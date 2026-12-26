import { safeParseCrm } from "../../shared/src/crm-validation.js";
import { pluginResponse, pluginRoute } from "emdash/plugin";
import type { PluginContext } from "emdash/plugin";

import type { BillingDocument, StripeSession } from "../../shared/src/crm-billing.js";
import { crmRecordId } from "../../shared/src/crm-workspace.js";
import { generateRandomToken, sha256Hex } from "../../shared/src/crypto.js";
import { documents } from "./billing.js";
import { payableAmount } from "./invoice-checkout-state.js";
import type { StoredInvoiceDocument, CheckoutResult } from "./invoice-checkout-state.js";
import {
  CHECKOUT_LIFETIME,
  getStripeSession,
  openStripeSession,
  readStripeEvent,
  readStripeSession,
  recoverStripeSession,
  STRIPE_API_WINDOW,
  stripeCheckoutUrl,
  stripeCredentials,
  stripeTime,
} from "./stripe-checkout.js";

const supportedCurrencies = new Map([
  ["AUD", 2],
  ["CAD", 2],
  ["CHF", 2],
  ["EUR", 2],
  ["GBP", 2],
  ["JPY", 0],
  ["NGN", 2],
  ["NZD", 2],
  ["USD", 2],
  ["ZAR", 2],
]);

export function stripePayableAmount(doc: BillingDocument) {
  const amount = payableAmount(doc);
  if (amount && amount <= 99_999_999 && supportedCurrencies.get(doc.currency) === doc.precision) {
    return amount;
  }
}

function sessionMatches(id: string, doc: BillingDocument, session: StripeSession) {
  if (doc.kind !== "invoice" || !doc.stripeCheckout) {
    return false;
  }
  const attempt = doc.stripeCheckout;
  return (
    session.client_reference_id === id &&
    session.metadata.jetpack_crm_invoice === id &&
    session.metadata.jetpack_crm_attempt === attempt.id &&
    (!attempt.sessionId || attempt.sessionId === session.id) &&
    attempt.amount === session.amount_total &&
    attempt.expiresAt === session.expires_at &&
    attempt.live === session.livemode &&
    doc.currency.toLowerCase() === session.currency
  );
}

async function applyStripeResult(
  ctx: PluginContext,
  id: string,
  session: StripeSession,
  occurredAt: string,
) {
  const collection = documents(ctx);
  for (let count = 0; count < 6; count++) {
    const stored = await collection.getVersioned(id);
    const doc = stored?.value;
    if (!stored || doc?.kind !== "invoice" || !doc.stripeCheckout) {
      return "ignored";
    }
    if (doc.stripeCheckout.id !== session.metadata.jetpack_crm_attempt) {
      return "ignored";
    }
    if (!sessionMatches(id, doc, session)) {
      throw new Error("Stripe Checkout binding mismatch.");
    }
    const { stripeCheckout: attempt, ...invoice } = doc;
    if (doc.status !== "issued" || payableAmount(doc) !== attempt.amount) {
      throw new Error("Invoice balance changed during Stripe Checkout.");
    }
    if (
      session.status === "complete" &&
      session.payment_status === "paid" &&
      session.payment_intent
    ) {
      const updatedAt = new Date().toISOString();
      const reference = session.payment_intent;
      if (invoice.entries.some((entry) => entry.reference === reference)) {
        throw new Error("Stripe payment reference already exists on this invoice.");
      }
      const saved = await collection.compareAndSet(id, stored.revision, {
        ...invoice,
        updatedAt,
        entries: [
          ...invoice.entries,
          {
            id: attempt.id,
            kind: "payment",
            provider: "stripe",
            amount: attempt.amount,
            reference,
            occurredOn: occurredAt.slice(0, 10),
            recordedAt: updatedAt,
          },
        ],
      });
      if (saved.applied) {
        return "settled";
      }
    } else if (session.status === "expired" && session.payment_status === "unpaid") {
      if ((await collection.compareAndSet(id, stored.revision, invoice)).applied) {
        return "expired";
      }
    } else {
      return "pending";
    }
  }
  throw new Error("The invoice changed during Stripe Checkout reconciliation.");
}

export async function stripeInvoiceCheckout(
  ctx: PluginContext,
  id: string,
  stored: StoredInvoiceDocument,
  revision: string,
  reconcileOnly = false,
  payerEmail?: string,
): Promise<CheckoutResult> {
  const collection = documents(ctx);
  const amount = stripePayableAmount(stored.value);
  if (stored.value.kind !== "invoice" || !amount) {
    return { view: "not-payable" };
  }
  const doc = stored.value;
  const credentials = await stripeCredentials(ctx);
  if (!credentials) {
    return { view: doc.stripeCheckout ? "payment-pending" : "not-payable" };
  }
  const { key, portalUrl, live } = credentials;

  try {
    const now = stripeTime();
    const keyHash = await sha256Hex(key);
    let attempt = doc.stripeCheckout;
    let record = stored;
    if (
      attempt &&
      !reconcileOnly &&
      revision !== stored.revision &&
      revision !== attempt.invoiceRevision
    ) {
      return { view: "conflict" };
    }
    if (!attempt) {
      if (reconcileOnly || stored.revision !== revision) {
        return { view: "conflict" };
      }
      if (!doc.recipient.email && !payerEmail) {
        return { view: "not-payable" };
      }
      attempt = {
        id: generateRandomToken(16),
        invoiceRevision: stored.revision,
        amount,
        ...(payerEmail && { payerEmail }),
        portalUrl,
        expiresAt: now + CHECKOUT_LIFETIME,
        keyHash,
        live,
      };
      const saved = await collection.compareAndSet(id, stored.revision, {
        ...doc,
        stripeCheckout: attempt,
      });
      if (!saved.applied) {
        return { view: "conflict" };
      }
      record = { value: { ...doc, stripeCheckout: attempt }, revision: saved.revision };
    }

    let session: StripeSession | undefined;
    if (attempt.sessionId) {
      session = await getStripeSession(ctx, key, attempt.sessionId);
    } else {
      // A different API account or mode cannot prove whether the original request created a Session.
      if (attempt.keyHash !== keyHash) {
        return { view: "payment-pending" };
      }
      if (now > attempt.expiresAt + 300) {
        session = await recoverStripeSession(ctx, key, attempt);
        if (!session) {
          const { stripeCheckout: _attempt, ...rest } = doc;
          const saved = await collection.compareAndSet(id, record.revision, rest);
          return { view: saved.applied ? "updated" : "conflict" };
        }
      } else if (
        !reconcileOnly &&
        now <= attempt.expiresAt - CHECKOUT_LIFETIME + STRIPE_API_WINDOW
      ) {
        session = await openStripeSession(ctx, key, id, doc, attempt);
      }
    }
    if (!session || !sessionMatches(id, record.value, session)) {
      return { view: "payment-pending" };
    }

    if (session.status !== "open") {
      const result = await applyStripeResult(ctx, id, session, new Date().toISOString());
      return { view: result === "pending" ? "payment-pending" : "updated" };
    }
    if (session.payment_status !== "unpaid") {
      return { view: "payment-pending" };
    }
    if (!attempt.sessionId) {
      const saved = await collection.compareAndSet(id, record.revision, {
        ...doc,
        stripeCheckout: { ...attempt, sessionId: session.id },
      });
      if (!saved.applied) {
        return { view: "conflict" };
      }
    }
    const url = stripeCheckoutUrl(session);
    return url && !reconcileOnly ? { view: "checkout", url } : { view: "payment-pending" };
  } catch {
    // Keep the reservation when Stripe's outcome is uncertain so another request cannot double-charge.
    return { view: "payment-pending" };
  }
}

const checkoutEvents = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.expired",
]);

export const stripeInvoiceWebhook = pluginRoute({
  public: true,
  methods: ["POST"],
  request: { body: "text", maxBytes: 65_536, headers: ["stripe-signature"] },
  response: "raw",
  handler: async ({ input, request }, ctx) => {
    const event = await readStripeEvent(ctx, request.headers, input);
    if (!event) {
      return pluginResponse({ status: 400 });
    }
    if (!checkoutEvents.has(event.type)) {
      return pluginResponse({ status: 204 });
    }
    const session = readStripeSession(event.data.object);
    if (!session.success) {
      return pluginResponse({ status: 204 });
    }
    const invoice = safeParseCrm(crmRecordId, session.data.metadata.jetpack_crm_invoice);
    if (!invoice.success) {
      return pluginResponse({ status: 204 });
    }
    try {
      await applyStripeResult(
        ctx,
        invoice.data,
        session.data,
        new Date(event.created * 1000).toISOString(),
      );
      return pluginResponse({ status: 204 });
    } catch {
      return pluginResponse({ status: 503 });
    }
  },
});
