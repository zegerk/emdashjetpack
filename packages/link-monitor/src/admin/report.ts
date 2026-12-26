import { blocks, elements } from "@emdash-cms/blocks/server";
import type { Block } from "@emdash-cms/blocks/server";
import { pluginRoute } from "emdash/plugin";
import type { PluginContext } from "emdash/plugin";

import { hasIncomingLinks, incomingLinkGeneration } from "../incoming-links.js";
import { getIndexedLink, indexedLinks, REPORT_GROUPS } from "../link-index.js";

const PAGE_SIZE = 10;

async function reportPage(ctx: PluginContext, after?: string, before?: string) {
  const boundary = after ? { gt: after } : before ? { lt: before } : undefined;
  const { items, hasMore } = await indexedLinks(ctx).query({
    where: {
      group: { in: Object.keys(REPORT_GROUPS).map(Number) },
      ...(boundary ? { sortKey: boundary } : null),
    },
    orderBy: { sortKey: before ? "desc" : "asc" },
    limit: PAGE_SIZE,
  });
  const rows = items.map(({ data }) => data);
  if (before) {
    rows.reverse();
  }
  return {
    rows,
    previous: before ? hasMore : Boolean(after),
    next: before ? true : hasMore,
  };
}

function pageOffset(requested: number, count: number): number {
  return Math.min(
    Math.floor(requested / PAGE_SIZE) * PAGE_SIZE,
    Math.floor(Math.max(count - 1, 0) / PAGE_SIZE) * PAGE_SIZE,
  );
}

async function orphanPage(
  ctx: PluginContext,
  collection: string | undefined,
  cursor: string | undefined,
  ready: boolean,
): Promise<Array<Block>> {
  const response: Array<Block> = [
    blocks.header("Entries without incoming links"),
    blocks.context(
      "Checks direct links from published entries. Menus, redirects and external sites are outside this report.",
    ),
  ];
  if (!ready) {
    response.push(
      blocks.context("Link indexing is in progress. Check again after the backfill completes."),
    );
  } else if (ctx.content?.getPublicUrl && ctx.schema && ctx.site.url) {
    const collections = (await ctx.schema.listCollections())
      .filter(({ routable }) => routable)
      .map(({ slug }) => slug)
      .sort();
    const slug = collection && collections.includes(collection) ? collection : collections[0];
    if (slug) {
      const next = collections[collections.indexOf(slug) + 1];
      const { items, cursor: nextCursor } = await ctx.content.list(slug, {
        where: { status: "published" },
        limit: 6,
        ...(slug === collection && cursor ? { cursor } : null),
      });
      response.push(blocks.context(`Collection: ${slug}`));
      for (const entry of items) {
        const url = await ctx.content.getPublicUrl(slug, entry.id);
        if (url && !(await hasIncomingLinks(ctx, slug, entry.id, url))) {
          const title = typeof entry.data.title === "string" ? entry.data.title : entry.slug;
          response.push(
            blocks.actions([
              elements.link((title || url).slice(0, 120), {
                kind: "content",
                collection: slug,
                id: entry.id,
              }),
            ]),
          );
        }
      }
      if (!response.some(({ type }) => type === "actions")) {
        response.push(blocks.context("No entries without incoming links on this page."));
      }
      if (nextCursor || next) {
        response.push(
          blocks.actions([
            elements.button("orphans", "Next", {
              value: nextCursor ? { collection: slug, cursor: nextCursor } : { collection: next },
            }),
          ]),
        );
      }
    }
  } else {
    response.push(blocks.context("Set the public site URL to check incoming links."));
  }
  response.push(blocks.actions([elements.button("report", "All links")]));
  return response;
}

export function createReportRoute(backfillDone: string, indexVersion: string) {
  return pluginRoute({
    methods: ["POST"],
    request: { body: "json" },
    handler: async ({ input }, ctx) => {
      const action =
        input &&
        typeof input === "object" &&
        "type" in input &&
        input.type === "block_action" &&
        "action_id" in input
          ? input.action_id
          : undefined;
      const value =
        action &&
        input &&
        typeof input === "object" &&
        "value" in input &&
        input.value &&
        typeof input.value === "object"
          ? input.value
          : {};
      if (action === "orphans") {
        const collection =
          "collection" in value && typeof value.collection === "string"
            ? value.collection
            : undefined;
        const cursor =
          "cursor" in value && typeof value.cursor === "string" ? value.cursor : undefined;
        const version = `${indexVersion}:${ctx.site.url ?? ""}:${await incomingLinkGeneration(ctx)}`;
        return {
          blocks: await orphanPage(
            ctx,
            collection,
            cursor,
            (await ctx.kv.get(backfillDone)) === version,
          ),
        };
      }
      const requested =
        "offset" in value && Number.isSafeInteger(value.offset)
          ? Math.max(0, Number(value.offset))
          : 0;
      const response: Array<Block> = [
        blocks.header("Link Monitor"),
        blocks.actions([elements.button("orphans", "Entries without incoming links")]),
      ];

      const selected =
        action === "entries" && "url" in value && typeof value.url === "string"
          ? await getIndexedLink(ctx, value.url)
          : undefined;
      if (selected) {
        const entryOffset = pageOffset(requested, selected.entries.length);
        response.push(blocks.context(selected.url.slice(0, 1800)));
        if (selected.result?.redirectedTo) {
          response.push(
            blocks.context(`Redirects to ${selected.result.redirectedTo}`.slice(0, 1800)),
          );
        }
        const entries = await Promise.all(
          selected.entries.slice(entryOffset, entryOffset + PAGE_SIZE).map(async (entry) => ({
            entry,
            content: await ctx.content?.get(entry.collection, entry.id),
          })),
        );
        for (const { entry, content } of entries) {
          if (content?.status !== "published") {
            continue;
          }
          const title = content.data?.title;
          const label =
            typeof title === "string" && title.trim() ? title : content.slug || entry.id;
          response.push(
            blocks.actions([elements.link(label.slice(0, 120), { kind: "content", ...entry })]),
          );
        }
        response.push(
          blocks.actions([
            elements.button("report", "All links"),
            ...(entryOffset > 0
              ? [
                  elements.button("entries", "Previous", {
                    value: { offset: entryOffset - PAGE_SIZE, url: selected.url },
                  }),
                ]
              : []),
            ...(entryOffset + PAGE_SIZE < selected.entries.length
              ? [
                  elements.button("entries", "Next", {
                    value: { offset: entryOffset + PAGE_SIZE, url: selected.url },
                  }),
                ]
              : []),
          ]),
        );
        return { blocks: response };
      }

      const before =
        "before" in value && typeof value.before === "string" ? value.before : undefined;
      const after =
        !before && "after" in value && typeof value.after === "string" ? value.after : undefined;
      const { rows, previous, next } = await reportPage(ctx, after, before);
      const first = rows[0];
      const last = rows.at(-1);
      if (!first || !last) {
        response.push(blocks.context("No link issues on this page."));
        if (before || after) {
          response.push(blocks.actions([elements.button("report", "All links")]));
        }
        return { blocks: response };
      }
      let previousGroup: number | undefined;
      for (const { url, entries, group, result } of rows) {
        const label =
          group === 0 || group === 1 || group === 2 || group === 4
            ? REPORT_GROUPS[group]
            : undefined;
        if (label && group !== previousGroup) {
          response.push(blocks.header(label));
        }
        previousGroup = group;
        const status = result?.redirectedTo
          ? `Redirects to ${result.redirectedTo.slice(0, 500)} · HTTP ${result.statusCode} · `
          : result?.statusCode
            ? `HTTP ${result.statusCode} · `
            : "";
        const entryLabel = entries.length === 1 ? "entry" : "entries";
        response.push(
          blocks.section(
            `${url.slice(0, 1800)} · ${status}${entries.length} published ${entryLabel}`,
            {
              accessory: elements.button("entries", "View entries", { value: { url } }),
            },
          ),
        );
      }
      const controls = [];
      if (previous) {
        controls.push(elements.button("report", "Previous", { value: { before: first.sortKey } }));
      }
      if (next) {
        controls.push(elements.button("report", "Next", { value: { after: last.sortKey } }));
      }
      if (controls.length) {
        response.push(blocks.actions(controls));
      }
      return { blocks: response };
    },
  });
}
