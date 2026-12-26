import type { PluginContext } from "emdash/plugin";

import type { BillingEntry, BillingInvoice, BillingLine } from "../../shared/src/crm-billing.js";
import type { CommerceOrder } from "../../shared/src/crm-commerce.js";
import { CrmContactRecordSchema } from "../../shared/src/crm-contacts.js";
import { sha256Hex } from "../../shared/src/crypto.js";
import { billingEntriesSchema, documents, MAX_DOCUMENT_TOTAL } from "./billing.js";
import { contacts } from "./contacts.js";
import { commerceCurrencyPrecision } from "./money.js";

export async function commerceInvoiceId(source: string, orderId: string) {
  return (await sha256Hex(`billing-commerce-invoice:${source}:${orderId}`)).slice(0, 32);
}

export async function commerceInvoiceSettings(ctx: PluginContext) {
  const [enabled, issuer, details] = await Promise.all([
    ctx.settings.get<boolean>("dashCommerceInvoices"),
    ctx.settings.get<string>("dashCommerceInvoiceIssuer"),
    ctx.settings.get<string>("dashCommerceInvoiceIssuerDetails"),
  ]);
  return {
    enabled: enabled === true,
    issuer: (issuer?.trim() || ctx.site.name || "Store").slice(0, 120),
    issuerDetails: (details?.trim() ?? "").slice(0, 600),
  };
}

const settledStatuses = new Set(["paid", "partially-refunded", "refunded"]);
const invoiceableStatuses = new Set(["processing", "completed", "partially-refunded", "refunded"]);
const isoDate = (value: string) => new Date(value).toISOString();

function capturedEntries({ order, refunds }: CommerceOrder): Array<BillingEntry> | undefined {
  let recordedRefunds = 0n;
  const ids = new Set<string>();
  const paymentAt = isoDate(order.paidAt ?? order.createdAt);
  const entries: Array<BillingEntry> = [
    {
      id: "payment",
      kind: "payment",
      amount: order.paidTotal.amount,
      reference: order.orderNumber,
      occurredOn: paymentAt.slice(0, 10),
      recordedAt: paymentAt,
    },
  ];
  for (const refund of refunds) {
    if (ids.has(refund.id)) {
      return;
    }
    ids.add(refund.id);
    if (refund.status === "failed") {
      continue;
    }
    recordedRefunds += BigInt(refund.amount.amount);
    if (refund.status !== "succeeded" || refund.amount.amount === 0) {
      continue;
    }
    const at = isoDate(refund.createdAt);
    entries.push({
      id: `refund:${refund.id}`,
      kind: "refund",
      amount: refund.amount.amount,
      reference: refund.id,
      occurredOn: at.slice(0, 10),
      recordedAt: at,
    });
  }
  // The native aggregate includes pending refunds. Reconcile it before trusting a detail page.
  if (
    recordedRefunds !== BigInt(order.refundedTotal.amount) ||
    recordedRefunds > BigInt(order.paidTotal.amount)
  ) {
    return;
  }
  return entries.sort(
    (a, b) => a.recordedAt.localeCompare(b.recordedAt) || a.id.localeCompare(b.id),
  );
}

function invoiceAmounts({ order, items }: CommerceOrder) {
  if (
    !order.subtotal ||
    !order.discountTotal ||
    !order.shippingTotal ||
    !order.taxTotal ||
    !items.length
  ) {
    return;
  }
  const totals = {
    subtotal: order.subtotal.amount,
    discount: order.discountTotal.amount,
    shipping: order.shippingTotal.amount,
    tax: order.taxTotal.amount,
    total: order.total.amount,
  };
  if (
    Object.values(totals).some((amount) => amount > MAX_DOCUMENT_TOTAL) ||
    totals.discount > totals.subtotal ||
    BigInt(totals.subtotal) -
      BigInt(totals.discount) +
      BigInt(totals.shipping) +
      BigInt(totals.tax) !==
      BigInt(totals.total)
  ) {
    return;
  }

  const ids = new Set<string>();
  const lines: Array<BillingLine> = [];
  let subtotal = 0n;
  for (const item of items) {
    if (
      ids.has(item.id) ||
      !item.unitPrice ||
      !item.lineSubtotal ||
      !item.taxAmount ||
      item.quantity > Math.floor(Number.MAX_SAFE_INTEGER / 1000) ||
      [item.unitPrice, item.lineSubtotal, item.taxAmount, item.total].some(
        ({ amount }) => amount > MAX_DOCUMENT_TOTAL,
      )
    ) {
      return;
    }
    ids.add(item.id);
    subtotal += BigInt(item.lineSubtotal.amount);
    lines.push({
      id: item.id,
      description: item.name.trim() || "Order item",
      quantityMillis: item.quantity * 1000,
      unitPrice: item.unitPrice.amount,
      taxBps: 0,
      recordedAmounts: {
        subtotal: item.lineSubtotal.amount,
        tax: item.taxAmount.amount,
        total: item.total.amount,
      },
    });
  }
  if (subtotal !== BigInt(totals.subtotal)) {
    return;
  }
  return { totals, lines };
}

async function recipientDetails(
  ctx: PluginContext,
  contactId: string,
  order: CommerceOrder["order"],
) {
  const contact = CrmContactRecordSchema.safeParse(await contacts(ctx).get(contactId));
  const address = order.billingAddress;
  const customer = [address?.firstName, address?.lastName].filter(Boolean).join(" ");
  const name =
    customer ||
    (contact.success && contact.data.email === order.customerEmail
      ? contact.data.name
      : undefined) ||
    order.customerEmail;
  const recipientAddress = [
    address?.company,
    address?.line1,
    address?.line2,
    [address?.city, address?.region, address?.postalCode].filter(Boolean).join(" "),
    address?.country,
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, 600);
  return { recipient: { name: name.slice(0, 120), email: order.customerEmail }, recipientAddress };
}

export async function syncCommerceInvoice(
  ctx: PluginContext,
  source: string,
  contactId: string,
  snapshot: CommerceOrder,
  settings: Awaited<ReturnType<typeof commerceInvoiceSettings>>,
) {
  const { order } = snapshot;
  if (
    !settledStatuses.has(order.paymentStatus) ||
    order.total.amount <= 0 ||
    order.total.amount > MAX_DOCUMENT_TOTAL ||
    order.paidTotal.amount !== order.total.amount
  ) {
    return;
  }

  const id = await commerceInvoiceId(source, order.id);
  const collection = documents(ctx);
  const sourceUpdatedAt = isoDate(order.updatedAt);
  const entries = capturedEntries(snapshot);
  if (!entries) {
    return;
  }

  for (let attempt = 0; attempt < 8; attempt++) {
    const stored = await collection.getVersioned(id);
    const now = new Date().toISOString();
    let next: BillingInvoice;
    if (stored) {
      const doc = stored.value;
      if (
        doc.kind !== "invoice" ||
        doc.commerce?.source !== source ||
        doc.commerce.orderId !== order.id
      ) {
        throw new Error("DashCommerce invoice identity conflict.");
      }
      if (
        doc.commerce.sourceUpdatedAt > sourceUpdatedAt ||
        doc.commerce.customerId !== order.customerId ||
        doc.contactId !== contactId ||
        doc.recipient.email !== order.customerEmail ||
        doc.currency !== order.total.currency ||
        doc.commerce.totals.total !== order.total.amount
      ) {
        return;
      }
      if (
        doc.commerce.sourceUpdatedAt === sourceUpdatedAt &&
        JSON.stringify(doc.entries) === JSON.stringify(billingEntriesSchema.parse(entries))
      ) {
        return;
      }
      next = { ...doc, entries, updatedAt: now, commerce: { ...doc.commerce, sourceUpdatedAt } };
    } else {
      if (!settings.enabled || !invoiceableStatuses.has(order.status)) {
        return;
      }
      const amounts = invoiceAmounts(snapshot);
      if (!amounts) {
        return;
      }
      next = {
        kind: "invoice",
        status: "issued",
        title: `DashCommerce order ${order.orderNumber}`.slice(0, 120),
        issuer: settings.issuer,
        issuerDetails: settings.issuerDetails,
        ...(await recipientDetails(ctx, contactId, order)),
        contactId,
        companyId: "",
        currency: order.total.currency,
        precision: commerceCurrencyPrecision(order.total.currency),
        lines: amounts.lines,
        terms: "",
        dueOn: "",
        issuedAt: now,
        updatedAt: now,
        entries,
        commerce: {
          source,
          orderId: order.id,
          orderNumber: order.orderNumber,
          customerId: order.customerId,
          sourceUpdatedAt,
          totals: amounts.totals,
        },
      };
    }
    const saved = await collection.compareAndSet(id, stored?.revision ?? null, next);
    if (saved.applied) {
      return;
    }
  }
  throw new Error("DashCommerce invoice changed during sync.");
}
