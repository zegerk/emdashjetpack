import { validatedStorage, z } from "../../shared/src/validated-storage.ts";
import type { PluginContext } from "emdash/plugin";

import { linkDestination } from "../../shared/src/content-links.ts";
import { sha256Hex } from "../../shared/src/index.ts";
import type { Entry } from "./link-index.js";

export const INCOMING_LINK_GENERATION = "state:incoming-link-generation";

export async function incomingLinkGeneration(ctx: PluginContext): Promise<string> {
  return (await ctx.kv.get<string>(INCOMING_LINK_GENERATION)) ?? "";
}

const incomingLinksSchema = z.looseObject({
  source: z.string(),
  destination: z.string(),
  generation: z.string(),
});

function incomingLinks(ctx: PluginContext) {
  return validatedStorage(ctx.storage.incoming_links, incomingLinksSchema);
}

function destinations(urls: Array<string>, siteUrl?: string): Set<string> {
  if (!siteUrl || !URL.canParse(siteUrl)) {
    return new Set();
  }
  const origin = new URL(siteUrl).origin;
  return new Set(
    urls.flatMap((url) => {
      const target = linkDestination(url);
      return target?.startsWith(origin + "/") ? [target] : [];
    }),
  );
}

export async function syncIncomingLinks(
  ctx: PluginContext,
  entry: Entry,
  previousUrls: Array<string>,
  urls: Array<string>,
  previousSiteUrl: string,
): Promise<void> {
  const previous = destinations(previousUrls, previousSiteUrl);
  const current = destinations(urls, ctx.site.url);
  const source = `${entry.collection}:${entry.id}`;
  const generation = await incomingLinkGeneration(ctx);
  for (const destination of new Set([...previous, ...current])) {
    const id = await sha256Hex(JSON.stringify([source, destination]));
    if (current.has(destination)) {
      await incomingLinks(ctx).put(id, { source, destination, generation });
    } else {
      await incomingLinks(ctx).delete(id);
    }
  }
}

export async function hasIncomingLinks(
  ctx: PluginContext,
  collection: string,
  entryId: string,
  url: string,
): Promise<boolean> {
  const source = `${collection}:${entryId}`;
  const destination = linkDestination(url);
  if (!destination) {
    return false;
  }
  const generation = await incomingLinkGeneration(ctx);
  const { items } = await incomingLinks(ctx).query({
    where: { destination, generation },
    limit: 2,
  });
  return items.some(({ data }) => data.source !== source);
}
