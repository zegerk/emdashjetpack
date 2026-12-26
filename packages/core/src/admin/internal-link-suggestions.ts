import { blocks } from "@emdash-cms/blocks/server";
import type { Block } from "@emdash-cms/blocks/server";
import { pluginRoute } from "emdash/plugin";

import { extractContentLinks, linkDestination } from "../../../shared/src/content-links.ts";
import { getEditorPageUrl, getSavedEditorEntry } from "../../../shared/src/editor-entry.ts";
import { loadCoreConfig } from "../modules/config.js";
import { rankRelatedPosts } from "../modules/related-posts.js";

export const internalLinkSuggestions = pluginRoute({
  methods: ["POST"],
  request: { body: "json" },
  handler: async ({ ui }, ctx) => {
    const entry = ui?.entry;
    if (!entry || !ctx.content?.getPublicUrl) {
      return { blocks: [] };
    }

    const config = await loadCoreConfig(ctx);
    if (
      !config.modules["related-posts"] ||
      !config.relatedPosts.collections.includes(entry.collection)
    ) {
      return {
        blocks: [
          blocks.context("Enable Related posts for this collection to see link suggestions."),
        ],
      };
    }

    const content = await getSavedEditorEntry(ctx, entry.collection, entry.id);
    if (!content) {
      return { blocks: [] };
    }
    const terms = (await ctx.taxonomies?.getEntryTerms(entry.collection, entry.id)) ?? [];
    const candidates = await rankRelatedPosts(ctx, {
      collection: entry.collection,
      id: entry.id,
      termIds: terms.map(({ id }) => id),
    });
    const pageUrl = await getEditorPageUrl(ctx, entry.collection, content);
    const { links, hasUnresolvedPageLinks } = extractContentLinks(
      content.data,
      pageUrl ?? ctx.site.url,
      Boolean(pageUrl),
    );
    const linked = new Set(links.map(linkDestination));
    const suggestions: Array<Block> = [];
    const limit = Math.min(config.relatedPosts.maxResults, 5);
    for (const candidate of candidates.slice(0, 20)) {
      const url = await ctx.content.getPublicUrl(entry.collection, candidate.id);
      if (!url || linked.has(linkDestination(url))) {
        continue;
      }
      suggestions.push(
        blocks.section(`${candidate.title || candidate.slug} · ${url}`.slice(0, 1800)),
      );
      if (suggestions.length >= limit) {
        break;
      }
    }

    return {
      blocks: [
        blocks.context(
          "Suggestions use the tags and links on the saved entry. Copy a destination into the editor to link to it.",
        ),
        ...(hasUnresolvedPageLinks
          ? [blocks.context("Page-relative links are checked once this entry has a public URL.")]
          : []),
        ...(suggestions.length
          ? suggestions
          : [blocks.context("No new destinations among the closest related entries.")]),
      ],
    };
  },
});
