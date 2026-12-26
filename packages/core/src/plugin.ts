import type { SandboxedPlugin } from "emdash/plugin";

import { adminRoute } from "./admin/dashboard.js";
import { internalLinkSuggestions } from "./admin/internal-link-suggestions.js";
import { ANALYTICS_PRUNE_TASK, beaconRoute, pruneAnalytics } from "./modules/analytics.js";
import {
  backfillRelatedPosts,
  indexPublishedEntry,
  RELATED_BACKFILL_TASK,
  relatedRoute,
  removeRelatedEntry,
  restartRelatedBackfill,
} from "./modules/related-posts.js";

const plugin: SandboxedPlugin = {
  hooks: {
    "plugin:activate": async (_event, ctx) => {
      await restartRelatedBackfill(ctx);
      await ctx.cron?.schedule(ANALYTICS_PRUNE_TASK, { schedule: "*/15 * * * *" });
    },
    "plugin:deactivate": async (_event, ctx) => {
      await ctx.cron?.cancel(RELATED_BACKFILL_TASK);
      await ctx.cron?.cancel(ANALYTICS_PRUNE_TASK);
    },
    "content:afterPublish": (event, ctx) => indexPublishedEntry(ctx, event),
    "content:afterUnpublish": async ({ collection, content }, ctx) => {
      if (typeof content.id === "string") {
        await removeRelatedEntry(ctx, collection, content.id);
      }
    },
    "content:afterDelete": async ({ collection, id }, ctx) =>
      removeRelatedEntry(ctx, collection, id),
    cron: async ({ name }, ctx) => {
      if (name === RELATED_BACKFILL_TASK) {
        await backfillRelatedPosts(ctx);
      }
      if (name === ANALYTICS_PRUNE_TASK) {
        await pruneAnalytics(ctx);
      }
    },
  },
  routes: {
    admin: adminRoute,
    "internal-link-suggestions": internalLinkSuggestions,
    beacon: beaconRoute,
    related: relatedRoute,
    health: {
      handler: async (_routeCtx, ctx) => ({
        ok: true,
        pluginId: ctx.plugin.id,
      }),
    },
  },
};

export default plugin;
