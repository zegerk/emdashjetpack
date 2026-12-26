import type { CrmInputMap } from "../../shared/src/crm-validation.js";
import type { PluginContext } from "emdash/plugin";

import type {
  BillingEntry,
  BillingInvoice,
  InvoicePaymentProvider,
} from "../../shared/src/crm-billing.js";
import { documents, MAX_ENTRIES } from "./billing.js";
import {
  hostedKey,
  hostedMajorAmount,
  hostedProviders,
  hostedReference,
  numericTransactionId,
  object,
  paystackAmount,
  providerRequest,
  verifyHostedCheckout,
} from "./hosted-checkout.js";
import { stripeKey, stripeRequest } from "./stripe-checkout.js";

function gatewayPayment(invoiceId: string, entry: BillingEntry) {
  if (entry.kind !== "payment" || entry.staffId) {
    return false;
  }
  return (
    !!entry.provider ||
    /^pi_[a-zA-Z0-9_]{1,90}$/.test(entry.reference) ||
    (/^[a-f0-9]{32}$/.test(entry.id) && entry.reference === hostedReference(invoiceId, entry))
  );
}

export function hasGatewayPayment(id: string, invoice: BillingInvoice) {
  return !invoice.commerce && invoice.entries.some((entry) => gatewayPayment(id, entry));
}

export function manualRefundAvailable(id: string, entries: Array<BillingEntry>) {
  return entries.reduce((net, entry) => {
    if (entry.kind === "payment" && !gatewayPayment(id, entry)) {
      return net + entry.amount;
    }
    if (entry.kind === "refund" && !entry.provider) {
      return net - entry.amount;
    }
    return net;
  }, 0);
}

async function originalPayment(
  ctx: PluginContext,
  id: string,
  invoice: BillingInvoice,
  entry: BillingEntry,
) {
  if (entry.reference.startsWith("pi_")) {
    const key = await stripeKey(ctx);
    if (key) {
      return { provider: "stripe", key, transaction: entry.reference } as const;
    }
    return;
  }
  // Older hosted receipts share a reference format. Identify their provider by verifying the charge.
  const matches = await Promise.allSettled(
    hostedProviders.map(async (provider) => {
      if (entry.provider && provider !== entry.provider) {
        return;
      }
      const key = await hostedKey(ctx, provider);
      if (!key) {
        return;
      }
      const result = await verifyHostedCheckout(
        ctx,
        key,
        id,
        invoice,
        { provider, id: entry.id, amount: entry.amount },
        undefined,
        true,
      );
      if (result.status === "paid" && result.transaction) {
        return { provider, key, transaction: result.transaction };
      }
    }),
  );
  const verified = matches.flatMap((match) =>
    match.status === "fulfilled" && match.value ? [match.value] : [],
  );
  return verified.length === 1 ? verified[0] : undefined;
}

const flutterwaveCompleted = /^completed-(?:bank-transfer|momo|mpgs|offline|preauth)$/;

function refundEntry(
  provider: InvoicePaymentProvider,
  row: CrmInputMap,
  invoice: BillingInvoice,
  payment: BillingEntry,
  transaction: string,
  now: string,
): BillingEntry | undefined {
  const stripe = provider === "stripe";
  const paystack = provider === "paystack";
  const boundId = stripe ? row.payment_intent : paystack ? row.transaction : row.transaction_id;
  const bound = stripe
    ? boundId
    : numericTransactionId(
        typeof boundId === "object" && boundId !== null ? object(boundId).id : boundId,
      );
  if (bound !== transaction) {
    return;
  }
  const currency = stripe ? invoice.currency.toLowerCase() : invoice.currency;
  if ((stripe || paystack || row.currency !== undefined) && row.currency !== currency) {
    throw new Error("Refund currency mismatch.");
  }
  if (
    stripe
      ? row.status !== "succeeded"
      : paystack
        ? row.status !== "processed"
        : !flutterwaveCompleted.test(String(row.status))
  ) {
    return;
  }

  const reference = stripe
    ? typeof row.id === "string" && /^re_[a-zA-Z0-9]+$/.test(row.id) && row.id
    : numericTransactionId(row.id);
  const amount = stripe
    ? row.amount
    : paystack
      ? typeof row.amount === "number" && row.amount / paystackAmount(invoice, 1)
      : hostedMajorAmount(row.amount_refunded, invoice.precision);
  if (!reference || typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error("Invalid completed provider refund.");
  }
  const at = stripe
    ? new Date(typeof row.created === "number" ? row.created * 1000 : Number.NaN)
    : new Date(String(row.refunded_at ?? row.created_at));
  if (!Number.isFinite(at.getTime())) {
    throw new Error("Invalid provider refund date.");
  }
  return {
    id: `refund:${provider}:${reference}`,
    kind: "refund",
    amount,
    reference,
    provider,
    paymentId: payment.id,
    occurredOn: at.toISOString().slice(0, 10),
    recordedAt: now,
  };
}

async function readRefunds(
  ctx: PluginContext,
  id: string,
  invoice: BillingInvoice,
  payment: BillingEntry,
  now: string,
) {
  const original = await originalPayment(ctx, id, invoice, payment);
  if (!original) {
    throw new Error("Could not verify the original gateway payment.");
  }
  const { provider, key, transaction } = original;
  const refunds: Array<BillingEntry> = [];
  let after = "";
  for (let page = 1; page <= 10; page++) {
    let data: CrmInputMap;
    if (provider === "stripe") {
      const query = new URLSearchParams({
        payment_intent: transaction,
        limit: "100",
        ...(after && { starting_after: after }),
      });
      data = object(await stripeRequest(ctx, key, `https://api.stripe.com/v1/refunds?${query}`));
      if (typeof data.has_more !== "boolean") {
        throw new Error("Invalid Stripe refund page.");
      }
    } else {
      const query = new URLSearchParams({ page: String(page) });
      if (provider === "paystack") {
        query.set("transaction", transaction);
        query.set("perPage", "50");
      } else {
        query.set("id", transaction);
        query.set("currency", invoice.currency);
      }
      const result = await providerRequest(
        ctx,
        provider,
        key,
        `/${provider === "paystack" ? "refund" : "refunds"}?${query}`,
      );
      data = result.data;
      if (!result.ok || data.status !== (provider === "paystack" ? true : "success")) {
        throw new Error("Could not read provider refunds.");
      }
    }
    if (!Array.isArray(data.data)) {
      throw new Error("Invalid provider refunds.");
    }
    for (const item of data.data) {
      const refund = refundEntry(provider, object(item), invoice, payment, transaction, now);
      if (refund) {
        refunds.push(refund);
      }
    }
    if (provider === "stripe") {
      if (!data.has_more) {
        return refunds;
      }
      const next = object(data.data.at(-1)).id;
      if (typeof next !== "string" || next === after || !/^re_[a-zA-Z0-9]+$/.test(next)) {
        throw new Error("Invalid Stripe refund cursor.");
      }
      after = next;
    } else {
      const meta = data.meta ? object(data.meta) : {};
      const pages =
        provider === "paystack"
          ? meta.pageCount
          : meta.page_info && object(meta.page_info).total_pages;
      if (
        typeof pages === "number"
          ? page >= pages
          : data.data.length < (provider === "paystack" ? 50 : 20)
      ) {
        return refunds;
      }
    }
  }
  throw new Error("The provider refund list is incomplete.");
}

export async function reconcileInvoiceRefunds(
  ctx: PluginContext,
  id: string,
  doc: BillingInvoice,
  revision: string,
) {
  const now = new Date().toISOString();
  const entries = [...doc.entries];
  let changed = false;
  for (const payment of doc.entries.filter((entry) => gatewayPayment(id, entry))) {
    const refunds = await readRefunds(ctx, id, doc, payment, now);
    for (const refund of refunds) {
      const index = entries.findIndex(
        (entry) =>
          entry.id === refund.id ||
          (entry.kind === "refund" && !entry.provider && entry.reference === refund.reference),
      );
      const existing = entries[index];
      if (
        existing &&
        (existing.amount !== refund.amount ||
          (existing.paymentId && existing.paymentId !== payment.id))
      ) {
        throw new Error("Refund conflicts with a recorded transaction.");
      }
      if (existing?.provider) {
        continue;
      }
      changed = true;
      if (existing) {
        entries[index] = { ...existing, ...refund, recordedAt: existing.recordedAt };
      } else {
        entries.push(refund);
      }
    }
    const total = entries.reduce(
      (amount, entry) => amount + (entry.paymentId === payment.id ? entry.amount : 0),
      0,
    );
    if (total > payment.amount) {
      throw new Error("Refunds exceed the original payment.");
    }
  }
  if (!changed) {
    return true;
  }
  if (entries.length > MAX_ENTRIES || manualRefundAvailable(id, entries) < 0) {
    throw new Error("Reconcile existing manual refunds before importing gateway refunds.");
  }
  const saved = await documents(ctx).compareAndSet(id, revision, {
    ...doc,
    entries,
    updatedAt: now,
  });
  return saved.applied;
}
