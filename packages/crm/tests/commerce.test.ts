import { z } from "../../shared/src/validated-storage.js";
import type { BlockResponse } from "@emdash-cms/blocks/server";
import { createPluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import type { PluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import { runDashCommerceSync } from "../../astro/src/dashcommerce-sync.js";
import type { BillingInvoice } from "../../shared/src/crm-billing.js";
import type { CommerceOrder } from "../../shared/src/crm-commerce.js";

const findButton = (response: BlockResponse, key: string) => {
  const button = response.blocks
    .flatMap((block) => (block.type === "actions" ? block.elements : []))
    .find((item) => item.type === "button" && item.action_id === key);
  if (button?.type !== "button") {
    throw new Error(`Missing ${key}.`);
  }
  return button.value;
};

const money = (amount: number) => ({ amount, currency: "NGN" });
const isk = (amount: number) => ({ amount, currency: "ISK" });

let host: PluginRuntimeTestHost;
const source = "dashcommerce";
const date = "2026-11-01T10:00:00.000Z";
const admin = {
  id: "staff",
  name: "Staff",
  email: "staff@example.test",
  role: 50,
  createdAt: date,
};

beforeEach(async () => {
  host = await createPluginRuntimeTestHost();
  await host.actions.plugin.activate();
});
afterEach(async () => host?.dispose());

it("accepts the trusted commerce relay and rejects authenticated and anonymous HTTP writes", async () => {
  const body = { operation: "read", source };
  const anonymous = await host.actions.routes.request("commerce-sync", { body });
  expect(anonymous.status).toBe(401);
  const external = await host.actions.routes.request("commerce-sync", {
    headers: { "X-EmDash-Request": "1" },
    user: admin,
    body,
  });
  expect(await external.json()).toMatchObject({ data: { ok: false, error: "host_only" } });
  expect(await host.transport.invokeRoute("commerce-sync", body)).toMatchObject({ ok: true });
});

it("syncs native order details into the sandbox and polls refunds without duplicating contact activity", async () => {
  let refundStatus: "pending" | "succeeded" | undefined;
  let firstPage = true;
  const observed: Array<URL> = [];
  const calls: Array<{ pluginId: string; method: string; path: string; id: string | null }> = [];
  const runtime = {
    async handlePluginApiRoute(pluginId: string, method: string, path: string, request: Request) {
      calls.push({ pluginId, method, path, id: new URL(request.url).searchParams.get("id") });
      if (pluginId === "emdashjetpack-crm") {
        return {
          success: true,
          data: await host.transport.invokeRoute("commerce-sync", await request.json()),
        };
      }
      const url = new URL(request.url);
      observed.push(url);
      if (path === "/admin/customers") {
        return {
          success: true,
          data: Response.json({
            items: [
              {
                id: "customer-1",
                email: "SHOPPER@example.test",
                firstName: "Casey",
                updatedAt: date,
              },
            ],
            hasMore: false,
          }),
        };
      }
      if (path === "/admin/orders") {
        return {
          success: true,
          data: Response.json({
            items: [{ id: "order-1" }],
            hasMore: firstPage,
            ...(firstPage && { cursor: "orders-next" }),
          }),
        };
      }
      return {
        success: true,
        data: Response.json({
          order: {
            id: "order-1",
            customerId: "customer-1",
            customerEmail: "shopper@example.test",
            orderNumber: "001",
            status: refundStatus ? "partially-refunded" : "completed",
            paymentStatus: refundStatus ? "partially-refunded" : "paid",
            createdAt: date,
            updatedAt: refundStatus ? "2026-11-02T10:00:00.000Z" : date,
            paidAt: date,
            billingAddress: {
              firstName: "Casey",
              lastName: "Buyer",
              line1: "40 Sample Street",
              country: "NG",
              phone: "private-phone-number",
            },
            subtotal: money(15_000),
            discountTotal: money(2500),
            shippingTotal: money(1000),
            taxTotal: money(1000),
            total: money(14_500),
            paidTotal: money(14_500),
            refundedTotal: money(refundStatus ? 4500 : 0),
            stripePaymentIntentId: "sensitive-provider-internal-id",
          },
          items: [
            {
              id: "line-1",
              quantity: 2,
              name: "Notebook",
              unitPrice: money(7500),
              lineSubtotal: money(15_000),
              taxAmount: money(0),
              total: money(15_000),
            },
          ],
          refunds: refundStatus
            ? [{ id: "refund-1", amount: money(4500), status: refundStatus, createdAt: date }]
            : [],
        }),
      };
    },
  };

  await host.actions.routes.request("leads", {
    body: { email: "shopper@example.test", name: "Existing" },
  });
  expect(await runDashCommerceSync(runtime)).toEqual({ customers: 1, orders: 1, more: true });
  const [contact] = await host.inspect.storage.list("contacts");
  expect(contact?.data).toMatchObject({ stage: "customer", name: "Existing" });
  expect(await host.inspect.storage.list("commerce_orders")).toHaveLength(1);

  await host.restart();
  firstPage = false;
  expect(await host.inspect.storage.list("billing_documents")).toHaveLength(0);
  await host.actions.plugin.updateSettings({
    dashCommerceInvoices: true,
    dashCommerceInvoiceIssuer: "Example Store",
    dashCommerceInvoiceIssuerDetails: "28 Sample Road",
  });
  refundStatus = "pending";
  await runDashCommerceSync(runtime);
  const [issued] = await host.inspect.storage.list<BillingInvoice>("billing_documents");
  expect(issued?.data).toMatchObject({
    kind: "invoice",
    status: "issued",
    contactId: contact?.id,
    issuer: "Example Store",
    issuerDetails: "28 Sample Road",
    recipient: { name: "Casey Buyer", email: "shopper@example.test" },
    recipientAddress: "40 Sample Street\nNG",
    commerce: {
      source,
      orderId: "order-1",
      totals: {
        subtotal: 15_000,
        tax: 1000,
        shipping: 1000,
        discount: 2500,
        total: 14_500,
      },
    },
    entries: [{ kind: "payment", amount: 14_500 }],
  });
  expect(issued?.data.entries).toHaveLength(1);
  expect(JSON.stringify(issued)).not.toMatch(/private-phone-number|sensitive-provider-internal-id/);
  await host.actions.plugin.updateSettings({
    dashCommerceInvoices: false,
    dashCommerceInvoiceIssuer: "Replacement name",
  });
  refundStatus = "succeeded";
  await runDashCommerceSync(runtime);
  expect(observed.some((url) => url.searchParams.get("cursor") === "orders-next")).toBe(true);
  const beforeReplay = await host.inspect.storage.list<BillingInvoice>("billing_documents");
  await runDashCommerceSync(runtime);
  expect(await host.inspect.storage.list<BillingInvoice>("billing_documents")).toEqual(
    beforeReplay,
  );
  expect(await host.inspect.storage.list("contacts")).toHaveLength(1);
  expect(await host.inspect.storage.list("commerce_customers")).toHaveLength(1);
  const [order] = await host.inspect.storage.list("commerce_orders");
  expect(order?.data).toMatchObject({ refunds: [{ id: "refund-1", status: "succeeded" }] });
  expect(JSON.stringify(order)).not.toMatch(/sensitive-provider-internal-id|40 Sample Street/);
  const [invoice] = await host.inspect.storage.list<BillingInvoice>("billing_documents");
  expect(await host.inspect.storage.list("billing_documents")).toHaveLength(1);
  expect(invoice?.id).toBe(issued?.id);
  expect(invoice?.data).toMatchObject({
    issuer: "Example Store",
    issuedAt: issued?.data.issuedAt,
    entries: [
      { kind: "payment", amount: 14_500 },
      { kind: "refund", amount: 4500 },
    ],
  });
  const orders = await host.admin.act("/contacts", "commerce-orders", {
    value: { id: contact?.id },
  });
  expect(JSON.stringify(orders)).toContain("NGN 145.00");
  const relayCalls = calls.filter(({ pluginId }) => pluginId === "emdashjetpack-crm");
  const providerCalls = calls.filter(({ pluginId }) => pluginId !== "emdashjetpack-crm");
  expect(relayCalls.length).toBeGreaterThan(0);
  expect(relayCalls.map(({ method }) => method)).toEqual(relayCalls.map(() => "POST"));
  expect(providerCalls.map(({ pluginId, method }) => [pluginId, method])).toEqual(
    providerCalls.map(() => [source, "GET"]),
  );
  const orderCalls = providerCalls.filter(
    ({ path }) => path !== "/admin/customers" && path !== "/admin/orders",
  );
  expect(orderCalls.length).toBeGreaterThan(0);
  expect(orderCalls.map(({ path, id }) => [path, id])).toEqual(
    orderCalls.map(() => ["/admin/orders/item", "order-1"]),
  );
  const detail = await host.admin.act("/contacts", "commerce-order", {
    value: { id: contact?.id, orderId: order?.id },
  });
  expect(JSON.stringify(detail)).toContain("NGN 45.00");
  expect(JSON.stringify(detail)).toContain("View CRM invoice");
  const invoicePage = await host.admin.act("/invoices", "billing-open", {
    value: { id: invoice?.id },
  });
  expect(JSON.stringify(invoicePage)).toContain("View DashCommerce order");
  expect(JSON.stringify(invoicePage)).toContain("Partially refunded");
  expect(JSON.stringify(invoicePage)).not.toContain("Record transaction");
  const customer = await host.fixtures.user({ email: "shopper@example.test", role: "subscriber" });
  const ready = await host.admin.act("/contacts", "open", { value: { id: contact?.id } });
  const linked = await host.admin.act("/contacts", "portal-link", {
    value: findButton(ready, "portal-link"),
  });
  expect(linked.toast?.type).toBe("success");
  const portal = await host.transport.invokeRoute(
    "client-portal",
    {
      operation: "detail",
      id: invoice?.id,
    },
    { method: "POST", user: customer },
  );
  expect(portal).toMatchObject({
    view: "detail",
    document: {
      balance: "NGN 0.00",
      status: "Partially refunded",
      total: "NGN 145.00",
      discount: "NGN -25.00",
      shipping: "NGN 10.00",
      tax: "NGN 10.00",
      lines: [{ description: "Notebook", quantity: "2", price: "NGN 75.00", total: "NGN 150.00" }],
    },
  });
  expect(JSON.stringify(portal)).not.toContain("refund-1");
  expect(
    JSON.stringify(await host.inspect.storage.get("contacts", contact!.id)).match(
      /DashCommerce payment recorded/g,
    ),
  ).toHaveLength(1);
});

it("keeps the checkpoint unchanged when the source batch is invalid", async () => {
  const rejected = await host.transport.invokeRoute("commerce-sync", {
    operation: "apply",
    source,
    revision: null,
    next: { customers: null, orders: "next" },
    customers: [{ id: "bad", email: "broken" }],
    orders: [],
  });
  expect(rejected).toEqual({ ok: false, error: "invalid_batch" });
  expect(await host.inspect.kv.get(`commerce:cursor:${source}`)).toBeNull();
});

it("requires a reconciled, complete paid order and namespaces invoices by store", async () => {
  const next = { customers: null, orders: null };
  const base: CommerceOrder = {
    order: {
      id: "source-order",
      orderNumber: "001",
      customerId: "new-customer",
      customerEmail: "buyer@example.test",
      status: "processing",
      paymentStatus: "paid",
      createdAt: date,
      updatedAt: date,
      subtotal: isk(1000),
      taxTotal: isk(0),
      discountTotal: isk(0),
      shippingTotal: isk(0),
      total: isk(1000),
      paidTotal: isk(1000),
      refundedTotal: isk(0),
    },
    items: [
      {
        id: "stock",
        name: "Product",
        quantity: 1,
        unitPrice: isk(1000),
        lineSubtotal: isk(1000),
        taxAmount: isk(0),
        total: isk(1000),
      },
    ],
    refunds: [],
  };
  const apply = async (store: string, order: CommerceOrder) => {
    const { revision } = z.object({ revision: z.string().nullable() }).parse(
      await host.transport.invokeRoute("commerce-sync", {
        operation: "read",
        source: store,
      }),
    );
    expect(
      await host.transport.invokeRoute("commerce-sync", {
        operation: "apply",
        source: store,
        revision,
        next,
        customers: [],
        orders: [order],
      }),
    ).toEqual({ ok: true });
  };
  await host.actions.plugin.updateSettings({ dashCommerceInvoices: true });
  await apply(source, { ...base, items: [] });
  await apply(source, { ...base, order: { ...base.order, paidTotal: isk(900) } });
  await apply(source, { ...base, order: { ...base.order, status: "on-hold" } });
  await apply(source, { ...base, order: { ...base.order, refundedTotal: isk(100) } });
  expect(await host.inspect.storage.list("billing_documents")).toHaveLength(0);
  expect(await host.inspect.storage.list("commerce_orders")).toHaveLength(1);
  const newer = {
    ...base,
    order: {
      ...base.order,
      updatedAt: "2026-11-04T10:00:00.000Z",
      status: "refunded" as const,
      paymentStatus: "refunded" as const,
      refundedTotal: isk(1000),
    },
    refunds: [
      { id: "fully-refunded", status: "succeeded" as const, amount: isk(1000), createdAt: date },
    ],
  };
  await apply(source, newer);
  await apply(source, base);
  await apply("second-store", base);
  const invoices = await host.inspect.storage.list<BillingInvoice>("billing_documents");
  expect(invoices).toHaveLength(2);
  const original = invoices.find(({ data }) => data.commerce?.source === source);
  expect(original?.data).toMatchObject({
    precision: 0,
    entries: [
      { kind: "payment", amount: 1000 },
      { kind: "refund", amount: 1000 },
    ],
  });
  const page = await host.admin.act("/invoices", "billing-open", { value: { id: original?.id } });
  expect(JSON.stringify(page)).toContain("ISK 1000");
  expect(JSON.stringify(page)).toContain('"value":"Refunded"');
});
