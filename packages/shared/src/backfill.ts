import type { ContentStateChangeEvent, PluginContext } from "emdash/plugin";

interface BackfillPosition {
  collection: string;
  cursor?: string;
}

/** Process one page so content, taxonomy, and storage calls fit the sandbox invocation budget. */
export async function backfillPublishedEntries(
  ctx: PluginContext,
  key: string,
  collections: Array<string>,
  index: (ctx: PluginContext, event: ContentStateChangeEvent) => Promise<void>,
): Promise<boolean> {
  const [first] = collections;
  if (!ctx.content || !first) {
    return true;
  }
  const saved = await ctx.kv.get<BackfillPosition>(key);
  const position: BackfillPosition =
    saved && collections.includes(saved.collection) ? saved : { collection: first };

  const page = await ctx.content.list(position.collection, {
    where: { status: "published" },
    limit: 4,
    ...(position.cursor ? { cursor: position.cursor } : null),
  });
  for (const entry of page.items) {
    await index(ctx, { collection: position.collection, content: { ...entry } });
  }

  if (page.cursor) {
    await ctx.kv.set(key, { collection: position.collection, cursor: page.cursor });
    return false;
  }
  const next = collections[collections.indexOf(position.collection) + 1];
  if (next) {
    await ctx.kv.set(key, { collection: next });
    return false;
  }
  await ctx.kv.delete(key);
  return true;
}
