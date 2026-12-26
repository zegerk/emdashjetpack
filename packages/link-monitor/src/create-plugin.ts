import type { ContentStateChangeEvent, PluginContext, SandboxedPlugin } from "emdash/plugin";
import { pluginRoute } from "emdash/plugin";

import { backfillPublishedEntries } from "../../shared/src/backfill.ts";
import { extractContentLinks } from "../../shared/src/content-links.ts";

import { createReportRoute } from "./admin/report.js";
import { seoChecklist } from "./admin/seo-checklist.js";
import type { LinkCheckResult } from "./check-links.js";
import {
  INCOMING_LINK_GENERATION,
  incomingLinkGeneration,
  syncIncomingLinks,
} from "./incoming-links.js";
import { entryLinksKey, linkStatusKey } from "./keys.js";
import { drainDueChecks, getIndexedLink, updateLinkReference } from "./link-index.js";
import type { LinkMonitorNetworkPolicy } from "./network-policy.js";

const CRON_TASK_NAME = "check-links";
const BACKFILL_TASK = "backfill-links";
const BACKFILL_DONE = "state:link-index-complete";

async function indexPublishedEntry(
  ctx: PluginContext,
  event: ContentStateChangeEvent,
  policy: LinkMonitorNetworkPolicy,
): Promise<void> {
  const id = typeof event.content.id === "string" ? event.content.id : "";
  if (!id) {
    return;
  }

  const fieldData =
    typeof event.content.data === "object" &&
    event.content.data !== null &&
    !Array.isArray(event.content.data)
      ? event.content.data
      : event.content;

  const publicUrl = await ctx.content?.getPublicUrl?.(event.collection, id);
  const links = extractContentLinks(fieldData, publicUrl);
  await syncEntryLinks(ctx, policy, event.collection, id, links);
}

async function syncEntryLinks(
  ctx: PluginContext,
  policy: LinkMonitorNetworkPolicy,
  collection: string,
  id: string,
  { urls, links }: Pick<ReturnType<typeof extractContentLinks>, "urls" | "links">,
): Promise<void> {
  const key = entryLinksKey(collection, id);
  const previous = await ctx.kv.get<{
    urls: Array<string>;
    links?: Array<string>;
    siteUrl?: string;
  }>(key);
  const current = new Set(urls);
  for (const url of new Set([...(previous?.urls ?? []), ...urls])) {
    await updateLinkReference(ctx, policy, url, { collection, id }, current.has(url));
  }
  await syncIncomingLinks(
    ctx,
    { collection, id },
    previous?.links ?? [],
    links,
    previous?.siteUrl ?? ctx.site.url,
  );
  if (urls.length) {
    await ctx.kv.set(key, {
      urls,
      links,
      siteUrl: ctx.site.url,
      scannedAt: new Date().toISOString(),
    });
  } else {
    await ctx.kv.delete(key);
  }
}

export function createLinkMonitorPlugin(networkPolicy: LinkMonitorNetworkPolicy): SandboxedPlugin {
  const indexVersion = JSON.stringify([
    2,
    networkPolicy.mode === "allowlist" ? [...networkPolicy.allowedHosts].sort() : null,
  ]);

  return {
    hooks: {
      "plugin:activate": async (_event, ctx) => {
        if (!ctx.cron) {
          return;
        }
        await ctx.kv.delete(BACKFILL_DONE);
        await ctx.kv.set(INCOMING_LINK_GENERATION, crypto.randomUUID());
        await ctx.cron.schedule(CRON_TASK_NAME, { schedule: "0 * * * *" });
        await ctx.cron.schedule(BACKFILL_TASK, { schedule: "*/5 * * * *" });
      },
      "plugin:deactivate": async (_event, ctx) => {
        await ctx.cron?.cancel(CRON_TASK_NAME);
        await ctx.cron?.cancel(BACKFILL_TASK);
      },
      "content:afterPublish": (event, ctx) => indexPublishedEntry(ctx, event, networkPolicy),
      "content:afterUnpublish": async ({ collection, content }, ctx) => {
        if (typeof content.id === "string") {
          await syncEntryLinks(ctx, networkPolicy, collection, content.id, { urls: [], links: [] });
        }
      },
      "content:afterDelete": async ({ collection, id }, ctx) => {
        await syncEntryLinks(ctx, networkPolicy, collection, id, { urls: [], links: [] });
      },
      cron: async (event, ctx) => {
        if (event.name !== BACKFILL_TASK && event.name !== CRON_TASK_NAME) {
          return;
        }
        const version = `${indexVersion}:${ctx.site.url ?? ""}:${await incomingLinkGeneration(ctx)}`;
        if ((await ctx.kv.get(BACKFILL_DONE)) !== version) {
          const backfillKey = `state:link-index-backfill:${version}`;
          const collections = ((await ctx.schema?.listCollections()) ?? [])
            .map(({ slug }) => slug)
            .sort();
          const complete = await backfillPublishedEntries(
            ctx,
            backfillKey,
            collections,
            (backfillCtx, entry) => indexPublishedEntry(backfillCtx, entry, networkPolicy),
          );
          if (complete) {
            await ctx.cron?.cancel(BACKFILL_TASK);
            await ctx.kv.set(BACKFILL_DONE, version);
          } else if (event.name !== BACKFILL_TASK) {
            await ctx.cron?.schedule(BACKFILL_TASK, { schedule: "*/5 * * * *" });
          }
        }
        if (event.name === BACKFILL_TASK) {
          return;
        }
        const clock = Date.parse(event.scheduledAt);
        const processed = await drainDueChecks(
          ctx,
          Number.isFinite(clock) ? clock : Date.now(),
          networkPolicy,
        );
        if (processed > 0) {
          ctx.log.debug("link checks completed", { processed });
        }
      },
    },
    routes: {
      admin: createReportRoute(BACKFILL_DONE, indexVersion),
      "seo-checklist": seoChecklist,
      catalog: pluginRoute({
        public: true,
        methods: ["GET"],
        request: { body: "none" },
        handler: async (routeCtx, ctx) => {
          const query = routeCtx.input as { collection?: string; id?: string };
          const collection = typeof query.collection === "string" ? query.collection : "";
          const id = typeof query.id === "string" ? query.id : "";
          if (
            !collection ||
            !id ||
            (await ctx.content?.get(collection, id))?.status !== "published"
          ) {
            return { urls: [] as Array<string> };
          }
          const row = await ctx.kv.get<{ urls: Array<string> }>(entryLinksKey(collection, id));
          return { urls: row?.urls ?? [] };
        },
      }),
      report: pluginRoute({
        public: true,
        methods: ["GET"],
        request: { body: "none" },
        handler: async (routeCtx, ctx) => {
          const query = routeCtx.input as { collection?: string; id?: string };
          const collection = typeof query.collection === "string" ? query.collection : "";
          const id = typeof query.id === "string" ? query.id : "";
          if (
            !collection ||
            !id ||
            (await ctx.content?.get(collection, id))?.status !== "published"
          ) {
            return { links: [] as Array<LinkCheckResult> };
          }
          const row = await ctx.kv.get<{ urls: Array<string> }>(entryLinksKey(collection, id));
          const urls = row?.urls ?? [];
          const links: Array<LinkCheckResult> = [];
          for (const url of urls) {
            const indexed = await getIndexedLink(ctx, url);
            const cached =
              indexed?.result ?? (await ctx.kv.get<LinkCheckResult>(linkStatusKey(url)));
            const check: LinkCheckResult = cached ?? {
              url,
              ok: false,
              statusCode: 0,
              checkedAt: "",
              error: "not_checked",
            };
            const { redirectedTo: _redirectedTo, ...publicResult } = check;
            links.push(publicResult);
          }
          return { links };
        },
      }),
      health: {
        handler: async (_routeCtx, ctx) => ({
          ok: true,
          pluginId: ctx.plugin.id,
          network: Boolean(ctx.http),
          networkPolicy: networkPolicy.mode,
        }),
      },
    },
  };
}
