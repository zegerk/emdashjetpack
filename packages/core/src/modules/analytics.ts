import { AnalyticsBeaconSchema, STORAGE_KEYS, sha256Hex } from "../../../shared/src/index.ts";
import { pluginRoute } from "emdash/plugin";
import type { PluginContext } from "emdash/plugin";

import { loadCoreConfig } from "./config.js";

function utcDateKey(): string {
  return new Date().toISOString().slice(0, 10);
}

export const ANALYTICS_PRUNE_TASK = "prune-analytics";
const analyticsPrefix = "ana:rollup:";

export async function pageviewsToday(ctx: PluginContext) {
  const rows = await ctx.kv.list(`${analyticsPrefix}${utcDateKey()}:`);
  const paths: Array<{ path: string; views: number }> = [];
  let total = 0;
  for (const { value } of rows) {
    const row = value;
    if (
      !row ||
      typeof row !== "object" ||
      !("path" in row) ||
      !("views" in row) ||
      typeof row.path !== "string" ||
      typeof row.views !== "number"
    ) {
      continue;
    }
    if (!Number.isSafeInteger(row.views) || row.views < 1) {
      continue;
    }
    total += row.views;
    paths.push({ path: row.path, views: row.views });
  }
  paths.sort((a, b) => b.views - a.views || a.path.localeCompare(b.path));
  return { total, paths: paths.slice(0, 5) };
}

export async function pruneAnalytics(ctx: PluginContext): Promise<void> {
  const { analytics } = await loadCoreConfig(ctx);
  const cutoff = new Date();
  cutoff.setUTCDate(cutoff.getUTCDate() - (analytics.retentionDays - 1));
  const firstDate = cutoff.toISOString().slice(0, 10);
  const expired = (await ctx.kv.list(analyticsPrefix))
    .filter(({ key }) => key.slice(analyticsPrefix.length, analyticsPrefix.length + 10) < firstDate)
    .slice(0, 25);
  await Promise.all(expired.map(({ key }) => ctx.kv.delete(key)));
}

async function incrementPathViews(ctx: PluginContext, path: string): Promise<number> {
  const date = utcDateKey();
  const pathHash = await sha256Hex(path);
  const key = STORAGE_KEYS.analyticsDailyRollup(date, pathHash);
  for (let attempt = 0; attempt < 12; attempt++) {
    const current = await ctx.kv.getVersioned<{ views: number }>(key);
    const views = (current?.value.views ?? 0) + 1;
    const written = await ctx.kv.compareAndSet(key, current?.revision ?? null, {
      path,
      views,
      date,
    });
    if (written.applied) {
      return views;
    }
  }
  throw new Error("Analytics counter busy. Please retry.");
}

export const beaconRoute = pluginRoute({
  public: true,
  methods: ["POST"],
  request: { body: "json", maxBytes: 8192 },
  handler: async (routeCtx, ctx) => {
    const config = await loadCoreConfig(ctx);
    if (!config.modules.analytics) {
      return { accepted: false, reason: "module_disabled" };
    }

    const parsed = AnalyticsBeaconSchema.safeParse(routeCtx.input);
    if (!parsed.success) {
      return { accepted: false, reason: "invalid_payload" };
    }

    const [path] = parsed.data.path.split(/[?#]/, 1);
    if (!path?.startsWith("/") || path.startsWith("//")) {
      return { accepted: false, reason: "invalid_payload" };
    }
    if (config.analytics.excludePaths.some((prefix) => path.startsWith(prefix))) {
      return { accepted: false, reason: "excluded_path" };
    }

    const views = await incrementPathViews(ctx, path);
    ctx.log.debug("analytics beacon", { path, views });
    return { accepted: true };
  },
});
