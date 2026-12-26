import { billingHeaderFields } from "../../shared/src/crm-billing.js";
import { crmTaskScope } from "../../shared/src/crm-workspace.js";
import {
  crmLiteral,
  crmNumber,
  array as valArray,
  exactOptional as valExactOptional,
  object as valObject,
  union as valUnion,
  crmBoolean,
  crmPicklist,
  crmString,
  withContactParse,
} from "../../shared/src/crm-validation.js";
import { validatedStorage } from "../../shared/src/validated-storage.js";
import type { PluginContext } from "emdash/plugin";

import type { BillingDocument, BillingInvoice, BillingLine } from "../../shared/src/crm-billing.js";
import { sha256Hex } from "../../shared/src/crypto.js";
import { formatAmount } from "./money.js";

export const billingTitle = { quote: "Quote", invoice: "Invoice" } as const;
export const billingToday = () => new Date().toISOString().slice(0, 10);

export const MAX_DOCUMENT_TOTAL = 9_000_000_000_000;
export const MAX_LINES = 40;
export const MAX_ENTRIES = 100;

const documentFields = {
  ...billingHeaderFields.entries,
  ...crmTaskScope.entries,
  recipient: valObject({
    name: crmString,
    email: crmString,
  }),
  currency: crmString,
  precision: crmNumber,
  lines: valArray(
    valObject({
      id: crmString,
      description: crmString,
      quantityMillis: crmNumber,
      unitPrice: crmNumber,
      taxBps: crmNumber,
      recordedAmounts: valExactOptional(
        valObject({
          subtotal: crmNumber,
          tax: crmNumber,
          total: crmNumber,
        }),
      ),
    }),
  ),
  updatedAt: crmString,
  issuedAt: valExactOptional(crmString),
  issuedBy: valExactOptional(crmString),
  wordpress: valExactOptional(
    valObject({
      source: crmString,
      id: crmString,
      reference: crmString,
      status: crmString,
      totals: valObject({
        subtotal: crmNumber,
        tax: crmNumber,
        total: crmNumber,
        discount: crmNumber,
        shipping: crmNumber,
      }),
    }),
  ),
};

export const billingEntriesSchema = withContactParse(
  valArray(
    valObject({
      reference: crmString,
      kind: crmPicklist(["payment", "refund", "credit"]),
      occurredOn: crmString,
      id: crmString,
      amount: crmNumber,
      recordedAt: crmString,
      staffId: valExactOptional(crmString),
      description: valExactOptional(crmString),
      sourceStatus: valExactOptional(crmString),
      provider: valExactOptional(
        valUnion([crmLiteral("paystack"), crmLiteral("flutterwave"), crmLiteral("stripe")]),
      ),
      paymentId: valExactOptional(crmString),
    }),
  ),
);

const documentSchema = withContactParse(
  valUnion([
    valObject({
      ...documentFields,
      kind: crmLiteral("quote"),
      status: crmPicklist(["draft", "issued", "accepted", "declined"]),
      decidedAt: valExactOptional(crmString),
      decidedBy: valExactOptional(crmString),
    }),
    valObject({
      ...documentFields,
      kind: crmLiteral("invoice"),
      status: crmPicklist(["draft", "issued", "void"]),
      entries: billingEntriesSchema,
      hostedCheckout: valExactOptional(
        valObject({
          provider: crmPicklist(["paystack", "flutterwave"]),
          id: crmString,
          invoiceRevision: crmString,
          amount: crmNumber,
          keyHash: crmString,
          startedAt: crmNumber,
          url: valExactOptional(crmString),
          expiresAt: valExactOptional(crmNumber),
          timeout: valExactOptional(crmNumber),
        }),
      ),
      stripeCheckout: valExactOptional(
        valObject({
          id: crmString,
          invoiceRevision: crmString,
          amount: crmNumber,
          payerEmail: valExactOptional(crmString),
          portalUrl: crmString,
          expiresAt: crmNumber,
          keyHash: crmString,
          live: crmBoolean,
          sessionId: valExactOptional(crmString),
        }),
      ),
      quoteId: valExactOptional(crmString),
      commerce: valExactOptional(
        valObject({
          source: crmString,
          orderId: crmString,
          orderNumber: crmString,
          customerId: crmString,
          sourceUpdatedAt: crmString,
          totals: valObject({
            subtotal: crmNumber,
            discount: crmNumber,
            shipping: crmNumber,
            tax: crmNumber,
            total: crmNumber,
          }),
        }),
      ),
    }),
  ]),
);

export function documents(ctx: PluginContext) {
  return validatedStorage(ctx.storage.billing_documents, documentSchema);
}

export function amountLabel(doc: Pick<BillingDocument, "currency" | "precision">, amount: number) {
  return `${doc.currency} ${formatAmount(amount, doc.precision)}`;
}

export function documentReference(doc: BillingDocument, id: string) {
  return doc.wordpress?.reference ?? `${doc.kind === "quote" ? "QUO" : "INV"}-${id.toUpperCase()}`;
}

export function lineAmounts(line: BillingLine) {
  if (line.recordedAmounts) {
    const { subtotal, tax, total } = line.recordedAmounts;
    return { subtotal: BigInt(subtotal), tax: BigInt(tax), total: BigInt(total) };
  }
  const subtotal = (BigInt(line.quantityMillis) * BigInt(line.unitPrice) + 500n) / 1000n;
  const tax = (subtotal * BigInt(line.taxBps) + 5000n) / 10_000n;
  return { subtotal, tax, total: subtotal + tax };
}

export function documentTotals(lines: Array<BillingLine>) {
  let subtotal = 0n;
  let tax = 0n;
  for (const line of lines) {
    const amounts = lineAmounts(line);
    subtotal += amounts.subtotal;
    tax += amounts.tax;
  }
  if (subtotal + tax > BigInt(MAX_DOCUMENT_TOTAL)) {
    return;
  }
  return { subtotal: Number(subtotal), tax: Number(tax), total: Number(subtotal + tax) };
}

type BillingTotals = {
  subtotal: number;
  tax: number;
  total: number;
  discount?: number;
  shipping?: number;
};

export function billingTotals(doc: BillingDocument): BillingTotals | undefined {
  return (
    doc.wordpress?.totals ??
    ((doc.kind === "invoice" && doc.commerce?.totals) || documentTotals(doc.lines))
  );
}

export function postedTransaction(entry: BillingInvoice["entries"][number]) {
  return !entry.sourceStatus || ["Succeeded", "Completed", "Refunded"].includes(entry.sourceStatus);
}

export function invoiceBalance(invoice: BillingInvoice, total: number) {
  let paid = 0;
  let refunded = 0;
  let gatewayRefunded = 0;
  let credited = 0;
  for (const entry of invoice.entries) {
    if (!postedTransaction(entry)) {
      continue;
    }
    if (entry.kind === "credit") {
      credited += entry.amount;
    } else if (entry.kind === "refund") {
      refunded += entry.amount;
      if (entry.provider) {
        gatewayRefunded += entry.amount;
      }
    } else {
      paid += entry.amount;
    }
  }
  const netReceived = paid - refunded;
  // A store refund is a return of funds and does not make an already paid order collectible again.
  const settled = invoice.commerce ? paid : netReceived + credited + gatewayRefunded;
  return {
    netReceived,
    credited,
    refunded,
    gatewayRefunded,
    outstanding: invoice.wordpress?.status === "paid" ? 0 : total - settled,
  };
}

export function billingStatus(doc: BillingDocument, total: number, today: string) {
  if (doc.kind === "quote") {
    return doc.status === "issued" && doc.dueOn && doc.dueOn < today
      ? "Expired"
      : { draft: "Draft", issued: "Issued", accepted: "Accepted", declined: "Declined" }[
          doc.status
        ];
  }
  if (doc.status !== "issued") {
    return doc.status === "draft" ? "Draft" : "Void";
  }
  const { netReceived, credited, outstanding, refunded, gatewayRefunded } = invoiceBalance(
    doc,
    total,
  );
  if ((doc.commerce && refunded) || (gatewayRefunded > 0 && outstanding === 0)) {
    return netReceived === 0 ? "Refunded" : "Partially refunded";
  }
  if (outstanding === 0) {
    return credited && doc.wordpress?.status !== "paid" ? "Settled" : "Paid";
  }
  if (doc.wordpress?.status === "overdue" || (doc.dueOn && doc.dueOn < today)) {
    return "Overdue";
  }
  return netReceived > 0 ? "Partially paid" : "Unpaid";
}

export async function invoiceIdForQuote(id: string) {
  return (await sha256Hex(`billing-invoice:${id}`)).slice(0, 32);
}
