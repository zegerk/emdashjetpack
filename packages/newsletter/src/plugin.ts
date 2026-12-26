import type { SandboxedPlugin } from "emdash/plugin";

import { adminRoute } from "./admin/dashboard.js";
import {
  deliverPublishDigests,
  DIGEST_TASK,
  enqueuePublishDigest,
  schedulePublishDigests,
} from "./modules/digest.js";
import { subscribeFormRoute, subscribeRoute } from "./modules/subscribe.js";
import { subscriptionActionRoute, subscriptionLinkRoute } from "./modules/subscription-links.js";

const plugin: SandboxedPlugin = {
  hooks: {
    "plugin:activate": (_event, ctx) => schedulePublishDigests(ctx),
    "plugin:deactivate": async (_event, ctx) => {
      await ctx.cron?.cancel(DIGEST_TASK);
    },
    "content:afterPublish": (event, ctx) => enqueuePublishDigest(ctx, event),
    cron: async ({ name }, ctx) => {
      if (name === DIGEST_TASK) {
        await deliverPublishDigests(ctx);
      }
    },
  },
  routes: {
    admin: adminRoute,
    subscribe: subscribeRoute,
    "subscribe-form": subscribeFormRoute,
    confirm: subscriptionLinkRoute("confirm"),
    unsubscribe: subscriptionLinkRoute("unsubscribe"),
    "subscription-action": subscriptionActionRoute,
    health: {
      handler: async (_routeCtx, ctx) => ({ ok: true, pluginId: ctx.plugin.id }),
    },
  },
};

export default plugin;
