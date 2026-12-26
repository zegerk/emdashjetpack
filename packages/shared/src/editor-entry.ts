import type { PluginContext } from "emdash/plugin";

/** Load the same saved field values the editor displays, including a staged revision. */
export async function getSavedEditorEntry(
  ctx: PluginContext,
  collection: string,
  id: string,
): Promise<Awaited<ReturnType<NonNullable<PluginContext["content"]>["get"]>>> {
  const entry = await ctx.content?.get(collection, id);
  if (!entry?.draftRevisionId) {
    return entry ?? null;
  }
  const draft = await ctx.content?.getRevision?.(collection, id, entry.draftRevisionId);
  if (!draft) {
    return entry;
  }
  const fields = Object.entries(draft.data).filter(([key]) => !key.startsWith("_"));
  return { ...entry, data: { ...entry.data, ...Object.fromEntries(fields) } };
}

/** Use the real published route, or the collection path when a draft route can be determined. */
export async function getEditorPageUrl(
  ctx: PluginContext,
  collection: string,
  entry: { id: string; slug: string | null; locale: string | null },
): Promise<string | null> {
  const published = await ctx.content?.getPublicUrl?.(collection, entry.id);
  if (published) {
    return published;
  }
  if (!ctx.site.url || !entry.slug || (entry.locale && entry.locale !== ctx.site.locale)) {
    return null;
  }

  const schema = await ctx.schema?.getCollection(collection);
  if (!schema?.routable) {
    return null;
  }
  const pattern = schema.urlPattern ?? `/${encodeURIComponent(collection)}/{slug}`;
  const path = pattern
    .replaceAll("{slug}", encodeURIComponent(entry.slug))
    .replaceAll("{id}", encodeURIComponent(entry.id))
    .replaceAll(/\/{2,}/g, "/");
  // A new draft has no reliable publication date for dated permalinks.
  if (/[{}]/.test(path) || !path.startsWith("/")) {
    return null;
  }
  const suffix = ctx.site.trailingSlash === "always" && path !== "/" ? "/" : "";
  return ctx.url(path.replace(/\/$/, "") + suffix || "/");
}
