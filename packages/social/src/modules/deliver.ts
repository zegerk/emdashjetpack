import type { PluginContext } from "emdash/plugin";
import { sha256Hex } from "../../../shared/src/index.ts";
import type { SocialConfig } from "../../../shared/src/index.ts";
import { loadSocialConfig } from "./config.js";
import { deliveries } from "./queue.js";
import type { SocialDelivery } from "./queue.js";

export const SYNDICATE_TASK = "social-syndicate";
const MAX_ATTEMPTS = 3;
const CLAIM_MS = 120_000;
const PUBLIC_URL_WAIT_MS = 24 * 60 * 60_000;

export function syndicationUrl(itemUrl: string, config: SocialConfig, destination: string): string {
  const url = new URL(itemUrl);
  url.searchParams.set("utm_source", config.utmSource);
  url.searchParams.set("utm_medium", config.utmMedium);
  url.searchParams.set("utm_campaign", config.utmCampaign);
  url.searchParams.set("utm_content", destination);
  return url.href;
}

export async function scheduleSocialSyndication(ctx: PluginContext): Promise<void> {
  await ctx.cron?.schedule(SYNDICATE_TASK, { schedule: "* * * * *" });
}

export async function deliverQueuedSyndication(ctx: PluginContext, clock: number): Promise<void> {
  const config = await loadSocialConfig(ctx);
  const { http, content } = ctx;
  if (!config.enabled || !http || !content?.getPublicUrl) {
    return;
  }

  const now = Number.isFinite(clock) ? clock : Date.now();
  const queue = deliveries(ctx);
  const { items } = await queue.query({
    where: { status: { in: ["pending", "sending"] }, dueAt: { lte: now } },
    orderBy: { dueAt: "asc" },
    limit: 5,
  });
  for (const { id } of items) {
    const current = await queue.getVersioned(id);
    if (!current || current.value.dueAt > now) {
      continue;
    }
    const item = current.value;
    if (item.status === "sending") {
      await queue.compareAndSet(id, current.revision, { ...item, status: "uncertain" });
      continue;
    }
    if (item.status !== "pending") {
      continue;
    }

    const destination = config.destinations.find(({ name }) => name === item.destination);
    if (!destination || (await sha256Hex(destination.url)) !== item.endpointHash) {
      await queue.compareAndSet(id, current.revision, { ...item, status: "failed" });
      continue;
    }

    const url = await content.getPublicUrl(item.collection, item.entryId);
    if (!url) {
      const entry = await content.get(item.collection, item.entryId);
      const createdAt = Date.parse(item.createdAt);
      let unavailableReason: SocialDelivery["unavailableReason"];
      if (entry?.status !== "published") {
        unavailableReason = "entry_unpublished";
      } else if (!Number.isFinite(createdAt) || now - createdAt >= PUBLIC_URL_WAIT_MS) {
        unavailableReason = "public_url_unavailable";
      }
      await queue.compareAndSet(
        id,
        current.revision,
        unavailableReason
          ? { ...item, status: "failed", unavailableReason }
          : { ...item, dueAt: now + 60_000 },
      );
      continue;
    }

    const sending: SocialDelivery = {
      ...item,
      status: "sending",
      dueAt: now + CLAIM_MS,
      attempts: item.attempts + 1,
    };
    const claim = await queue.compareAndSet(id, current.revision, sending);
    if (!claim.applied) {
      continue;
    }

    let response: Response;
    try {
      response = await http.fetch(destination.url, {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json", "Idempotency-Key": id },
        body: JSON.stringify({
          id,
          destination: destination.name,
          collection: item.collection,
          entryId: item.entryId,
          title: item.title,
          url: syndicationUrl(url, config, destination.name),
        }),
      });
    } catch {
      await queue.compareAndSet(id, claim.revision, { ...sending, status: "uncertain" });
      continue;
    }
    const retry =
      (response.status === 429 || response.status >= 500) && sending.attempts < MAX_ATTEMPTS;
    await queue.compareAndSet(id, claim.revision, {
      ...sending,
      status: response.ok ? "delivered" : retry ? "pending" : "failed",
      dueAt: now + sending.attempts * 60_000,
      lastHttpStatus: response.status,
    });
  }
}
