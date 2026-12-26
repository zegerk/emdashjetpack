import type { EmDashRuntime } from "emdash/middleware";

import { DASHCOMMERCE_PLUGIN_ID, JETPACK_CRM_PLUGIN_ID, jetpackRuntimePluginId } from "./index.js";

type Cursor = { customers: string | null; orders: string | null };

function object(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected an object from the commerce sync route.");
  }
  const entries: Array<[string, unknown]> = Object.entries(value);
  return Object.fromEntries(entries);
}

function pick(value: unknown, keys: Array<string>) {
  const row = object(value);
  return Object.fromEntries(keys.map((key) => [key, row[key]]));
}

function list(value: unknown, max: number): Array<unknown> {
  if (!Array.isArray(value) || value.length > max) {
    throw new Error("DashCommerce returned an invalid page.");
  }
  return value;
}

function cursor(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) {
    throw new Error("DashCommerce returned an invalid cursor.");
  }
  return value;
}

function isNativeResponse(value: unknown): value is Pick<Response, "ok" | "json"> {
  return Boolean(
    value &&
    typeof value === "object" &&
    "ok" in value &&
    typeof value.ok === "boolean" &&
    "json" in value &&
    typeof value.json === "function",
  );
}

async function call(
  runtime: Pick<EmDashRuntime, "handlePluginApiRoute">,
  pluginId: string,
  path: string,
  params: URLSearchParams = new URLSearchParams(),
  body?: unknown,
) {
  const url = new URL(`/_emdash/api/plugins/${pluginId}${path}`, "https://internal.invalid");
  url.search = params.toString();
  const init: RequestInit =
    body === undefined
      ? { method: "GET" }
      : {
          method: "POST",
          body: JSON.stringify(body),
          headers: { "Content-Type": "application/json" },
        };
  const request = new Request(url, init);
  const result = await runtime.handlePluginApiRoute(pluginId, request.method, path, request);
  if (!result.success) {
    throw new Error(`Commerce sync could not execute ${pluginId}${path}.`);
  }

  // DashCommerce native routes return a Response as data. Check the shape across runtime realms.
  const data: unknown = result.data;
  if (isNativeResponse(data)) {
    if (!data.ok) {
      throw new Error(`DashCommerce could not complete ${path}.`);
    }
    const json: unknown = await data.json();
    return object(json);
  }
  return object(data);
}

async function page(
  runtime: Pick<EmDashRuntime, "handlePluginApiRoute">,
  pluginId: string,
  path: string,
  limit: number,
  after: string | null,
) {
  const params = new URLSearchParams({ limit: String(limit) });
  if (after) {
    params.set("cursor", after);
  }
  const result = await call(runtime, pluginId, path, params);
  const next = cursor(result.cursor);
  if (typeof result.hasMore !== "boolean" || (result.hasMore && (!next || next === after))) {
    throw new Error("DashCommerce pagination did not advance.");
  }
  return { items: list(result.items, limit), next: result.hasMore ? next : null };
}

async function readOrder(
  runtime: Pick<EmDashRuntime, "handlePluginApiRoute">,
  pluginId: string,
  row: unknown,
) {
  const { id } = object(row);
  if (typeof id !== "string" || !id || id.length > 128) {
    throw new Error("DashCommerce returned an invalid order ID.");
  }
  const detail = await call(runtime, pluginId, "/admin/orders/item", new URLSearchParams({ id }));
  const order = pick(detail.order, [
    "id",
    "customerId",
    "customerEmail",
    "orderNumber",
    "status",
    "paymentStatus",
    "createdAt",
    "updatedAt",
    "paidAt",
    "billingAddress",
    "subtotal",
    "discountTotal",
    "shippingTotal",
    "taxTotal",
    "total",
    "paidTotal",
    "refundedTotal",
  ]);
  if (order.id !== id) {
    throw new Error("DashCommerce order ID did not match the list.");
  }
  return {
    order: {
      ...order,
      billingAddress:
        order.billingAddress === null || order.billingAddress === undefined
          ? undefined
          : pick(order.billingAddress, [
              "firstName",
              "lastName",
              "company",
              "line1",
              "line2",
              "city",
              "region",
              "postalCode",
              "country",
            ]),
    },
    items: list(detail.items, 200).map((item) =>
      pick(item, ["id", "name", "quantity", "unitPrice", "lineSubtotal", "taxAmount", "total"]),
    ),
    refunds: list(detail.refunds, 100).map((refund) =>
      pick(refund, ["id", "status", "amount", "createdAt"]),
    ),
  };
}

export async function runDashCommerceSync(
  runtime: Pick<EmDashRuntime, "handlePluginApiRoute">,
  source = DASHCOMMERCE_PLUGIN_ID,
): Promise<{ customers: number; orders: number; more: boolean }> {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(source)) {
    throw new Error("Invalid DashCommerce plugin ID.");
  }
  const crm = (body: unknown) =>
    call(runtime, jetpackRuntimePluginId(JETPACK_CRM_PLUGIN_ID), "/commerce-sync", undefined, body);
  const checkpoint = await crm({ operation: "read", source });
  if (checkpoint.ok !== true) {
    throw new Error("CRM refused to read the DashCommerce checkpoint.");
  }
  const state = object(checkpoint.cursor);
  const [customers, orders] = await Promise.all([
    page(runtime, source, "/admin/customers", 10, cursor(state.customers)),
    page(runtime, source, "/admin/orders", 5, cursor(state.orders)),
  ]);
  const snapshots = await Promise.all(orders.items.map((row) => readOrder(runtime, source, row)));
  const next: Cursor = { customers: customers.next, orders: orders.next };
  const applied = await crm({
    operation: "apply",
    source,
    revision: checkpoint.revision,
    customers: customers.items.map((row) =>
      pick(row, ["id", "email", "firstName", "lastName", "updatedAt"]),
    ),
    orders: snapshots,
    next,
  });
  if (applied.ok !== true && applied.error !== "checkpoint_changed") {
    throw new Error("CRM refused the DashCommerce batch.");
  }
  return {
    customers: customers.items.length,
    orders: snapshots.length,
    more: Boolean(next.customers || next.orders),
  };
}

/** Call this from a trusted host scheduler. The runtime does not authenticate this callback. */
export async function syncDashCommerce(source = DASHCOMMERCE_PLUGIN_ID) {
  const { withEmDashRuntime } = await import("emdash/middleware");
  return withEmDashRuntime((runtime) => runDashCommerceSync(runtime, source));
}
