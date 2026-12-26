import type { PluginContext } from "emdash/plugin";

import type { BillingDocument, InvoicePaymentProvider } from "../../shared/src/crm-billing.js";
import type { documents } from "./billing.js";
import { billingTotals, invoiceBalance, MAX_ENTRIES } from "./billing.js";

type Store = ReturnType<typeof documents>;
export type StoredInvoiceDocument = NonNullable<Awaited<ReturnType<Store["getVersioned"]>>>;
export type CheckoutResult =
  | { view: "checkout"; url: string }
  | { view: "payment-pending" | "not-payable" | "updated" | "conflict" };

export function payableAmount(doc: BillingDocument) {
  if (
    doc.kind !== "invoice" ||
    doc.status !== "issued" ||
    doc.commerce ||
    doc.wordpress ||
    doc.entries.length >= MAX_ENTRIES
  ) {
    return;
  }
  const total = billingTotals(doc);
  if (!total) {
    return;
  }
  const { outstanding } = invoiceBalance(doc, total.total);
  if (outstanding > 0) {
    return outstanding;
  }
}

export function activeProvider(doc: BillingDocument): InvoicePaymentProvider | undefined {
  if (doc.kind !== "invoice") {
    return;
  }
  return doc.hostedCheckout?.provider ?? (doc.stripeCheckout ? "stripe" : undefined);
}

const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);

export async function billingPortalUrl(ctx: PluginContext, stripe = false) {
  const shared = await ctx.settings.get<string>("invoicePaymentPortalUrl");
  const value = shared || (stripe ? await ctx.settings.get<string>("stripePortalUrl") : undefined);
  const url = typeof value === "string" ? URL.parse(value.trim()) : null;
  if (
    !url ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopbackHosts.has(url.hostname))) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.replace(/\/$/, "").endsWith("/jetpack/client")
  ) {
    return;
  }
  return url.href;
}

export async function billingDocumentPortalUrl(ctx: PluginContext, id: string) {
  const portal = await billingPortalUrl(ctx);
  if (!portal) {
    return;
  }
  const url = new URL(portal);
  url.searchParams.set("document", id);
  return url.href;
}
