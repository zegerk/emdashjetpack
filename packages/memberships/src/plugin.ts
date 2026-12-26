import {
  MembershipVerifySchema,
  generateRandomToken,
  STORAGE_KEYS,
} from "../../shared/src/index.ts";
import type { PluginContext, SandboxedPlugin } from "emdash/plugin";
import { pluginRoute } from "emdash/plugin";

import { adminRoute } from "./admin/dashboard.js";
import { loadMembershipsConfig } from "./modules/config.js";
import { fetchDashcommerceSubscription, subscriptionIsActive } from "./modules/dashcommerce.js";
import { readMemberSession } from "./modules/session.js";

async function verifySubscriptionToken(requestUrl: string, ctx: PluginContext, input: unknown) {
  const parsed = MembershipVerifySchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false as const, error: "invalid_token" };
  }
  const config = await loadMembershipsConfig(ctx);

  const siteOrigin = new URL(ctx.site.url || requestUrl).origin;
  const state = await fetchDashcommerceSubscription(ctx, siteOrigin, parsed.data.token, config);
  if (!state.ok) {
    return { ok: false as const, error: state.error, status: state.status };
  }

  const active = subscriptionIsActive(state.subscription, config);
  return {
    ok: true as const,
    active,
    subscription: state.subscription,
    dashcommercePluginId: config.dashcommerce.pluginId,
  };
}

const plugin: SandboxedPlugin = {
  routes: {
    admin: adminRoute,
    verify: pluginRoute({
      public: true,
      methods: ["GET"],
      request: { body: "none" },
      handler: async (routeCtx, ctx) => {
        const token = new URL(routeCtx.request.url).searchParams.get("token") ?? undefined;
        return verifySubscriptionToken(routeCtx.request.url, ctx, { token });
      },
    }),
    "verify-json": pluginRoute({
      public: true,
      methods: ["POST"],
      request: { body: "json", maxBytes: 2048 },
      handler: ({ input, request }, ctx) => verifySubscriptionToken(request.url, ctx, input),
    }),
    "session-check": pluginRoute({
      public: true,
      methods: ["GET"],
      request: { body: "none" },
      handler: async (routeCtx, ctx) => {
        const sessionToken =
          new URL(routeCtx.request.url).searchParams.get("sessionToken") ?? undefined;
        const state = await readMemberSession(ctx, sessionToken);
        if (!state.ok) {
          return state;
        }
        if (!state.active) {
          return { ok: true, active: false, reason: state.reason };
        }
        return {
          ok: true,
          active: true,
          subscriptionId: state.session.subscriptionId,
          status: state.session.status,
          expiresAt: state.session.expiresAt,
        };
      },
    }),
    session: pluginRoute({
      public: true,
      methods: ["POST"],
      request: { body: "json" },
      handler: async (routeCtx, ctx) => {
        const config = await loadMembershipsConfig(ctx);
        const parsed = MembershipVerifySchema.safeParse(routeCtx.input);
        if (!parsed.success) {
          return { ok: false, error: "invalid_token" };
        }

        const siteOrigin = new URL(ctx.site.url || routeCtx.request.url).origin;
        const state = await fetchDashcommerceSubscription(
          ctx,
          siteOrigin,
          parsed.data.token,
          config,
        );
        if (!state.ok) {
          return { ok: false, error: state.error, status: state.status };
        }
        if (!subscriptionIsActive(state.subscription, config)) {
          return { ok: false, error: "subscription_inactive" };
        }

        const sessionToken = generateRandomToken(24);
        const expiresAt = new Date(Date.now() + config.sessionTtlSeconds * 1000).toISOString();
        await ctx.kv.set(STORAGE_KEYS.membershipSession(sessionToken), {
          subscriptionId: state.subscription.id,
          status: state.subscription.status,
          expiresAt,
        });

        return {
          ok: true,
          sessionToken,
          expiresAt,
          subscriptionId: state.subscription.id,
        };
      },
    }),
    health: {
      handler: async (_routeCtx, ctx) => ({
        ok: true,
        pluginId: ctx.plugin.id,
      }),
    },
  },
};

export default plugin;
