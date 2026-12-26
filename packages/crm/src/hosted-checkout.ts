import { crmInputMap, safeParseCrm } from "../../shared/src/crm-validation.js";
import type { PluginContext } from "emdash/plugin";

import type { BillingInvoice, InvoicePaymentProvider } from "../../shared/src/crm-billing.js";
import { formatAmount, parseAmount } from "./money.js";

export type HostedProvider = Exclude<InvoicePaymentProvider, "stripe">;
export type HostedAttempt = NonNullable<BillingInvoice["hostedCheckout"]>;

export const hostedProviders = ["paystack", "flutterwave"] as const;
const paystackMin = new Map([
  ["NGN", 5000],
  ["USD", 200],
  ["GHS", 10],
  ["ZAR", 100],
  ["KES", 300],
  ["XOF", 100],
]);
const flutterwaveCurrencies = new Set(
  "NGN USD GBP EUR KES GHS ZAR UGX TZS RWF XOF XAF ZMW MWK EGP".split(" "),
);
const wholeCurrencies = new Set(["UGX", "RWF", "XOF", "XAF"]);
const maximumAmount = 99_999_999;
const flutterwaveSessionMinutes = 60;

const api = {
  paystack: "https://api.paystack.co",
  flutterwave: "https://api.flutterwave.com/v3",
};

export function providerAcceptsAmount(
  provider: HostedProvider,
  invoice: BillingInvoice,
  amount: number,
) {
  if (invoice.precision !== (wholeCurrencies.has(invoice.currency) ? 0 : 2)) {
    return false;
  }
  if (provider === "paystack") {
    const minimum = paystackMin.get(invoice.currency);
    const subunits = paystackAmount(invoice, amount);
    return minimum !== undefined && subunits >= minimum && subunits <= maximumAmount;
  }
  return flutterwaveCurrencies.has(invoice.currency) && amount <= maximumAmount;
}

export async function hostedKey(ctx: PluginContext, provider: HostedProvider) {
  const key = await ctx.settings.get<string>(`${provider}CheckoutKey`);
  if (typeof key !== "string") {
    return;
  }
  const pattern =
    provider === "paystack"
      ? /^(?:sk|rk)_(?:test|live)_[a-zA-Z0-9]+$/
      : /^FLWSECK(?:_TEST)?-[a-zA-Z0-9_-]+$/;
  if (pattern.test(key)) {
    return key;
  }
}

export async function hostedWebhookConfigured(
  ctx: PluginContext,
  provider: HostedProvider,
  key: string,
) {
  if (provider === "flutterwave") {
    return Boolean(await ctx.settings.get<string>("flutterwaveWebhookSecret"));
  }
  return Boolean(
    key.startsWith("sk_") ||
    (await ctx.settings.get<string>("paystackWebhookSecret"))?.startsWith("whsec_"),
  );
}

export function paystackAmount(invoice: BillingInvoice, amount: number) {
  return invoice.currency === "XOF" ? amount * 100 : amount;
}

export function object(value: unknown) {
  const parsed = safeParseCrm(crmInputMap, value);
  if (!parsed.success) {
    throw new Error("The payment provider returned invalid data.");
  }
  return parsed.data;
}

export async function providerRequest(
  ctx: PluginContext,
  provider: HostedProvider,
  key: string,
  path: string,
  body?: object,
) {
  if (!ctx.http) {
    throw new Error("Online payment requires network access.");
  }
  const response = await ctx.http.fetch(api[provider] + path, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${key}`,
      ...(body && { "Content-Type": "application/json" }),
    },
    ...(body && { body: JSON.stringify(body) }),
    redirect: "error",
  });
  return { ok: response.ok, status: response.status, data: object(await response.json()) };
}

export function hostedReference(id: string, attempt: Pick<HostedAttempt, "id">) {
  return `jcrm-${id}-${attempt.id}`;
}

export function invoiceFromHostedReference(reference: unknown) {
  return typeof reference === "string"
    ? /^jcrm-([a-f0-9]{32})-[a-f0-9]{32}$/.exec(reference)?.[1]
    : undefined;
}

function checkoutUrl(provider: HostedProvider, value: unknown, key: string) {
  const url = typeof value === "string" ? URL.parse(value) : null;
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port) {
    return;
  }
  if (
    provider === "paystack" &&
    url.hostname === "checkout.paystack.com" &&
    /^\/[a-z0-9]+$/i.test(url.pathname)
  ) {
    return url.href;
  }
  if (
    provider === "flutterwave" &&
    (url.hostname === "checkout.flutterwave.com" ||
      (key.startsWith("FLWSECK_TEST-") && url.hostname === "checkout-v2.dev-flutterwave.com")) &&
    /^\/v3\/hosted\/pay\/[\w-]+$/.test(url.pathname)
  ) {
    return url.href;
  }
}

async function paystackTimeout(ctx: PluginContext, key: string) {
  const result = await providerRequest(
    ctx,
    "paystack",
    key,
    "/integration/payment_session_timeout",
  );
  if (!result.ok || result.data.status !== true) {
    return;
  }
  const timeout = object(result.data.data).payment_session_timeout;
  if (typeof timeout === "number" && Number.isSafeInteger(timeout) && timeout >= 0) {
    return timeout;
  }
}

export async function createHostedCheckout(
  ctx: PluginContext,
  key: string,
  id: string,
  invoice: BillingInvoice,
  attempt: HostedAttempt,
  portalUrl: string,
  email: string,
) {
  const portal = new URL(portalUrl);
  portal.searchParams.set("document", id);
  portal.searchParams.set("checkout", "returned");
  const reference = hostedReference(id, attempt);
  const currency = invoice.currency;
  if (attempt.provider === "paystack") {
    // A connection without access to the timeout setting can still collect payments.
    const timeout = await paystackTimeout(ctx, key).catch(() => undefined);
    const result = await providerRequest(ctx, "paystack", key, "/transaction/initialize", {
      amount: String(paystackAmount(invoice, attempt.amount)),
      currency,
      email,
      reference,
      callback_url: portal.href,
      metadata: JSON.stringify({ cancel_action: portal.href }),
    });
    if (!result.ok || result.data.status !== true) {
      return;
    }
    const data = object(result.data.data);
    const url = checkoutUrl("paystack", data.authorization_url, key);
    if (data.reference !== reference || !url) {
      return;
    }
    return timeout ? { url, expiresAt: Date.now() + timeout * 1000, timeout } : { url };
  }

  const result = await providerRequest(ctx, "flutterwave", key, "/payments", {
    tx_ref: reference,
    amount: formatAmount(attempt.amount, invoice.precision),
    currency,
    redirect_url: portal.href,
    customer: { email },
    customizations: { title: `Invoice INV-${id.toUpperCase()}` },
    configurations: { session_duration: flutterwaveSessionMinutes },
  });
  if (!result.ok || result.data.status !== "success") {
    return;
  }
  const url = checkoutUrl("flutterwave", object(result.data.data).link, key);
  if (url) {
    return { url, expiresAt: Date.now() + flutterwaveSessionMinutes * 60_000 };
  }
}

export type HostedStatus =
  | { status: "paid"; occurredAt: string; transaction?: string | undefined }
  | { status: "open" | "missing" | "pending" };

function occurredAt(value: unknown) {
  const milliseconds = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(milliseconds)
    ? new Date(milliseconds).toISOString()
    : new Date().toISOString();
}

export function numericTransactionId(value: unknown) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return String(value);
  }
  if (typeof value === "string" && /^[1-9]\d{0,19}$/.test(value)) {
    return value;
  }
}

export function hostedMajorAmount(value: unknown, precision: number) {
  const amount = typeof value === "number" || typeof value === "string" ? String(value) : "";
  // Strip only insignificant fractional zeros.
  return parseAmount(
    amount.includes(".") ? amount.replace(/0+$/, "").replace(/\.$/, "") : amount,
    precision,
    maximumAmount,
  );
}

export async function verifyHostedCheckout(
  ctx: PluginContext,
  key: string,
  id: string,
  invoice: BillingInvoice,
  attempt: Pick<HostedAttempt, "provider" | "id" | "amount">,
  transactionId?: string,
  includeRefunded = false,
): Promise<HostedStatus> {
  const { provider } = attempt;
  const reference = hostedReference(id, attempt);
  const path =
    provider === "paystack"
      ? `/transaction/verify/${reference}`
      : transactionId
        ? `/transactions/${transactionId}/verify`
        : `/transactions/verify_by_reference?${new URLSearchParams({ tx_ref: reference })}`;
  const result = await providerRequest(ctx, provider, key, path);
  if (
    (result.status === 400 ||
      result.status === 404 ||
      (result.ok && (result.data.status === false || result.data.status === "error"))) &&
    typeof result.data.message === "string" &&
    /^(?:no transaction (?:was )?found(?: for this reference)?|transaction (?:reference )?not found)[.!]?$/i.test(
      result.data.message,
    )
  ) {
    return { status: "missing" };
  }
  if (!result.ok || result.data.status !== (provider === "paystack" ? true : "success")) {
    return { status: "pending" };
  }

  const data = object(result.data.data);
  if (data.currency !== invoice.currency) {
    throw new Error("Payment currency mismatch.");
  }
  if (provider === "paystack") {
    const live = key.slice(3).startsWith("live_");
    if (
      data.reference !== reference ||
      data.domain !== (live ? "live" : "test") ||
      data.amount !== paystackAmount(invoice, attempt.amount)
    ) {
      throw new Error("Paystack payment binding mismatch.");
    }
    if (
      data.status === "success" ||
      (includeRefunded &&
        ["reversed", "reversal pending"].includes(String(data.status).replace("_", " ")))
    ) {
      return {
        status: "paid",
        occurredAt: occurredAt(data.paid_at || data.paidAt),
        transaction: numericTransactionId(data.id),
      };
    }
    if (data.status === "failed" || data.status === "abandoned") {
      return { status: "open" };
    }
    return { status: "pending" };
  }

  if (
    data.tx_ref !== reference ||
    hostedMajorAmount(data.amount, invoice.precision) !== attempt.amount ||
    (transactionId && String(data.id) !== transactionId)
  ) {
    throw new Error("Flutterwave payment binding mismatch.");
  }
  if (data.status === "successful") {
    return {
      status: "paid",
      occurredAt: occurredAt(data.created_at),
      transaction: numericTransactionId(data.id),
    };
  }
  if (["failed", "cancelled", "canceled"].includes(String(data.status))) {
    return { status: "open" };
  }
  return { status: "pending" };
}

export async function closeExpiredCheckout(
  ctx: PluginContext,
  key: string,
  attempt: HostedAttempt,
  state: HostedStatus,
) {
  // Leave time for processor callbacks for charges that began just before checkout expired.
  if (!attempt.url || !attempt.expiresAt || Date.now() < attempt.expiresAt + 5 * 60_000) {
    return false;
  }
  if (attempt.provider === "paystack") {
    if (state.status !== "open" || !attempt.timeout) {
      return false;
    }
    const currentTimeout = await paystackTimeout(ctx, key);
    return currentTimeout === attempt.timeout;
  }
  if (state.status !== "open" && state.status !== "missing") {
    return false;
  }
  const result = await providerRequest(ctx, "flutterwave", key, "/payments/link/disable", {
    link: attempt.url,
  });
  return (
    (result.ok && result.data.status === "success") ||
    (result.status === 400 &&
      result.data.status === "error" &&
      result.data.message === "This payment link is currently inactive")
  );
}
