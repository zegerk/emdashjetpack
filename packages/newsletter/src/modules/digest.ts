import { validatedStorage, z } from "../../../shared/src/validated-storage.ts";
import type { ContentStateChangeEvent, PluginContext } from "emdash/plugin";

import { sha256Hex, SubscriberRecordSchema } from "../../../shared/src/index.ts";
import { NewsletterLocaleSchema } from "../../../shared/src/schemas.ts";
import { loadNewsletterConfig } from "./config.js";
import { subscribers, subscriptionLink } from "./subscription-links.js";

export const DIGEST_TASK = "send-publish-digests";
const BATCH_SIZE = 5;
const MAX_ATTEMPTS = 3;
const BATCH_CLAIM_MS = 120_000;

const pendingRecipientSchema = z.object({ id: z.string(), attempts: z.number() });

const jobsSchema = z.looseObject({
  collection: z.string(),
  entryId: z.string(),
  locale: NewsletterLocaleSchema.optional(),
  title: z.string(),
  listId: z.string(),
  createdAt: z.string(),
  status: z.enum(["queued", "completed"]),
  claimedUntil: z.number(),
  pending: z.array(pendingRecipientSchema),
  inFlight: pendingRecipientSchema.nullable(),
  sent: z.number(),
  failed: z.number(),
  skipped: z.number(),
  uncertain: z.number(),
  omittedByLimit: z.number().optional(),
});

type DigestJob = z.infer<typeof jobsSchema>;

export function recordDigestFailure(
  job: Pick<DigestJob, "pending" | "failed">,
  recipient: z.infer<typeof pendingRecipientSchema>,
): void {
  if (recipient.attempts < MAX_ATTEMPTS) {
    job.pending.push(recipient);
  } else {
    job.failed += 1;
  }
}

function jobs(ctx: PluginContext) {
  return validatedStorage(ctx.storage.digest_jobs, jobsSchema);
}

export async function recentDigestJobs(ctx: PluginContext) {
  const { items } = await jobs(ctx).query({ orderBy: { createdAt: "desc" }, limit: 10 });
  return items.map(({ data }) => data);
}

export async function schedulePublishDigests(ctx: PluginContext): Promise<void> {
  await ctx.cron?.schedule(DIGEST_TASK, { schedule: "* * * * *" });
}

export async function enqueuePublishDigest(
  ctx: PluginContext,
  event: ContentStateChangeEvent,
): Promise<void> {
  const { digest } = await loadNewsletterConfig(ctx);
  const { collection, content } = event;
  if (!digest.enabled || !digest.collections.includes(collection)) {
    return;
  }
  if (typeof content.id !== "string" || !content.id) {
    return;
  }

  // An already-active installation can receive this hook without reactivation after an update.
  if (ctx.cron && !(await ctx.cron.list()).some(({ name }) => name === DIGEST_TASK)) {
    await schedulePublishDigests(ctx);
  }

  const collectionStorage = subscribers(ctx);
  const parsed = NewsletterLocaleSchema.safeParse(content.locale);
  const locale = parsed.success ? parsed.data : undefined;
  // Missing preferences include pre-upgrade subscribers. Never guess a missing post locale.
  const audiences = locale ? [locale, null] : [null];
  const pending: DigestJob["pending"] = [];
  let omittedByLimit = 0;
  for (const preference of audiences) {
    const where = { status: "confirmed", listId: digest.listId, locale: preference };
    const remaining = digest.maxRecipients - pending.length;
    if (remaining === 0) {
      omittedByLimit += await collectionStorage.count(where);
      continue;
    }
    const { items } = await collectionStorage.query({ where, limit: remaining });
    for (const { id } of items) {
      pending.push({ id, attempts: 0 });
    }
    if (items.length === remaining) {
      omittedByLimit += Math.max(0, (await collectionStorage.count(where)) - remaining);
    }
  }
  if (pending.length === 0) {
    return;
  }

  const data = content.data;
  const title =
    (data && typeof data === "object" && "title" in data ? data.title : undefined) ?? content.title;
  const id = await sha256Hex(
    JSON.stringify([collection, content.id, content.publishedAt ?? null, content.version ?? null]),
  );
  await jobs(ctx).compareAndSet(id, null, {
    collection,
    entryId: content.id,
    ...(locale && { locale }),
    title: typeof title === "string" ? title : "New post",
    listId: digest.listId,
    createdAt: new Date().toISOString(),
    status: "queued",
    claimedUntil: 0,
    pending,
    inFlight: null,
    sent: 0,
    failed: 0,
    skipped: 0,
    uncertain: 0,
    omittedByLimit,
  });
}

export async function deliverPublishDigests(ctx: PluginContext): Promise<void> {
  const { email, content } = ctx;
  if (!email || !content?.getPublicUrl || !(await loadNewsletterConfig(ctx)).digest.enabled) {
    return;
  }

  const queue = jobs(ctx);
  const now = Date.now();
  const {
    items: [item],
  } = await queue.query({
    where: { status: "queued", claimedUntil: { lte: now } },
    orderBy: { createdAt: "asc" },
    limit: 1,
  });
  if (!item) {
    return;
  }

  const { id } = item;
  const current = await queue.getVersioned(id);
  if (!current || current.value.status !== "queued" || current.value.claimedUntil > now) {
    return;
  }

  const job = current.value;
  job.claimedUntil = now + BATCH_CLAIM_MS;
  const claim = await queue.compareAndSet(id, current.revision, job);
  if (!claim.applied) {
    return;
  }

  // Every checkpoint is fenced by the current storage revision.
  let revision = claim.revision;
  async function saveProgress() {
    const result = await queue.compareAndSet(id, revision, job);
    if (!result.applied) {
      throw new Error("Newsletter digest batch claim changed.");
    }
    revision = result.revision;
  }

  if (job.inFlight) {
    // The host email API has no idempotency key. An interrupted send has an unknown outcome.
    job.uncertain += 1;
    job.inFlight = null;
    await saveProgress();
  }

  const publicUrl = await content.getPublicUrl(job.collection, job.entryId);
  if (!publicUrl) {
    job.skipped += job.pending.length;
    job.pending = [];
  }

  const batch = job.pending.slice(0, BATCH_SIZE);
  for (const recipient of batch) {
    const subscriber = SubscriberRecordSchema.safeParse(await subscribers(ctx).get(recipient.id));
    job.pending.shift();
    if (
      !publicUrl ||
      !subscriber.success ||
      subscriber.data.status !== "confirmed" ||
      subscriber.data.listId !== job.listId ||
      (subscriber.data.locale !== undefined && subscriber.data.locale !== job.locale)
    ) {
      job.skipped += 1;
      await saveProgress();
      continue;
    }

    const siteName = ctx.site.name || "this site";
    const unsubscribe = subscriptionLink(
      ctx,
      "unsubscribe",
      subscriber.data.unsubscribeToken,
      URL.canParse(publicUrl) ? publicUrl : undefined,
    );
    const message = {
      to: subscriber.data.email,
      subject: `New on ${siteName}: ${job.title}`,
      text: `${siteName} published: ${job.title}\n\n${publicUrl}\n\nUnsubscribe: ${unsubscribe}\n`,
    };

    recipient.attempts += 1;
    job.inFlight = recipient;
    await saveProgress();
    try {
      await email.send(message);
      job.sent += 1;
    } catch {
      recordDigestFailure(job, recipient);
    }
    job.inFlight = null;
    await saveProgress();
  }

  job.claimedUntil = 0;
  if (job.pending.length === 0) {
    job.status = "completed";
  }
  await saveProgress();
  if (job.status === "completed" && (job.failed || job.uncertain)) {
    ctx.log.warn("Newsletter digest completed with delivery issues", {
      collection: job.collection,
      entryId: job.entryId,
      sent: job.sent,
      failed: job.failed,
      uncertain: job.uncertain,
    });
  }
}
