import { pluginResponse, pluginRoute } from "emdash/plugin";
import type { PluginContext } from "emdash/plugin";

import {
  generateRandomToken,
  NewsletterSubscribeSchema,
  sha256Hex,
  SubscriberRecordSchema,
} from "../../../shared/src/index.ts";
import { loadNewsletterConfig } from "./config.js";
import { newsletterRedirect, subscribers, subscriptionLink } from "./subscription-links.js";

async function subscribe(input: unknown, ctx: PluginContext, requestUrl: string) {
  const parsed = NewsletterSubscribeSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: "invalid_payload" };
  }
  if (!ctx.email) {
    return { ok: false, error: "email_unavailable" };
  }

  const email = parsed.data.email.toLowerCase();
  const collection = subscribers(ctx);
  const {
    items: [existing],
  } = await collection.query({ where: { email }, limit: 1 });
  const id = existing?.id ?? (await sha256Hex(email));
  const confirmToken = generateRandomToken();
  const url = subscriptionLink(ctx, "confirm", confirmToken, requestUrl);

  for (let attempt = 0; attempt < 4; attempt++) {
    const current = await collection.getVersioned(id);
    const prior = current && SubscriberRecordSchema.parse(current.value);
    if (prior && prior.listId !== parsed.data.listId) {
      return { ok: false, error: "list_mismatch" };
    }
    if (prior?.status === "confirmed") {
      return { ok: true, status: "confirmed" };
    }

    const now = new Date().toISOString();
    const record = SubscriberRecordSchema.parse({
      ...(prior ?? {
        email,
        listId: parsed.data.listId,
        unsubscribeToken: generateRandomToken(),
        createdAt: now,
      }),
      locale: parsed.data.locale,
      status: "pending",
      ...(prior?.status === "unsubscribed" && { unsubscribeToken: generateRandomToken() }),
      confirmToken,
      updatedAt: now,
    });
    const updated = await collection.compareAndSet(id, current?.revision ?? null, record);
    if (!updated.applied) {
      continue;
    }

    const site = ctx.site.name || "this site";
    await ctx.email.send({
      to: email,
      subject: `Confirm your subscription to ${site}`,
      text: `Open this link to confirm your subscription:\n\n${url}\n\nIf you did not request this, ignore this email.`,
    });
    return { ok: true, status: "pending" };
  }
  throw new Error("Subscription changed. Please try again.");
}

export const subscribeRoute = pluginRoute({
  public: true,
  methods: ["POST"],
  request: { body: "json", maxBytes: 2048 },
  handler: ({ input, request }, ctx) => subscribe(input, ctx, request.url),
});

export const subscribeFormRoute = pluginRoute({
  public: true,
  methods: ["POST"],
  request: { body: "form-data", maxBytes: 2048 },
  response: "raw",
  handler: async ({ input, request }, ctx) => {
    const { signupPage, digest } = await loadNewsletterConfig(ctx);
    if (!signupPage) {
      return pluginResponse({
        status: 503,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
        body: { kind: "text", value: "Newsletter signup is unavailable." },
      });
    }
    const email = input.entries.find((entry) => entry.name === "email");
    const trap = input.entries.find((entry) => entry.name === "website_url");
    if (trap && (trap.kind !== "text" || trap.value)) {
      return newsletterRedirect(signupPage, { result: "signup-received" });
    }
    const locale = input.entries.find((entry) => entry.name === "locale");
    const signup = {
      locale: locale?.kind === "text" ? locale.value : locale,
      email: email?.kind === "text" ? email.value.trim() : undefined,
      listId: digest.listId,
    };
    try {
      const result = await subscribe(signup, ctx, request.url);
      if (result.error === "invalid_payload") {
        return newsletterRedirect(signupPage, { result: "invalid-email" });
      }
      if (result.error !== "email_unavailable") {
        return newsletterRedirect(signupPage, { result: "signup-received" });
      }
    } catch {
      ctx.log.warn("Newsletter signup could not send a confirmation email.");
    }
    return newsletterRedirect(signupPage, { result: "signup-unavailable" });
  },
});
