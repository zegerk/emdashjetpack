import { z } from "../../shared/src/validated-storage.js";
import type { Block, BlockResponse } from "@emdash-cms/blocks/server";
import { createPluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import type { PluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import type { BillingDocument, StandaloneTransaction } from "../../shared/src/crm-billing.js";

const quotes = "/quotes";
const invoices = "/invoices";
const recipient = "billing@example.test";
let host: PluginRuntimeTestHost;

beforeEach(async () => {
  host = await createPluginRuntimeTestHost();
  await host.actions.plugin.activate();
  const lead = await host.actions.routes.request("leads", {
    body: { email: recipient, name: "Original customer" },
  });
  expect(lead.ok).toBe(true);
});
afterEach(async () => host.dispose());

function button(response: BlockResponse, actionId: string) {
  for (const block of response.blocks) {
    if (block.type !== "actions") {
      continue;
    }
    for (const item of block.elements) {
      if (item.type === "button" && item.action_id === actionId) {
        return item.value;
      }
    }
  }
  throw new Error(`Missing ${actionId} action.`);
}

function form(response: BlockResponse, label: string) {
  const block = response.blocks.find(
    (item): item is Extract<Block, { type: "form" }> =>
      item.type === "form" && item.submit.label === label,
  );
  if (!block) {
    throw new Error(`Missing ${label} form.`);
  }
  return block.submit.action_id;
}

async function create(kind: "quote" | "invoice", currency = "NGN") {
  return host.admin.submit(kind === "quote" ? quotes : invoices, `billing-create:${kind}::`, {
    title: "Implementation",
    issuer: "Example Systems",
    currency,
    contactEmail: recipient,
  });
}

it("issues a tax-inclusive quote, locks its details, and creates only one invoice from acceptance", async () => {
  expect(JSON.stringify(await host.admin.loadPage(quotes))).toContain("CRM quotes");
  expect(JSON.stringify(await host.admin.loadPage(invoices))).toContain("CRM invoices");
  const draft = await create("quote");
  const lineAction = form(draft, "Add line item");
  const quote = await host.admin.submit(quotes, lineAction, {
    description: "Consulting",
    quantity: "2.5",
    price: "10.01",
    tax: "7.5",
  });
  expect(quote.toast).toMatchObject({ type: "success" });
  expect(JSON.stringify(quote)).toContain("NGN 26.91");
  const issued = await host.admin.act(quotes, "billing-issue", {
    value: button(quote, "billing-issue"),
  });
  const stale = await host.admin.submit(quotes, lineAction, {
    description: "Changed description",
    quantity: "1",
    price: "100.00",
  });
  expect(stale.toast).toMatchObject({ type: "error" });
  const accepted = await host.admin.act(quotes, "billing-accepted", {
    value: button(issued, "billing-accepted"),
  });
  const value = button(accepted, "billing-convert");
  const drafts = await Promise.all(
    [1, 2].map(() => host.admin.act(quotes, "billing-convert", { value })),
  );
  expect(drafts.every((response) => response.toast?.type === "success")).toBe(true);

  const records = await host.inspect.storage.list<BillingDocument>("billing_documents");
  const original = records.find(({ data }) => data.kind === "quote");
  const invoice = records.find(({ data }) => data.kind === "invoice");
  expect(records).toHaveLength(2);
  expect(original?.data).toMatchObject({
    status: "accepted",
    issuedBy: expect.any(String),
    decidedBy: expect.any(String),
    lines: [{ description: "Consulting" }],
  });
  expect(invoice?.data).toMatchObject({
    status: "draft",
    quoteId: original?.id,
    recipient: { name: "Original customer", email: recipient },
    lines: original?.data.lines,
  });
  const preview = await host.admin.act(invoices, "billing-preview", { value: { id: invoice?.id } });
  expect(JSON.stringify(preview)).toContain("Total NGN 26.91");
});

it("records payments, credits, and refunds atomically and rejects duplicate or excess amounts", async () => {
  const draft = await create("invoice");
  const line = await host.admin.submit(invoices, form(draft, "Add line item"), {
    description: "Service",
    quantity: "1",
    price: "100.00",
  });
  const issued = await host.admin.act(invoices, "billing-issue", {
    value: button(line, "billing-issue"),
  });
  const payment = {
    kind: "payment",
    amount: "60",
    reference: "BANK-1",
    occurredOn: new Date().toISOString().slice(0, 10),
  };
  const initialAction = form(issued, "Record transaction");
  const races = await Promise.all([
    host.admin.submit(invoices, initialAction, payment),
    host.admin.submit(invoices, initialAction, { ...payment, reference: "BANK-2" }),
  ]);
  expect(races.filter(({ toast }) => toast?.type === "success")).toHaveLength(1);
  const [invoice] = await host.inspect.storage.list<BillingDocument>("billing_documents");
  if (invoice?.data.kind !== "invoice") {
    throw new Error("Expected invoice.");
  }
  const [posted] = invoice.data.entries;
  expect(posted).toMatchObject({ amount: 6000, kind: "payment" });
  const replay = await host.admin.submit(invoices, initialAction, {
    ...payment,
    reference: posted?.reference,
  });
  expect(replay.toast?.message).toBe("Transaction already recorded.");

  const open = () => host.admin.act(invoices, "billing-open", { value: { id: invoice.id } });
  const current = await open();
  expect(JSON.stringify(current)).toContain("NGN 40.00");
  const record = async (values: Record<string, string>) =>
    host.admin.submit(invoices, form(await open(), "Record transaction"), {
      ...payment,
      ...values,
    });
  expect((await record({ kind: "refund", amount: "61", reference: "REF-1" })).toast?.type).toBe(
    "error",
  );
  expect((await record({ kind: "credit", amount: "41", reference: "CN-1" })).toast?.type).toBe(
    "error",
  );
  expect((await record({ kind: "credit", amount: "40", reference: "CN-1" })).toast?.type).toBe(
    "success",
  );
  expect(JSON.stringify(await open())).toContain("Settled");
  expect((await record({ kind: "refund", amount: "10", reference: "REF-1" })).toast?.type).toBe(
    "success",
  );
  expect(JSON.stringify(await open())).toContain("NGN 10.00");
  const stored = await host.inspect.storage.get<BillingDocument>("billing_documents", invoice.id);
  expect(stored).toMatchObject({
    entries: [
      { kind: "payment", amount: 6000, staffId: expect.any(String) },
      { kind: "credit", amount: 4000 },
      { kind: "refund", amount: 1000 },
    ],
  });
});

it("records standalone payments, refunds, and credit notes from contact and company records", async () => {
  const contacts = "/contacts";
  const companies = "/companies";
  const transactions = "/transactions";
  const [contact] = await host.inspect.storage.list("contacts");
  await host.admin.submit(companies, "company-create", { name: "Northstar Systems" });
  const [company] = await host.inspect.storage.list("companies");

  const contactPage = await host.admin.act(contacts, "open", { value: { id: contact!.id } });
  const companyPage = await host.admin.act(companies, "company-open", {
    value: { id: company!.id },
  });
  const contactScope = button(contactPage, "transactions-list");
  const companyScope = button(companyPage, "transactions-list");
  const account = (value: unknown) => host.admin.act(transactions, "transactions-list", { value });
  const contactForm = form(await account(contactScope), "Record transaction");
  const companyForm = form(await account(companyScope), "Record transaction");

  const payment = {
    kind: "payment",
    amount: "125.25",
    currency: "ngn",
    reference: "BANK-125",
    occurredOn: "2025-01-02",
    description: "Bank transfer",
  };
  const recordContact = (values: typeof payment) =>
    host.admin.submit(contacts, contactForm, values);
  const draft = await create("invoice");
  const { id: invoiceId } = z.object({ id: z.string() }).parse(button(draft, "billing-issue"));
  const invoice = await host.inspect.storage.get("billing_documents", invoiceId);

  const retries = await Promise.all([recordContact(payment), recordContact(payment)]);
  expect(
    retries.map(({ toast }) => toast?.message).sort((a, b) => (a ?? "").localeCompare(b ?? "")),
  ).toEqual(["Transaction already recorded.", "Transaction recorded."]);
  expect((await recordContact({ ...payment, amount: "125.26" })).toast?.type).toBe("error");
  expect(
    (
      await recordContact({
        ...payment,
        kind: "refund",
        currency: "USD",
        amount: "10.10",
        reference: "REF-1",
      })
    ).toast?.type,
  ).toBe("success");
  expect(
    (
      await host.admin.submit(companies, companyForm, {
        ...payment,
        kind: "credit",
        currency: "JPY",
        amount: "800",
        reference: "CN-1",
        description: "",
      })
    ).toast?.type,
  ).toBe("success");

  const stored = await host.inspect.storage.list<StandaloneTransaction>("transactions");
  expect(stored.map(({ data }) => data)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "payment",
        currency: "NGN",
        amount: 12_525,
        contactId: contact!.id,
        companyId: "",
        description: "Bank transfer",
        staffId: expect.any(String),
      }),
      expect.objectContaining({
        kind: "refund",
        currency: "USD",
        amount: 1010,
        contactId: contact!.id,
      }),
      expect.objectContaining({
        kind: "credit",
        currency: "JPY",
        amount: 800,
        companyId: company!.id,
        contactId: "",
      }),
    ]),
  );
  expect(stored).toHaveLength(3);
  expect(await host.inspect.storage.get("billing_documents", invoiceId)).toEqual(invoice);

  const global = JSON.stringify(await host.admin.loadPage(transactions));
  expect(global).toContain("Original customer");
  expect(global).toContain("Northstar Systems");
  expect(JSON.stringify(await account(contactScope))).not.toContain("CN-1");
  expect(JSON.stringify(await account(companyScope))).not.toContain("BANK-125");
});

it("rejects invalid standalone transaction details and protects the admin boundary", async () => {
  const [contact] = await host.inspect.storage.list("contacts");
  const page = "/transactions";
  const action_id = `transactions-record:${contact!.id}:`;
  const values = {
    kind: "payment",
    amount: "10",
    currency: "NGN",
    reference: "BANK",
    occurredOn: "2025-02-01",
  };
  const user = await host.fixtures.user({ email: recipient, role: "subscriber" });
  const denied = await host.actions.routes.request("admin", {
    user,
    headers: { "X-EmDash-Request": "1" },
    body: { type: "form_submit", action_id, values },
  });
  expect(denied.status).toBe(403);

  for (const fields of [
    { amount: "1.5", currency: "JPY" },
    { currency: "ZZZ" },
    { amount: "0" },
    { occurredOn: "2025-02-30" },
    { occurredOn: "9999-01-01" },
  ]) {
    expect((await host.admin.submit(page, action_id, { ...values, ...fields })).toast?.type).toBe(
      "error",
    );
  }
  const unknown = await host.admin.submit(page, `transactions-record:${"0".repeat(32)}:`, values);
  expect(JSON.stringify(unknown)).toContain("Contact or company unavailable.");
  expect(await host.inspect.storage.list("transactions")).toHaveLength(0);
});

it("rejects decimal prices in a zero-decimal currency and refuses to issue an empty draft", async () => {
  const draft = await create("invoice", "JPY");
  const rejected = await host.admin.submit(invoices, form(draft, "Add line item"), {
    description: "Service",
    quantity: "1",
    price: "100.50",
  });
  expect(rejected.toast?.type).toBe("error");
  const empty = await host.admin.act(invoices, "billing-issue", {
    value: button(rejected, "billing-issue"),
  });
  expect(empty.toast?.type).toBe("error");
  expect((await host.inspect.storage.list("billing_documents"))[0]?.data).toMatchObject({
    currency: "JPY",
    precision: 0,
    status: "draft",
    lines: [],
  });
});

it("authorizes staff billing exports independently from the customer portal", async () => {
  const draft = await create("quote");
  const { id } = z.object({ id: z.string() }).parse(button(draft, "billing-issue"));
  const admin = await host.fixtures.user({ email: "billing-admin@example.test", role: "admin" });
  const editor = await host.fixtures.user({ email: "billing-editor@example.test", role: "editor" });
  const subscriber = await host.fixtures.user({ email: recipient, role: "subscriber" });
  const input = { id, role: 50 };
  const headers = { "X-EmDash-Request": "1" };
  const noUser = await host.actions.routes.request("billing-export", { body: input, headers });
  expect(noUser.status).toBe(401);
  for (const user of [editor, subscriber]) {
    const denied = await host.actions.routes.request("billing-export", {
      body: input,
      headers,
      user,
    });
    expect(denied.status).toBe(403);
    expect(
      await host.transport.invokeRoute("billing-export", input, { method: "POST", user }),
    ).toEqual({ view: "unlinked" });
  }
  const exported = await host.transport.invokeRoute("billing-export", input, {
    method: "POST",
    user: admin,
  });
  expect(exported).toEqual({
    view: "detail",
    document: expect.objectContaining({
      id,
      kind: "quote",
      status: "Draft",
      recipient: "Original customer",
      total: "NGN 0.00",
    }),
  });
  expect(exported).toHaveProperty("document");
  expect(exported).not.toHaveProperty("document.response");
  expect(
    await host.transport.invokeRoute(
      "billing-export",
      { id: "bad-id" },
      {
        method: "POST",
        user: admin,
      },
    ),
  ).toEqual({ view: "missing" });
  expect(
    JSON.stringify(await host.admin.act(quotes, "billing-open", { value: { id } })),
  ).not.toContain("Download PDF");
});
