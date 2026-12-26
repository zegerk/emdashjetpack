import type { PluginContext } from "emdash/plugin";

import type { BillingDocument, InvoicePaymentProvider } from "../../shared/src/crm-billing.js";
import {
  hostedKey,
  hostedProviders,
  hostedWebhookConfigured,
  providerAcceptsAmount,
} from "./hosted-checkout.js";
import { hostedInvoiceCheckout } from "./hosted-invoice-payment.js";
import { activeProvider, payableAmount, billingPortalUrl } from "./invoice-checkout-state.js";
import type { CheckoutResult, StoredInvoiceDocument } from "./invoice-checkout-state.js";
import { stripeCredentials } from "./stripe-checkout.js";
import { stripeInvoiceCheckout, stripePayableAmount } from "./stripe-invoice-payment.js";

export async function portalPayment(ctx: PluginContext, doc: BillingDocument, revision: string) {
  const amount = payableAmount(doc);
  if (doc.kind !== "invoice" || !amount) {
    return;
  }
  const pending = activeProvider(doc);
  if (pending) {
    return { revision, pending: true, providers: [pending] };
  }
  const providers: Array<InvoicePaymentProvider> = [];
  if (await billingPortalUrl(ctx)) {
    for (const provider of hostedProviders) {
      if (!providerAcceptsAmount(provider, doc, amount)) {
        continue;
      }
      const key = await hostedKey(ctx, provider);
      if (!key || !(await hostedWebhookConfigured(ctx, provider, key))) {
        continue;
      }
      providers.push(provider);
    }
  }
  if (stripePayableAmount(doc) && (await stripeCredentials(ctx))) {
    providers.push("stripe");
  }
  if (providers.length) {
    return { revision, pending: false, providers };
  }
}

export async function invoiceCheckout(
  ctx: PluginContext,
  id: string,
  stored: StoredInvoiceDocument,
  revision: string,
  options: {
    provider?: InvoicePaymentProvider | undefined;
    checkOnly?: boolean | undefined;
    payerEmail?: string | undefined;
  } = {},
): Promise<CheckoutResult> {
  const { provider: requested, checkOnly = false, payerEmail } = options;
  const pending = activeProvider(stored.value);
  if (pending && requested && pending !== requested) {
    return { view: "conflict" };
  }
  if (checkOnly && !pending) {
    return { view: "conflict" };
  }
  const provider = pending ?? requested ?? "stripe";
  return provider === "stripe"
    ? stripeInvoiceCheckout(ctx, id, stored, revision, checkOnly, payerEmail)
    : hostedInvoiceCheckout(ctx, provider, id, stored, revision, checkOnly, payerEmail);
}
