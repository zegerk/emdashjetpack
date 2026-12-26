import type { ContentStateChangeEvent, SandboxedPlugin } from "emdash/plugin";

import { adminRoute } from "./admin/dashboard.js";
import { loadSocialConfig } from "./modules/config.js";
import {
  deliverQueuedSyndication,
  scheduleSocialSyndication,
  SYNDICATE_TASK,
} from "./modules/deliver.js";
import { enqueuePublishSyndication } from "./modules/queue.js";

function publishTitle(event: ContentStateChangeEvent): string {
  const data = event.content.data;
  const fromData = data && typeof data === "object" && "title" in data ? data.title : undefined;
  if (typeof fromData === "string" && fromData) {
    return fromData;
  }
  if (typeof event.content.title === "string" && event.content.title) {
    return event.content.title;
  }
  return "Untitled";
}

const plugin: SandboxedPlugin = {
  hooks: {
    "plugin:activate": (_event, ctx) => scheduleSocialSyndication(ctx),
    "plugin:deactivate": async (_event, ctx) => {
      await ctx.cron?.cancel(SYNDICATE_TASK);
    },
    cron: async ({ name, scheduledAt }, ctx) => {
      if (name === SYNDICATE_TASK) {
        await deliverQueuedSyndication(ctx, Date.parse(scheduledAt));
      }
    },
    "content:afterPublish": async (event, ctx) => {
      const config = await loadSocialConfig(ctx);
      const id = event.content.id;
      if (typeof id !== "string" || !id) {
        return;
      }
      await enqueuePublishSyndication(ctx, config, {
        collection: event.collection,
        id,
        publication: event.content.publishedAt ?? event.content.version ?? null,
        title: publishTitle(event),
      });
    },
  },
  routes: {
    admin: adminRoute,
    health: {
      handler: async (_routeCtx, ctx) => ({
        ok: true,
        pluginId: ctx.plugin.id,
      }),
    },
  },
};

export default plugin;
