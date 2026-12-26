import type { BillingDocument } from "../../shared/src/crm-billing.js";
import {
  amountLabel,
  billingStatus,
  billingToday,
  documentReference,
  billingTotals,
  invoiceBalance,
  lineAmounts,
  postedTransaction,
} from "./billing.js";
import { formatAmount } from "./money.js";

export function documentSummary(id: string, doc: BillingDocument) {
  const total = billingTotals(doc)?.total ?? 0;
  return {
    id,
    kind: doc.kind,
    title: doc.title,
    reference: documentReference(doc, id),
    status: billingStatus(doc, total, billingToday()),
    total: amountLabel(doc, total),
  };
}

export function billingDocumentView(id: string, doc: BillingDocument) {
  const totals = billingTotals(doc) ?? { subtotal: 0, tax: 0, total: 0, discount: 0, shipping: 0 };
  return {
    ...documentSummary(id, doc),
    issuedOn: doc.issuedAt?.slice(0, 10),
    dueOn: doc.dueOn,
    issuer: doc.issuer,
    issuerDetails: doc.issuerDetails,
    recipient: doc.recipient.name,
    recipientAddress: doc.recipientAddress,
    terms: doc.terms,
    lines: doc.lines.map((line) => ({
      description: line.description,
      quantity: formatAmount(line.quantityMillis, 3).replace(/\.?0+$/, ""),
      price: amountLabel(doc, line.unitPrice),
      total: amountLabel(doc, Number(lineAmounts(line).total)),
    })),
    subtotal: amountLabel(doc, totals.subtotal),
    discount: totals.discount ? amountLabel(doc, -totals.discount) : undefined,
    shipping: totals.shipping ? amountLabel(doc, totals.shipping) : undefined,
    tax: amountLabel(doc, totals.tax),
    balance:
      doc.kind === "invoice" && doc.status === "issued"
        ? amountLabel(doc, invoiceBalance(doc, totals.total).outstanding)
        : undefined,
    transactions:
      doc.kind === "invoice"
        ? doc.entries.filter(postedTransaction).map((entry) => ({
            kind: entry.kind,
            date: entry.occurredOn,
            amount: amountLabel(doc, entry.amount),
          }))
        : [],
  };
}
