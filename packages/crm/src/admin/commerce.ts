import { commerceOrders } from "../commerce.js";
import { blocks, elements, buttonRow, contextResponse } from "./block-kit.js";
import type { BlockResponse } from "@emdash-cms/blocks/server";
import type { PluginContext } from "emdash/plugin";

import { documents } from "../billing.js";
import { commerceInvoiceId } from "../commerce-invoice.js";
import { contacts } from "../contacts.js";
import { commerceCurrencyPrecision, formatAmount } from "../money.js";

const ORDER_PAGE_SIZE = 10;

function minorUnits({ amount, currency }: { amount: number; currency: string }) {
  return `${currency} ${formatAmount(amount, commerceCurrencyPrecision(currency))}`;
}

const backToContact = (id: string) => buttonRow("open", "Back to contact", { value: { id } });

export async function commerceContactAction(
  ctx: PluginContext,
  action: "commerce-orders" | "commerce-order",
  value: unknown,
): Promise<BlockResponse> {
  if (
    !value ||
    typeof value !== "object" ||
    !("id" in value) ||
    typeof value.id !== "string" ||
    !/^[a-f0-9]{32}$/.test(value.id)
  ) {
    return contextResponse("Select a contact to view DashCommerce orders.");
  }
  const { id } = value;
  if (!(await contacts(ctx).exists(id))) {
    return contextResponse("Contact unavailable.");
  }
  const collection = commerceOrders(ctx);
  if (
    action === "commerce-order" &&
    "orderId" in value &&
    typeof value.orderId === "string" &&
    value.orderId.length <= 193
  ) {
    const snapshot = await collection.get(value.orderId);
    if (!snapshot || snapshot.contactId !== id) {
      return { blocks: [backToContact(id), blocks.context("Order unavailable.")] };
    }
    const { order, items, refunds } = snapshot;
    const invoiceId = await commerceInvoiceId(snapshot.source, order.id);
    const invoice = await documents(ctx).get(invoiceId);
    const canOpenInvoice =
      invoice?.kind === "invoice" &&
      invoice.contactId === id &&
      invoice.commerce?.source === snapshot.source &&
      invoice.commerce.orderId === order.id;
    return {
      blocks: [
        buttonRow("commerce-orders", "All orders", { value: { id } }),
        blocks.header(`DashCommerce order ${order.orderNumber}`),
        ...(canOpenInvoice
          ? [buttonRow("billing-open", "View CRM invoice", { value: { id: invoiceId } })]
          : []),
        blocks.fields([
          { label: "Store", value: snapshot.source },
          { label: "Order status", value: order.status },
          { label: "Payment status", value: order.paymentStatus },
          { label: "Total", value: minorUnits(order.total) },
          { label: "Paid", value: minorUnits(order.paidTotal) },
          { label: "Refunded", value: minorUnits(order.refundedTotal) },
        ]),
        blocks.header("Line items"),
        ...items
          .slice(0, 12)
          .map((item) =>
            blocks.context(`${item.quantity} × ${item.name} · ${minorUnits(item.total)}`),
          ),
        ...(items.length > 12 ? [blocks.context(`Showing 12 of ${items.length} line items.`)] : []),
        blocks.header("Refunds"),
        ...refunds
          .slice(0, 12)
          .map((refund) =>
            blocks.context(`${minorUnits(refund.amount)} · ${refund.status} · ${refund.createdAt}`),
          ),
        ...(refunds.length === 0 ? [blocks.context("No refunds recorded.")] : []),
        ...(refunds.length > 12
          ? [blocks.context(`Showing 12 of ${refunds.length} refunds.`)]
          : []),
      ],
    };
  }
  const cursor =
    "cursor" in value && typeof value.cursor === "string" && value.cursor.length <= 2048
      ? value.cursor
      : undefined;
  const result = await collection.query({
    where: { contactId: id },
    orderBy: { createdAt: "desc" },
    limit: ORDER_PAGE_SIZE,
    ...(cursor && { cursor }),
  });
  return {
    blocks: [
      backToContact(id),
      blocks.header("DashCommerce orders"),
      ...(result.items.length ? [] : [blocks.context("No synced orders for this contact.")]),
      ...result.items.map(({ id: orderId, data }) => {
        const { order } = data;
        return blocks.section(
          `${order.orderNumber} · ${minorUnits(order.total)} · ${order.paymentStatus}`,
          {
            accessory: elements.button("commerce-order", "View order", { value: { id, orderId } }),
          },
        );
      }),
      ...(result.cursor
        ? [
            buttonRow("commerce-orders", "Next page", {
              value: { id, cursor: result.cursor },
            }),
          ]
        : []),
    ],
  };
}
