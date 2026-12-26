import {
  object as valObject,
  crmString,
  withContactParse,
  safeParseCrm,
} from "../../shared/src/crm-validation.js";
import { validatedStorage } from "../../shared/src/validated-storage.js";
import { pluginRoute } from "emdash/plugin";
import type { PluginContext } from "emdash/plugin";

import { CrmContactRecordSchema } from "../../shared/src/crm-contacts.js";
import { commerceOrderSchema, commerceSyncSchema } from "../../shared/src/crm-commerce.ts";
import type { CommerceCustomer, CommerceOrder } from "../../shared/src/crm-commerce.ts";
import { commerceInvoiceSettings, syncCommerceInvoice } from "./commerce-invoice.js";
import { contactByEmail, contacts, createContact } from "./contacts.js";

type CustomerLink = { contactId: string };
export type SyncedOrder = CommerceOrder & { contactId: string; source: string; createdAt: string };
const customerLinkSchema = withContactParse(valObject({ contactId: crmString }));
const orderMetadata = withContactParse(
  valObject({ contactId: crmString, source: crmString, createdAt: crmString }),
);
const orderSchema = {
  parse(data: unknown): SyncedOrder {
    const parsed = safeParseCrm(commerceOrderSchema, data);
    if (!parsed.success) {
      throw new Error("Invalid stored DashCommerce order");
    }
    return { ...parsed.data, ...orderMetadata.parse(data) };
  },
};

export function commerceOrders(ctx: PluginContext) {
  return validatedStorage(ctx.storage.commerce_orders, orderSchema);
}

type SyncState = { customers: string | null; orders: string | null; syncedAt?: string };

async function linkCustomer(
  ctx: PluginContext,
  source: string,
  customer: Pick<CommerceCustomer, "id" | "email" | "firstName" | "lastName">,
): Promise<string> {
  const links = validatedStorage(ctx.storage.commerce_customers, customerLinkSchema);
  const key = `${source}:${customer.id}`;
  const linked = await links.get(key);
  if (linked) {
    return linked.contactId;
  }

  const collection = contacts(ctx);
  const existing = await contactByEmail(collection, customer.email);
  const now = new Date().toISOString();
  const name = [customer.firstName, customer.lastName].filter(Boolean).join(" ").slice(0, 120);
  const id =
    existing?.id ??
    (await createContact(collection, {
      email: customer.email,
      name: name || undefined,
      stage: "lead",
      tags: [],
      source: "dashcommerce",
      createdAt: now,
      updatedAt: now,
      timeline: [{ at: now, type: "created", summary: "Imported from DashCommerce" }],
    })) ??
    (await contactByEmail(collection, customer.email))?.id;
  if (!id) {
    throw new Error("Could not link DashCommerce contact.");
  }
  const result = await links.compareAndSet(key, null, { contactId: id } satisfies CustomerLink);
  if (result.applied) {
    return id;
  }
  const winner = await links.get(key);
  if (!winner) {
    throw new Error("DashCommerce contact link changed.");
  }
  return winner.contactId;
}

async function qualifyCustomer(ctx: PluginContext, id: string) {
  const collection = contacts(ctx);
  for (let attempt = 0; attempt < 8; attempt++) {
    const stored = await collection.getVersioned(id);
    if (!stored) {
      throw new Error("Linked DashCommerce contact is unavailable.");
    }
    const contact = CrmContactRecordSchema.parse(stored.value);
    if (contact.stageManaged || (contact.stage !== "lead" && contact.stage !== "qualified")) {
      return;
    }
    const at = new Date().toISOString();
    const result = await collection.compareAndSet(id, stored.revision, {
      ...contact,
      updatedAt: at,
      stage: "customer",
      timeline: [
        ...contact.timeline,
        { at, type: "stage_change", summary: "DashCommerce payment recorded" },
      ],
    });
    if (result.applied) {
      return;
    }
  }
  throw new Error("DashCommerce contact changed during sync.");
}

async function syncOrder(
  ctx: PluginContext,
  source: string,
  snapshot: CommerceOrder,
  invoiceSettings: Awaited<ReturnType<typeof commerceInvoiceSettings>>,
) {
  const { order } = snapshot;
  const orderId = `${source}:${order.id}`;
  const collection = commerceOrders(ctx);
  for (let attempt = 0; attempt < 8; attempt++) {
    const current = await collection.getVersioned(orderId);
    const existing = current?.value;
    if (existing && Date.parse(existing.order.updatedAt) > Date.parse(order.updatedAt)) {
      return;
    }
    const contactId =
      existing?.order.customerId === order.customerId
        ? existing.contactId
        : await linkCustomer(ctx, source, { id: order.customerId, email: order.customerEmail });
    if (
      order.paidTotal.amount > 0 &&
      ["paid", "partially-refunded", "refunded"].includes(order.paymentStatus)
    ) {
      await qualifyCustomer(ctx, contactId);
    }
    const { billingAddress: _address, ...orderForHistory } = order;
    const record: SyncedOrder = {
      ...snapshot,
      order: orderForHistory,
      contactId,
      source,
      createdAt: order.createdAt,
    };
    if (!existing || JSON.stringify(existing) !== JSON.stringify(record)) {
      const saved = await collection.compareAndSet(orderId, current?.revision ?? null, record);
      if (!saved.applied) {
        continue;
      }
    }
    await syncCommerceInvoice(ctx, source, contactId, snapshot, invoiceSettings);
    return;
  }
  throw new Error("DashCommerce order changed during sync.");
}

export const commerceSyncRoute = pluginRoute({
  methods: ["POST"],
  permission: "plugins:manage",
  request: { body: "json", maxBytes: 1024 * 1024 },
  handler: async ({ input, user }, ctx) => {
    // Private HTTP routes require an authenticated caller. Only the trusted host relay calls this without one.
    if (user) {
      return { ok: false, error: "host_only" };
    }
    const parsed = safeParseCrm(commerceSyncSchema, input);
    if (!parsed.success) {
      return { ok: false, error: "invalid_batch" };
    }
    const sync = parsed.data;
    const key = `commerce:cursor:${sync.source}`;
    const current = await ctx.kv.getVersioned<SyncState>(key);
    if (sync.operation === "read") {
      return {
        ok: true,
        revision: current?.revision ?? null,
        cursor: current?.value ?? { customers: null, orders: null },
      };
    }
    const leaseKey = `${key}:lease`;
    const lease = await ctx.kv.getVersioned<{ expires: number }>(leaseKey);
    if (lease && lease.value.expires > Date.now()) {
      return { ok: false, error: "checkpoint_changed" };
    }
    const claim = await ctx.kv.compareAndSet(leaseKey, lease?.revision ?? null, {
      expires: Date.now() + 120_000,
    });
    if (!claim.applied) {
      return { ok: false, error: "checkpoint_changed" };
    }
    try {
      const latest = await ctx.kv.getVersioned<SyncState>(key);
      if ((latest?.revision ?? null) !== sync.revision) {
        return { ok: false, error: "checkpoint_changed" };
      }
      for (const customer of sync.customers) {
        await linkCustomer(ctx, sync.source, customer);
      }
      if (sync.orders.length) {
        const invoiceSettings = await commerceInvoiceSettings(ctx);
        for (const snapshot of sync.orders) {
          await syncOrder(ctx, sync.source, snapshot, invoiceSettings);
        }
      }
      const saved = await ctx.kv.compareAndSet(key, sync.revision, {
        ...sync.next,
        syncedAt: new Date().toISOString(),
      });
      return saved.applied ? { ok: true } : { ok: false, error: "checkpoint_changed" };
    } finally {
      await ctx.kv.compareAndDelete(leaseKey, claim.revision);
    }
  },
});
