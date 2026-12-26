import { readCrmFileResult } from "../../astro/src/crm-file-types.js";
import { createPluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import type { PluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import type { BillingDocument, StandaloneTransaction } from "../../shared/src/crm-billing.js";

const page = "/wordpress-billing";
const source = "https://wordpress.example.test";
const email = "buyer@example.test";
const date = "2025-04-14";
const totals = {
  subtotal: "95.00",
  tax: "5.00",
  discount: "2.50",
  shipping: "3.00",
  total: "100.50",
};
const entry = {
  id: "27",
  kind: "payment",
  currency: "USD",
  amount: "100.50",
  status: "Completed",
  reference: "BANK-27",
  occurredOn: date,
};
const doc = {
  id: "12",
  issuer: "Source Company",
  title: "Spring order",
  contactEmail: email,
  currency: "USD",
  date,
  updatedOn: "2025-04-20",
  reference: "LEG-12",
  status: "paid",
  kind: "invoice",
  dueOn: "2025-05-14",
  totals,
  lines: [
    {
      id: "23",
      description: "Consulting",
      quantity: "2.50",
      price: "38.00",
      amounts: { subtotal: "95.00", tax: "5.00", total: "100.00" },
    },
  ],
  entries: [
    entry,
    { ...entry, id: "28", amount: "50.00", reference: "FAILED-28", status: "Failed" },
    { ...entry, id: "29", kind: "refund", amount: "20.00", reference: "REF-29" },
  ],
};
let host: PluginRuntimeTestHost;

beforeEach(async () => {
  host = await createPluginRuntimeTestHost();
  await host.actions.plugin.activate();
});
afterEach(async () => host.dispose());

const submit = (records: Array<unknown>, companies = {}, sourceKey = source) =>
  host.admin.submit(page, "wordpress-billing-import", {
    batch: JSON.stringify({ source: sourceKey, records }),
    companies: JSON.stringify(companies),
  });

it("imports a historical quote, invoice ledger, and company credit note once", async () => {
  expect(JSON.stringify(await host.admin.loadPage(page))).toContain("Import records");
  const contact = await host.actions.routes.request("leads", { body: { email, name: "Buyer" } });
  expect(contact.ok).toBe(true);
  await host.admin.submit("/companies", "company-create", { name: "County Services" });
  const [company] = await host.inspect.storage.list("companies");
  const ids = { "19": company!.id };
  const quote = {
    ...doc,
    kind: "quote",
    status: "accepted",
    decidedOn: date,
    reference: "QUO-LEG-12",
    terms: "Proposal text",
    entries: [],
  };
  const credit = {
    ...entry,
    id: "31",
    amount: "15.00",
    kind: "credit",
    company: "19",
    reference: "CR-31",
  };
  const records = [doc, quote, credit];
  const runs = await Promise.all([submit(records, ids), submit(records, ids)]);
  expect(runs.every(({ toast }) => toast?.type === "success")).toBe(true);
  expect((await submit(records, ids)).toast?.message).toBe("Imported 0. Already imported 3.");
  expect((await submit([{ ...credit, kind: "refund" }], ids)).toast?.message).toBe(
    "Imported 0. Already imported 1.",
  );

  const stored = await host.inspect.storage.list<BillingDocument>("billing_documents");
  expect(stored).toHaveLength(2);
  const invoice = stored.find(({ data }) => data.kind === "invoice");
  expect(invoice?.data).toMatchObject({
    wordpress: { source, id: "12", reference: "LEG-12", status: "paid", totals: { total: 10_050 } },
    issuedAt: "2025-04-14T00:00:00.000Z",
    updatedAt: "2025-04-20T00:00:00.000Z",
    lines: [{ quantityMillis: 2500, recordedAmounts: { subtotal: 9500, tax: 500, total: 10_000 } }],
    entries: [
      { id: "27", amount: 10_050, sourceStatus: "Completed" },
      { id: "28", amount: 5000, sourceStatus: "Failed" },
      { id: "29", kind: "refund", amount: 2000 },
    ],
  });
  expect(stored.find(({ data }) => data.kind === "quote")?.data).toMatchObject({
    status: "accepted",
    decidedAt: "2025-04-14T00:00:00.000Z",
    terms: "Proposal text",
  });
  const [transaction] = await host.inspect.storage.list<StandaloneTransaction>("transactions");
  expect(transaction?.data).toMatchObject({ kind: "credit", companyId: company!.id, amount: 1500 });
  const view = JSON.stringify(
    await host.admin.act("/invoices", "billing-open", { value: { id: invoice!.id } }),
  );
  expect(view).toContain("LEG-12");
  expect(view).toContain("Payment (Failed)");
  expect(view).toContain("USD 80.50");
  expect(view).toContain("USD 0.00");
  expect(view).not.toContain("Record transaction");
  expect(view).not.toContain("Deliver in portal");
});

it("reports rejected records and retries after a recipient is available without duplicating valid records", async () => {
  const user = await host.fixtures.user({ email: "subscriber@example.test", role: "subscriber" });
  const denied = await host.actions.routes.request("admin", {
    user,
    headers: { "X-EmDash-Request": "1" },
    body: {
      type: "form_submit",
      action_id: "wordpress-billing-import",
      values: { batch: JSON.stringify({ source, records: [doc] }) },
    },
  });
  expect(denied.status).toBe(403);
  const orphan = { ...entry, id: "55" };
  const mixed = { ...doc, id: "13", entries: [{ ...entry, currency: "NGN" }] };
  const issue = {
    id: "21",
    kind: "invoice",
    error: "The linked contact is missing a usable email.",
  };
  const first = await submit([doc, orphan, issue]);
  expect(first.toast).toMatchObject({ type: "error", message: "Imported 1. Already imported 0." });
  expect(JSON.stringify(first)).toContain("Import or map the billing recipient first.");
  expect(JSON.stringify(first)).toContain("WordPress record 21");
  expect(await host.inspect.storage.list("billing_documents")).toHaveLength(0);
  await host.actions.routes.request("leads", { body: { email, name: "Buyer" } });
  const retry = await submit([doc, orphan, mixed]);
  expect(retry.toast).toMatchObject({ type: "error", message: "Imported 1. Already imported 1." });
  expect(JSON.stringify(retry)).toContain("different currency");
  expect(await host.inspect.storage.list("transactions")).toHaveLength(1);
  expect(await host.inspect.storage.list("billing_documents")).toHaveLength(1);
  expect((await submit([doc], {}, "another-site")).toast?.message).toBe(
    "Imported 1. Already imported 0.",
  );
  expect(await host.inspect.storage.list("billing_documents")).toHaveLength(2);
});

it("imports several company memberships for one contact and uses the source company in billing", async () => {
  await host.admin.submit("/companies", "company-create", { name: "Existing primary" });
  const [existing] = await host.inspect.storage.list("companies");
  await host.actions.routes.request("leads", { body: { email, name: "Shared buyer" } });
  const [contact] = await host.inspect.storage.list("contacts");
  const picker = await host.admin.act("/contacts", "company-picker", {
    value: { id: contact!.id },
  });
  const assign = picker.blocks.find(
    (block) => block.type === "section" && block.accessory?.type === "button",
  );
  if (assign?.type !== "section" || assign.accessory?.type !== "button") {
    throw new Error("Missing company picker");
  }
  await host.admin.act("/contacts", "company-assign", { value: assign.accessory.value });

  const company = {
    kind: "company",
    id: "19",
    name: "Northstar",
    email: "billing@northstar.test",
    phone: "+234555",
    address: "Station Road",
    status: "Customer",
  };
  const sameName = { ...company, id: "20", email: "" };
  const link = {
    kind: "company-contact",
    id: "71",
    company: "19",
    contactEmail: "BUYER@example.test",
  };
  const second = { ...link, id: "72", company: "20" };
  const premature = await submit([link]);
  expect(premature.toast?.type).toBe("error");
  expect(JSON.stringify(premature)).toContain("Import WordPress company 19");
  const runs = await Promise.all([
    submit([company, sameName, link, second]),
    submit([company, sameName, link, second]),
  ]);
  expect(runs.every(({ toast }) => toast?.type === "success")).toBe(true);
  expect((await submit([company, sameName, link, second])).toast?.message).toBe(
    "Imported 0. Already imported 4.",
  );
  expect(await host.inspect.storage.list("company_contacts")).toHaveLength(2);

  const stored = await host.inspect.storage.list<{ wordpress?: { id: string }; email: string }>(
    "companies",
  );
  const northstar = stored.find(({ data }) => data.wordpress?.id === "19");
  const other = stored.find(({ data }) => data.wordpress?.id === "20");
  expect(stored).toHaveLength(3);
  expect(northstar?.data).toMatchObject({
    email: company.email,
    phone: company.phone,
    wordpress: { id: "19", source, address: company.address, status: company.status },
  });
  expect(other?.data.email).toBe("");
  expect(await host.inspect.storage.get("contacts", contact!.id)).toMatchObject({
    companyId: existing!.id,
  });
  expect(await host.inspect.storage.get("contacts", contact!.id)).not.toHaveProperty(
    "portalCompanyIds",
  );

  const memberships = JSON.stringify(
    await host.admin.act("/contacts", "company-contact-links", { value: { id: contact!.id } }),
  );
  expect(memberships).toContain(existing!.id);
  expect(memberships).toContain(northstar!.id);
  expect(memberships).toContain(other!.id);
  const companyView = await host.admin.act("/companies", "company-open", {
    value: { id: northstar!.id },
  });
  expect(JSON.stringify(companyView)).toContain("Shared buyer");
  expect(
    JSON.stringify(
      await host.admin.submit("/companies", `segment-create:${northstar!.id}`, {
        name: "Northstar contacts",
        companyOnly: true,
      }),
    ),
  ).toContain(email);

  const invoice = { ...doc, company: "19", contactEmail: undefined };
  const credit = { ...entry, id: "41", kind: "credit", company: "20" };
  expect((await submit([invoice, credit])).toast?.message).toBe("Imported 2. Already imported 0.");
  const [saved] = await host.inspect.storage.list<BillingDocument>("billing_documents");
  expect(saved?.data).toMatchObject({
    companyId: northstar!.id,
    contactId: "",
    recipient: { email: company.email },
  });
  const [creditRow] = await host.inspect.storage.list<StandaloneTransaction>("transactions");
  expect(creditRow?.data).toMatchObject({ companyId: other!.id, contactId: "" });
  expect((await submit([invoice], {}, "different-site")).toast?.type).toBe("error");
  expect((await submit([invoice], {}, source)).toast?.message).toBe(
    "Imported 0. Already imported 1.",
  );
});

it("reuses an explicitly mapped CRM company and retries relationships after the contact import", async () => {
  await host.admin.submit("/companies", "company-create", {
    name: "Existing customer",
    email: "official@example.test",
  });
  const [existing] = await host.inspect.storage.list("companies");
  const company = { kind: "company", id: "19", name: "WordPress company" };
  const link = { kind: "company-contact", id: "71", company: "19", contactEmail: email };
  const first = await submit([company, link], { "19": existing!.id });
  expect(first.toast).toMatchObject({ type: "error", message: "Imported 1. Already imported 0." });
  expect(JSON.stringify(first)).toContain(
    "Import the contact for WordPress relationship 71 first.",
  );
  await host.actions.routes.request("leads", { body: { email, name: "Buyer" } });
  expect((await submit([company, link])).toast?.message).toBe("Imported 1. Already imported 1.");
  expect((await host.inspect.storage.list("companies")).map(({ id }) => id)).toEqual([
    existing!.id,
  ]);
  const invoice = { ...doc, company: "19", contactEmail: undefined };
  await host.admin.submit("/companies", "company-create", { name: "Another company" });
  const other = (await host.inspect.storage.list("companies")).find(
    ({ id }) => id !== existing!.id,
  );
  const conflicting = await submit([invoice], { "19": other!.id });
  expect(conflicting.toast?.type).toBe("error");
  expect(JSON.stringify(conflicting)).toContain("already maps to another CRM company");
  expect((await submit([invoice])).toast?.type).toBe("success");
  const [saved] = await host.inspect.storage.list<BillingDocument>("billing_documents");
  expect(saved?.data).toMatchObject({
    companyId: existing!.id,
    recipient: { email: "official@example.test" },
  });
});

it("backfills custom billing fields and larger attachments on previously imported documents", async () => {
  await host.actions.routes.request("leads", { body: { email, name: "Buyer" } });
  const user = await host.fixtures.user({ email, role: "subscriber" });
  const admin = await host.fixtures.user({ email: "wp-import@example.test", role: "admin" });
  expect((await submit([doc])).toast?.type).toBe("success");
  const [invoice] = await host.inspect.storage.list<BillingDocument>("billing_documents");
  const custom = {
    kind: "billing-field",
    id: "134",
    parentKind: "invoice",
    parentId: doc.id,
    key: "purchase-order",
    label: "Purchase order",
    fieldType: "text",
    value: "  PO-00071  ",
  };
  const txnField = {
    ...custom,
    id: "135",
    transaction: "27",
    label: "Settlement method",
    value: "Transfer",
  };
  const attachment = {
    kind: "billing-attachment",
    id: "96",
    parentKind: "invoice",
    parentId: doc.id,
    asset: "1".repeat(64),
    filename: "signed-terms.txt",
    title: "",
    description: "",
    content: "YWJj".repeat(200_000),
  };
  const rejected = await submit([
    { ...txnField, transaction: "999" },
    { ...custom, parentId: "999" },
  ]);
  expect(rejected.toast?.type).toBe("error");
  expect(await host.inspect.storage.list("wordpress_billing_fields")).toHaveLength(0);
  expect((await submit([custom, txnField, attachment])).toast?.message).toBe(
    "Imported 3. Already imported 0.",
  );
  expect((await submit([custom, txnField, attachment])).toast?.message).toBe(
    "Imported 0. Already imported 3.",
  );

  const details = JSON.stringify(
    await host.admin.act("/invoices", "wordpress-document-details", {
      value: { id: invoice!.id },
    }),
  );
  expect(details).toContain("Purchase order");
  expect(details).toContain("  PO-00071  ");
  expect(details).toContain("Transaction 27 · Settlement method");
  expect(details).toContain("signed-terms.txt");
  expect(await host.inspect.storage.get("billing_documents", invoice!.id)).toEqual(invoice!.data);

  const [file] = await host.inspect.storage.list("files");
  expect(file?.data).toMatchObject({
    owner: `document:${invoice!.id}`,
    visibility: "private",
    parts: 2,
  });
  const download = { operation: "download", id: file!.id };
  expect(
    await host.transport.invokeRoute("files", download, { method: "POST", user: admin }),
  ).toEqual({
    view: "download",
    filename: "signed-terms.txt",
    content: attachment.content,
  });

  const [buyer] = await host.inspect.storage.list("contacts");
  const contactView = await host.admin.act("/contacts", "open", { value: { id: buyer!.id } });
  const link = contactView.blocks
    .flatMap((block) => (block.type === "actions" ? block.elements : []))
    .find((element) => element.type === "button" && element.action_id === "portal-link");
  if (link?.type !== "button") {
    throw new Error("Missing portal grant.");
  }
  await host.admin.act("/contacts", "portal-link", { value: link.value });
  const portal = await host.transport.invokeRoute(
    "client-portal",
    { operation: "detail", id: invoice!.id },
    { method: "POST", user },
  );
  expect(portal).toMatchObject({ view: "detail" });
  expect(JSON.stringify(portal)).not.toContain("PO-00071");
  expect(await host.transport.invokeRoute("files", download, { method: "POST", user })).toEqual({
    view: "missing",
  });

  const owner = `document:${invoice!.id}`;
  const files = async (input: unknown, viewer = admin) =>
    readCrmFileResult(
      await host.transport.invokeRoute("files", input, { method: "POST", user: viewer }),
    );
  const list = { operation: "list", owner };
  expect(await files(list, user)).toMatchObject({ view: "list", items: [] });
  expect(portal).not.toHaveProperty("document.hasAttachments");
  const staff = await files(list);
  const staffFile = staff.view === "list" ? staff.items[0] : undefined;
  if (!staffFile?.revision) {
    throw new Error("Missing staff attachment revision.");
  }
  const share = {
    operation: "visibility",
    owner,
    id: file!.id,
    revision: staffFile.revision,
    shared: true,
  };
  expect(await files(share, user)).toEqual({ view: "unlinked" });
  expect(await files(share)).toEqual({ view: "updated" });
  expect(await files(share)).toEqual({ view: "conflict" });
  expect(await files(list, user)).toMatchObject({
    view: "list",
    items: [{ id: file!.id, title: attachment.filename, visibility: "shared" }],
  });
  expect(await files(download, user)).toMatchObject({
    view: "download",
    content: attachment.content,
  });
  expect(
    await host.transport.invokeRoute(
      "client-portal",
      { operation: "detail", id: invoice!.id },
      { method: "POST", user },
    ),
  ).toMatchObject({ view: "detail", document: { hasAttachments: true } });

  const shared = await files(list);
  const revision = shared.view === "list" ? shared.items[0]?.revision : undefined;
  if (!revision) {
    throw new Error("Missing shared attachment revision.");
  }
  const stop = { ...share, revision, shared: false };
  expect(await files(stop)).toEqual({ view: "updated" });
  expect(await files(download, user)).toEqual({ view: "missing" });
  expect(await files(list, user)).toMatchObject({ view: "list", items: [] });
  expect(await files(download)).toMatchObject({ view: "download" });

  const current = await files(list);
  const currentRevision = current.view === "list" ? current.items[0]?.revision : undefined;
  if (!currentRevision) {
    throw new Error("Missing current attachment revision.");
  }
  const remove = { operation: "remove", owner, id: file!.id, revision: currentRevision };
  expect(await files(remove, user)).toEqual({ view: "missing" });
  expect(await files(remove)).toEqual({ view: "updated" });
  expect(await files(download)).toEqual({ view: "missing" });
  expect(await files(list)).toMatchObject({ view: "list", items: [] });
  expect(await host.inspect.storage.list("file_contents")).toHaveLength(0);
  expect((await submit([attachment])).toast?.message).toBe("Imported 0. Already imported 1.");
  expect(await files(download)).toEqual({ view: "missing" });
  const removed = await host.admin.act("/invoices", "wordpress-document-details", {
    value: { id: invoice!.id },
  });
  expect(JSON.stringify(removed)).not.toContain(attachment.filename);
});

it("shows imported custom fields on a quote and standalone transaction", async () => {
  const quote = { ...doc, contactEmail: undefined, kind: "quote", status: "draft", entries: [] };
  const payment = { ...entry, id: "31" };
  expect((await submit([quote, payment])).toast?.type).toBe("success");
  const detail = {
    kind: "billing-field",
    id: "101",
    parentKind: "quote",
    parentId: quote.id,
    key: "segment",
    label: "Sales category",
    fieldType: "select",
    value: "Academic",
  };
  expect(
    (
      await submit([
        detail,
        { ...detail, id: "102", parentKind: "transaction", parentId: payment.id },
      ])
    ).toast?.type,
  ).toBe("success");
  const [savedQuote] = await host.inspect.storage.list("billing_documents");
  const [savedPayment] = await host.inspect.storage.list("transactions");
  expect(
    JSON.stringify(
      await host.admin.act("/quotes", "wordpress-document-details", {
        value: { id: savedQuote!.id },
      }),
    ),
  ).toContain("Academic");
  expect(
    JSON.stringify(
      await host.admin.act("/transactions", "wordpress-transaction-details", {
        value: { id: savedPayment!.id },
      }),
    ),
  ).toContain("Academic");
});

it("requires a company portal grant for quote attachments and prevents draft sharing", async () => {
  const client = await host.fixtures.user({ email, role: "subscriber", emailVerified: true });
  const admin = await host.fixtures.user({ email: "staff@example.test", role: "admin" });
  const files = async (input: unknown, user = admin) =>
    readCrmFileResult(await host.transport.invokeRoute("files", input, { method: "POST", user }));

  await host.actions.routes.request("leads", { body: { email, name: "Buyer" } });
  const [buyer] = await host.inspect.storage.list("contacts");
  const contactView = await host.admin.act("/contacts", "open", { value: { id: buyer!.id } });
  const grant = (response: typeof contactView, id: string) => {
    const button = response.blocks
      .flatMap((block) =>
        block.type === "actions"
          ? block.elements
          : block.type === "section" && block.accessory
            ? [block.accessory]
            : [],
      )
      .find((element) => element.type === "button" && element.action_id === id);
    if (button?.type !== "button") {
      throw new Error(`Missing ${id}.`);
    }
    return button.value;
  };
  await host.admin.act("/contacts", "portal-link", { value: grant(contactView, "portal-link") });

  const company = { kind: "company", id: "19", name: "Client company" };
  const quote = {
    ...doc,
    id: "20",
    kind: "quote",
    status: "issued",
    company: "19",
    contactEmail: undefined,
    entries: [],
  };
  const draft = { ...quote, id: "21", status: "draft" };
  const file = {
    kind: "billing-attachment",
    id: "80",
    parentKind: "quote",
    parentId: "20",
    asset: "0".repeat(64),
    filename: "proposal.txt",
    title: "",
    description: "",
    content: "YWJj",
  };
  expect(
    (await submit([company, quote, draft, file, { ...file, id: "81", parentId: "21" }])).toast
      ?.type,
  ).toBe("success");
  const quotes = await host.inspect.storage.list<BillingDocument>("billing_documents");
  const [companyRow] = await host.inspect.storage.list("companies");
  const published = quotes.find(({ data }) => data.status === "issued")!;
  const unpublished = quotes.find(({ data }) => data.status === "draft")!;
  const visibility = async (documentId: string) => {
    const owner = `document:${documentId}`;
    const list = { operation: "list", owner };
    const result = await files(list);
    if (result.view !== "list") {
      throw new Error("Missing staff attachment list.");
    }
    const file = result.items[0];
    if (!file?.revision) {
      throw new Error("Missing imported attachment revision.");
    }
    const { id, revision } = file;
    return {
      result,
      list,
      change: { operation: "visibility", id, owner, revision, shared: true },
      download: { operation: "download", id },
    };
  };
  const privateDraft = await visibility(unpublished.id);
  expect(privateDraft.result.canShare).toBe(false);
  expect(await files(privateDraft.change)).toEqual({ view: "invalid" });

  const attachment = await visibility(published.id);
  expect(
    await files({ ...attachment.change, owner: privateDraft.change.owner, shared: false }),
  ).toEqual({
    view: "missing",
  });
  expect(await files(attachment.change)).toEqual({ view: "updated" });
  expect(await files(attachment.download, client)).toEqual({ view: "missing" });
  expect(await files(attachment.list, client)).toEqual({ view: "missing" });

  const picker = await host.admin.act("/contacts", "portal-company-picker", {
    value: { id: buyer!.id },
  });
  const value = grant(picker, "portal-company-link");
  expect(value).toMatchObject({ companyId: companyRow!.id });
  const linked = await host.admin.act("/contacts", "portal-company-link", { value });
  expect(linked.toast?.type).toBe("success");
  expect(await files(attachment.download, client)).toMatchObject({
    view: "download",
    filename: "proposal.txt",
  });
  expect(await files(attachment.list, client)).toMatchObject({
    view: "list",
    items: [{ title: "proposal.txt" }],
  });
  const unlinked = await host.admin.act("/contacts", "portal-company-unlink", {
    value: grant(linked, "portal-company-unlink"),
  });
  expect(unlinked.toast?.type).toBe("success");
  expect(await files(attachment.list, client)).toEqual({ view: "missing" });
  expect(await files(attachment.download, client)).toEqual({ view: "missing" });
});
