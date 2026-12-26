import { blocks, elements } from "./block-kit.js";

import type { BillingEntry } from "../../../shared/src/crm-billing.js";
import { amountLabel, billingToday } from "../billing.js";

const labels = { payment: "Payment", refund: "Refund", credit: "Credit note" };

export const transactionColumns = [
  { key: "kind", label: "Type" },
  { key: "amount", label: "Amount" },
  { key: "date", label: "Date" },
  { key: "reference", label: "Reference" },
];

export function transactionRow(
  entry: BillingEntry,
  money: { currency: string; precision: number },
) {
  return {
    kind: entry.sourceStatus ? `${labels[entry.kind]} (${entry.sourceStatus})` : labels[entry.kind],
    amount: amountLabel(money, entry.amount),
    date: entry.occurredOn,
    reference: entry.reference,
  };
}

export function transactionForm(actionId: string, currency?: string) {
  return blocks.form({
    blockId: actionId,
    fields: [
      elements.select(
        "kind",
        "Transaction type",
        [
          { value: "payment", label: "Payment received" },
          { value: "refund", label: "Refund issued" },
          { value: "credit", label: "Credit note" },
        ],
        { initialValue: "payment" },
      ),
      ...(currency
        ? []
        : [elements.textInput("currency", "Currency code", { placeholder: "NGN" })]),
      elements.textInput("amount", currency ? `Amount (${currency})` : "Amount"),
      elements.textInput("reference", "Transaction or credit note reference"),
      elements.dateInput("occurredOn", "Transaction date", { initialValue: billingToday() }),
      ...(currency
        ? []
        : [elements.textInput("description", "Description (optional)", { multiline: true })]),
    ],
    submit: { actionId, label: "Record transaction" },
  });
}
