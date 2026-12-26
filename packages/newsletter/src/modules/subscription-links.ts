import { pluginResponse, pluginRoute } from "emdash/plugin";
import type { PluginContext } from "emdash/plugin";

import { SubscriberRecordSchema } from "../../../shared/src/schemas.ts";
import { loadNewsletterConfig } from "./config.js";

type Action = "confirm" | "unsubscribe";
type ActionResult = "confirmed" | "unsubscribed" | "invalid";
type SignupResult = "signup-received" | "invalid-email" | "signup-unavailable";
export const NEWSLETTER_FRAGMENT = "#jetpack-newsletter?";
export const tokenPattern = /^[a-f0-9]{48}$/;

export function subscribers(ctx: PluginContext) {
  const collection = ctx.storage.subscribers;
  if (!collection) {
    throw new Error("The subscribers collection is unavailable");
  }
  return collection;
}

export function newsletterRoutePath(ctx: PluginContext, route: string) {
  return `/_emdash/api/plugins/${encodeURIComponent(ctx.plugin.id)}/${route}`;
}

export function subscriptionLink(
  ctx: PluginContext,
  action: Action,
  token: string,
  requestUrl?: string,
): string {
  const path = ctx.url(newsletterRoutePath(ctx, action));
  const url = requestUrl ? new URL(path, requestUrl).href : path;
  return `${url}?${new URLSearchParams({ token })}`;
}

export function newsletterRedirect(
  signupPage: string,
  query: { action: Action; token: string } | { result: ActionResult | SignupResult },
) {
  const params = new URLSearchParams(query);
  // Existing sites can keep their Astro page until a standalone signup page is configured.
  // The standalone page receives email tokens in the fragment, outside its HTTP request.
  const location = signupPage
    ? `${signupPage}${NEWSLETTER_FRAGMENT}${params}`
    : `/jetpack/newsletter?${params}`;
  return pluginResponse({
    status: 303,
    headers: { Location: location },
  });
}

export function subscriptionLinkRoute(action: Action) {
  return pluginRoute({
    public: true,
    methods: ["GET"],
    request: { body: "none" },
    response: "raw",
    handler: async ({ input }, ctx) => {
      const { signupPage } = await loadNewsletterConfig(ctx);
      const token = input.token;
      return typeof token === "string" && tokenPattern.test(token)
        ? newsletterRedirect(signupPage, { action, token })
        : newsletterRedirect(signupPage, { result: "invalid" });
    },
  });
}

export const subscriptionActionRoute = pluginRoute({
  public: true,
  methods: ["POST"],
  request: { body: "form-data", maxBytes: 1024 },
  response: "raw",
  handler: async ({ input }, ctx) => {
    const { signupPage } = await loadNewsletterConfig(ctx);
    const respond = (result: ActionResult) => newsletterRedirect(signupPage, { result });
    const action = input.entries.find((entry) => entry.name === "action");
    const token = input.entries.find((entry) => entry.name === "token");
    if (
      action?.kind !== "text" ||
      (action.value !== "confirm" && action.value !== "unsubscribe") ||
      token?.kind !== "text" ||
      !tokenPattern.test(token.value)
    ) {
      return respond("invalid");
    }

    const confirming = action.value === "confirm";
    const field = confirming ? "confirmToken" : "unsubscribeToken";
    const collection = subscribers(ctx);
    const {
      items: [row],
    } = await collection.query({ where: { [field]: token.value }, limit: 1 });
    if (!row) {
      return respond("invalid");
    }

    for (let attempt = 0; attempt < 4; attempt++) {
      const current = await collection.getVersioned(row.id);
      if (!current) {
        return respond("invalid");
      }
      const parsed = SubscriberRecordSchema.safeParse(current.value);
      if (!parsed.success) {
        return respond("invalid");
      }
      const subscriber = parsed.data;
      if (subscriber[field] !== token.value) {
        return respond("invalid");
      }
      if (confirming && subscriber.status !== "pending") {
        return respond("invalid");
      }
      if (!confirming && subscriber.status === "unsubscribed") {
        return respond("unsubscribed");
      }
      const now = new Date().toISOString();
      const { confirmToken: _usedToken, ...record } = subscriber;
      const result = confirming ? "confirmed" : "unsubscribed";
      const updated = await collection.compareAndSet(row.id, current.revision, {
        ...record,
        status: result,
        updatedAt: now,
        ...(confirming ? { confirmedAt: now } : null),
      });
      if (updated.applied) {
        return respond(result);
      }
    }
    throw new Error("Subscription changed. Please try again.");
  },
});
