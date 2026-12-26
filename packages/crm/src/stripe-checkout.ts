import { parse as valParse, safeParseCrm } from "../../shared/src/crm-validation.js";
import type { PluginContext } from "emdash/plugin";
import { billingPortalUrl } from "./invoice-checkout-state.js";
import {
  stripeEvent,
  stripePage,
  stripeSession,
  stripeSessionId,
} from "../../shared/src/crm-billing.js";
import type { StripeSession, BillingInvoice } from "../../shared/src/crm-billing.js";

const sessionsUrl = "https://api.stripe.com/v1/checkout/sessions";
type Attempt = NonNullable<BillingInvoice["stripeCheckout"]>;

export const CHECKOUT_LIFETIME = 60 * 60;
export const STRIPE_API_WINDOW = 25 * 60;
export const stripeTime = () => Math.floor(Date.now() / 1000);

export async function stripeKey(ctx: PluginContext) {
  const key = await ctx.settings.get<string>("stripeCheckoutKey");
  if (typeof key === "string" && /^(sk|rk)_(test|live)_[a-zA-Z0-9]+$/.test(key)) {
    return key;
  }
}

export async function stripeCredentials(ctx: PluginContext) {
  const [key, secret, portalUrl] = await Promise.all([
    stripeKey(ctx),
    ctx.settings.get<string>("stripeWebhookSecret"),
    billingPortalUrl(ctx, true),
  ]);
  if (!key || typeof secret !== "string" || !secret.startsWith("whsec_") || !portalUrl) {
    return;
  }
  return { key, portalUrl, live: key.includes("_live_") };
}

export async function stripeRequest(
  ctx: PluginContext,
  key: string,
  url: string,
  init?: RequestInit,
) {
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Bearer ${key}`);
  headers.set("Stripe-Version", "2026-11-18.endive");
  if (!ctx.http) {
    throw new Error("Stripe Checkout requires network access.");
  }
  const response = await ctx.http.fetch(url, { ...init, headers, redirect: "error" });
  if (!response.ok) {
    throw new Error("Stripe Checkout request failed.");
  }
  return response.json() as Promise<unknown>;
}

export async function openStripeSession(
  ctx: PluginContext,
  key: string,
  id: string,
  invoice: BillingInvoice,
  attempt: Attempt,
) {
  const portal = new URL(attempt.portalUrl);
  portal.searchParams.set("document", id);
  const cancel = new URL(portal);
  portal.searchParams.set("checkout", "returned");
  cancel.searchParams.set("checkout", "canceled");
  const body = new URLSearchParams({
    mode: "payment",
    "payment_method_types[0]": "card",
    "adaptive_pricing[enabled]": "false",
    "line_items[0][price_data][currency]": invoice.currency.toLowerCase(),
    "line_items[0][price_data][product_data][name]": `Invoice INV-${id.toUpperCase()}`,
    "line_items[0][price_data][unit_amount]": String(attempt.amount),
    "line_items[0][quantity]": "1",
    "metadata[jetpack_crm_invoice]": id,
    "metadata[jetpack_crm_attempt]": attempt.id,
    client_reference_id: id,
    customer_email: attempt.payerEmail ?? invoice.recipient.email,
    expires_at: String(attempt.expiresAt),
    success_url: portal.href,
    cancel_url: cancel.href,
  });
  const result = await stripeRequest(ctx, key, sessionsUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Idempotency-Key": `jetpack-crm-${attempt.id}`,
    },
    body: body.toString(),
  });
  return valParse(stripeSession, result);
}

export async function getStripeSession(ctx: PluginContext, key: string, id: string) {
  const result = await stripeRequest(ctx, key, `${sessionsUrl}/${valParse(stripeSessionId, id)}`);
  return valParse(stripeSession, result);
}

// Only search for a lost creation response once Stripe would reject a new Session at this expiry.
export async function recoverStripeSession(ctx: PluginContext, key: string, attempt: Attempt) {
  const params = new URLSearchParams({
    limit: "100",
    "created[gte]": String(attempt.expiresAt - CHECKOUT_LIFETIME - 300),
    "created[lte]": String(attempt.expiresAt),
  });
  for (let page = 0; page < 5; page++) {
    const result = valParse(stripePage, await stripeRequest(ctx, key, `${sessionsUrl}?${params}`));
    const session = result.data.find(
      ({ metadata }) => metadata?.jetpack_crm_attempt === attempt.id,
    );
    if (session) {
      return valParse(stripeSession, session);
    }
    if (!result.has_more) {
      return;
    }
    const last = result.data.at(-1)?.id;
    if (!last || last === params.get("starting_after")) {
      break;
    }
    params.set("starting_after", last);
  }
  throw new Error("Stripe Checkout search did not complete.");
}

export function stripeCheckoutUrl(session: StripeSession) {
  const url = session.url && URL.parse(session.url);
  if (
    url &&
    url.origin === "https://checkout.stripe.com" &&
    url.pathname.startsWith("/c/pay/") &&
    !url.username &&
    !url.password
  ) {
    return url.href;
  }
}

async function verifyStripeSignature(secret: string, header: string, payload: string) {
  const fields = header.split(",");
  const timestamp = fields.find((field) => field.startsWith("t="))?.slice(2);
  if (
    !timestamp ||
    !/^\d{1,10}$/.test(timestamp) ||
    Math.abs(stripeTime() - Number(timestamp)) > 300
  ) {
    return false;
  }
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  for (const field of fields.filter((value) => /^v1=[a-f0-9]{64}$/.test(value))) {
    const signature = Uint8Array.from(field.slice(3).match(/../g) ?? [], (hex) =>
      Number.parseInt(hex, 16),
    );
    if (
      await crypto.subtle.verify("HMAC", key, signature, encoder.encode(`${timestamp}.${payload}`))
    ) {
      return true;
    }
  }
  return false;
}

export async function readStripeEvent(
  ctx: PluginContext,
  headers: Record<string, string>,
  text: string,
) {
  const secret = await ctx.settings.get<string>("stripeWebhookSecret");
  const header = headers["stripe-signature"];
  if (
    typeof secret !== "string" ||
    !secret.startsWith("whsec_") ||
    !header ||
    header.length > 1024 ||
    !(await verifyStripeSignature(secret, header, text))
  ) {
    return;
  }
  try {
    return valParse(stripeEvent, JSON.parse(text));
  } catch {
    return;
  }
}

export function readStripeSession(value: unknown) {
  return safeParseCrm(stripeSession, value);
}
