import { RelatedIndexEntrySchema, STORAGE_KEYS } from "../../../shared/src/index.ts";
import type { RelatedIndexEntry } from "../../../shared/src/index.ts";
import type { ContentStateChangeEvent, PluginContext } from "emdash/plugin";
import { pluginRoute } from "emdash/plugin";

import { backfillPublishedEntries } from "../../../shared/src/backfill.ts";
import { loadCoreConfig } from "./config.js";

export const RELATED_BACKFILL_TASK = "backfill-related-posts";
const RELATED_BACKFILL_KEY = "state:related-backfill";

export async function restartRelatedBackfill(ctx: PluginContext): Promise<void> {
  await ctx.kv.delete(RELATED_BACKFILL_KEY);
  await ctx.cron?.schedule(RELATED_BACKFILL_TASK, { schedule: "*/5 * * * *" });
}

export async function backfillRelatedPosts(ctx: PluginContext): Promise<void> {
  const config = await loadCoreConfig(ctx);
  if (!config.modules["related-posts"]) {
    return;
  }
  const complete = await backfillPublishedEntries(
    ctx,
    RELATED_BACKFILL_KEY,
    config.relatedPosts.collections,
    writeRelatedEntry,
  );
  if (complete) {
    await ctx.cron?.cancel(RELATED_BACKFILL_TASK);
  }
}

export async function removeRelatedEntry(
  ctx: PluginContext,
  collection: string,
  id: string,
): Promise<void> {
  await ctx.kv.delete(STORAGE_KEYS.relatedIndexEntry(collection, id));
}

export async function indexPublishedEntry(
  ctx: PluginContext,
  event: ContentStateChangeEvent,
): Promise<void> {
  const config = await loadCoreConfig(ctx);
  if (!config.modules["related-posts"]) {
    return;
  }
  if (!config.relatedPosts.collections.includes(event.collection)) {
    return;
  }
  await writeRelatedEntry(ctx, event);
}

async function writeRelatedEntry(
  ctx: PluginContext,
  event: ContentStateChangeEvent,
): Promise<void> {
  const { id, data } = event.content;
  if (typeof id !== "string" || !id) {
    return;
  }
  const fieldTitle = data && typeof data === "object" && "title" in data ? data.title : undefined;

  let termIds: Array<string> = [];
  if (ctx.taxonomies) {
    try {
      const terms = await ctx.taxonomies.getEntryTerms(event.collection, id);
      termIds = terms.map((t) => t.id);
    } catch {
      termIds = [];
    }
  }

  const entry: RelatedIndexEntry = {
    collection: event.collection,
    id,
    slug: typeof event.content.slug === "string" ? event.content.slug : id,
    title:
      (typeof fieldTitle === "string" ? fieldTitle : undefined) ??
      (typeof event.content.title === "string" ? event.content.title : ""),
    termIds,
    publishedAt:
      typeof event.content.publishedAt === "string" ? event.content.publishedAt : undefined,
  };

  await ctx.kv.set(
    STORAGE_KEYS.relatedIndexEntry(event.collection, id),
    RelatedIndexEntrySchema.parse(entry),
  );
}

function scoreRelated(
  source: Pick<RelatedIndexEntry, "id" | "collection" | "termIds">,
  candidate: RelatedIndexEntry,
): number {
  if (source.id === candidate.id && source.collection === candidate.collection) {
    return -1;
  }
  const sourceTerms = new Set(source.termIds);
  let overlap = 0;
  for (const id of candidate.termIds) {
    if (sourceTerms.has(id)) {
      overlap += 1;
    }
  }
  return overlap;
}

export async function rankRelatedPosts(
  ctx: PluginContext,
  source: Pick<RelatedIndexEntry, "id" | "collection" | "termIds">,
) {
  const listed = await ctx.kv.list(`rel:idx:${source.collection}:`);
  const scored = [];
  for (const row of listed) {
    const parsed = RelatedIndexEntrySchema.safeParse(row.value);
    if (!parsed.success) {
      continue;
    }
    const candidate = parsed.data;
    const score = scoreRelated(source, candidate);
    if (score > 0) {
      scored.push({ id: candidate.id, slug: candidate.slug, title: candidate.title, score });
    }
  }
  return scored.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
}

export const relatedRoute = pluginRoute({
  public: true,
  methods: ["GET"],
  request: { body: "none" },
  handler: async (routeCtx, ctx) => {
    const config = await loadCoreConfig(ctx);
    if (!config.modules["related-posts"]) {
      return { items: [] as Array<{ id: string; slug: string; title: string; score: number }> };
    }

    const query = routeCtx.input as { collection?: string; id?: string };
    const collection = typeof query.collection === "string" ? query.collection : "posts";
    const id = typeof query.id === "string" ? query.id : "";
    if (
      !id ||
      !config.relatedPosts.collections.includes(collection) ||
      !ctx.content?.getPublicUrl
    ) {
      return { items: [] };
    }

    const rawSource = await ctx.kv.get<unknown>(STORAGE_KEYS.relatedIndexEntry(collection, id));
    const sourceParsed = RelatedIndexEntrySchema.safeParse(rawSource);
    if (!sourceParsed.success) {
      return { items: [] };
    }
    const source = sourceParsed.data;
    if (!(await ctx.content.getPublicUrl(collection, source.id))) {
      return { items: [] };
    }

    const scored = await rankRelatedPosts(ctx, source);
    const candidates = scored.slice(0, config.relatedPosts.maxResults);
    const items = await Promise.all(
      candidates.map(async (candidate) => {
        const url = await ctx.content?.getPublicUrl?.(collection, candidate.id);
        return url ? { ...candidate, url } : null;
      }),
    );
    return { items: items.filter((item) => item !== null) };
  },
});
