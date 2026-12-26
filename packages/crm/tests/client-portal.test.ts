import { z } from "../../shared/src/validated-storage.js";
import { readCrmFileResult } from "../../astro/src/crm-file-types.js";
import { createHmac } from "node:crypto";

import type { BlockResponse } from "@emdash-cms/blocks/server";
import { createPluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import type { PluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import type { CrmFileInput } from "../../astro/src/crm-file-types.js";
import type { BillingDocument, BillingInvoice } from "../../shared/src/crm-billing.js";
import { sha256Hex } from "../../shared/src/crypto.js";

const unpaidFlutterwaveResponse = () =>
  Response.json({ status: "error", message: "No transaction found" }, { status: 400 });

const paystackTimeoutResponse = (seconds: number) =>
  Response.json({ status: true, data: { payment_session_timeout: seconds } });

const contactsPage = "/contacts";
const quotesPage = "/quotes";
const email = "client@example.test";
let host: PluginRuntimeTestHost;

beforeEach(async () => {
  host = await createPluginRuntimeTestHost();
  await host.actions.plugin.activate();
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
  for (const block of response.blocks) {
    if (block.type === "form" && block.submit.label === label) {
      return block.submit.action_id;
    }
  }
  throw new Error(`Missing ${label} form.`);
}

async function createContact(address = email) {
  const response = await host.actions.routes.request("leads", { body: { email: address } });
  const { data } = z
    .object({ data: z.object({ contactId: z.string() }) })
    .parse(await response.json());
  return data.contactId;
}

async function grant(id: string) {
  const details = await host.admin.act(contactsPage, "open", { value: { id } });
  const linked = await host.admin.act(contactsPage, "portal-link", {
    value: button(details, "portal-link"),
  });
  expect(linked.toast).toMatchObject({ type: "success" });
  return linked;
}

async function createDocument(
  kind: "quote" | "invoice",
  contactEmail: string,
  issue = true,
  currency = "NGN",
  companyId = "",
  contactId = "",
) {
  const page = kind === "quote" ? quotesPage : "/invoices";
  const draft = await host.admin.submit(page, `billing-create:${kind}:${contactId}:${companyId}`, {
    title: issue ? `Issued ${kind}` : `Private ${kind} draft`,
    issuer: "Example Systems",
    currency,
    contactEmail,
  });
  const response = await host.admin.submit(page, form(draft, "Add line item"), {
    description: "Service",
    quantity: "2",
    price: "100",
    tax: "7.5",
  });
  const selection = z
    .object({ id: z.string(), revision: z.string() })
    .parse(button(response, "billing-issue"));
  const issued = issue
    ? await host.admin.act(page, "billing-issue", { value: selection })
    : response;
  expect(issued.toast).toMatchObject({ type: "success" });
  return { id: selection.id, issued };
}

function portal(input: unknown, user?: Awaited<ReturnType<typeof host.fixtures.user>>) {
  return host.transport.invokeRoute("client-portal", input, {
    method: "POST",
    ...(user && { user }),
  });
}

it("returns only issued, addressed documents through the trusted session", async () => {
  const id = await createContact();
  const customer = await host.fixtures.user({ email, role: "subscriber" });
  const otherEmail = "other-client@example.test";
  const otherContact = await createContact(otherEmail);
  const otherCustomer = await host.fixtures.user({ email: otherEmail, role: "subscriber" });
  const quote = await createDocument("quote", email);
  const draft = await createDocument("quote", email, false);
  const invoice = await createDocument("invoice", email);
  const otherQuote = await createDocument("quote", otherEmail);
  const list = { operation: "list" };
  expect(await portal(list)).toEqual({ view: "unlinked" });
  expect(await portal(list, customer)).toEqual({ view: "unlinked" });

  await grant(id);
  await grant(otherContact);
  const linked = await portal(list, customer);
  expect(linked).toMatchObject({
    view: "list",
    items: expect.arrayContaining([
      {
        id: quote.id,
        kind: "quote",
        title: "Issued quote",
        reference: `QUO-${quote.id.toUpperCase()}`,
        status: "Issued",
        total: "NGN 215.00",
      },
    ]),
  });
  expect(z.object({ items: z.array(z.unknown()) }).parse(linked).items).toHaveLength(2);
  expect(await portal({ operation: "detail", id: otherQuote.id }, customer)).toEqual({
    view: "missing",
  });
  expect(await portal({ operation: "detail", id: quote.id }, otherCustomer)).toEqual({
    view: "missing",
  });
  expect(await portal({ operation: "detail", id: draft.id }, customer)).toEqual({
    view: "missing",
  });

  const http = await host.actions.routes.request("client-portal", {
    body: list,
    user: customer,
    headers: { "X-EmDash-Request": "1" },
  });
  expect(http.status).toBe(403);
  const paid = await host.admin.submit("/invoices", form(invoice.issued, "Record transaction"), {
    kind: "payment",
    reference: "internal-private-reference",
    amount: "100.00",
    occurredOn: "2026-01-01",
  });
  expect(paid.toast).toMatchObject({ type: "success" });
  const detail = await portal({ operation: "detail", id: invoice.id }, customer);
  expect(detail).toMatchObject({
    view: "detail",
    document: {
      total: "NGN 215.00",
      tax: "NGN 15.00",
      balance: "NGN 115.00",
      lines: [{ description: "Service", quantity: "2", price: "NGN 100.00", total: "NGN 215.00" }],
      transactions: [{ kind: "payment", date: "2026-01-01", amount: "NGN 100.00" }],
    },
  });
  expect(JSON.stringify(detail)).not.toMatch(/staffId|issuedBy|internal-private-reference/);
});

it("records a subscriber quote response once and exposes invoice conversion to staff", async () => {
  const id = await createContact();
  const customer = await host.fixtures.user({ email, role: "subscriber" });
  await grant(id);
  const quote = await createDocument("quote", email);
  const detail = z
    .object({ document: z.looseObject({ response: z.object({ revision: z.string() }) }) })
    .parse(await portal({ operation: "detail", id: quote.id }, customer));
  const input = {
    operation: "decide",
    id: quote.id,
    revision: detail.document.response.revision,
    decision: "accepted",
  };
  expect(await portal({ ...input, revision: "stale" }, customer)).toEqual({ view: "conflict" });
  const results = await Promise.all([portal(input, customer), portal(input, customer)]);
  expect(results).toEqual(expect.arrayContaining([{ view: "updated" }, { view: "conflict" }]));
  expect(
    await host.inspect.storage.get<BillingDocument>("billing_documents", quote.id),
  ).toMatchObject({ status: "accepted", decidedBy: customer.id });
  const accepted = await host.admin.act(quotesPage, "billing-open", { value: { id: quote.id } });
  const draft = await host.admin.act(quotesPage, "billing-convert", {
    value: button(accepted, "billing-convert"),
  });
  expect(draft.toast).toMatchObject({ type: "success" });
});

it("revokes access and keeps prior recipient documents private when the email changes", async () => {
  const id = await createContact();
  const customer = await host.fixtures.user({ email, role: "subscriber" });
  const linked = await grant(id);
  const quote = await createDocument("quote", email);
  const revoked = await host.admin.act(contactsPage, "portal-unlink", {
    value: button(linked, "portal-unlink"),
  });
  expect(revoked.toast, JSON.stringify(revoked.toast)).toMatchObject({ type: "success" });
  expect(await portal({ operation: "list" }, customer)).toEqual({ view: "unlinked" });
  const relinked = await grant(id);
  const replacementEmail = "new-recipient@example.test";
  const saved = await host.admin.submit(contactsPage, form(relinked, "Save contact"), {
    email: replacementEmail,
    name: "New recipient",
    stage: "lead",
    tags: "",
    note: "",
  });
  expect(saved.toast, JSON.stringify(saved.toast)).toMatchObject({ type: "success" });
  const replacement = await host.fixtures.user({ email: replacementEmail, role: "subscriber" });
  await grant(id);
  expect(await portal({ operation: "list" }, customer)).toEqual({ view: "unlinked" });
  expect(await portal({ operation: "list" }, replacement)).toMatchObject({
    view: "list",
    items: [],
  });
  expect(await portal({ operation: "detail", id: quote.id }, replacement)).toEqual({
    view: "missing",
  });
});

const stripeSessions = "https://api.stripe.com/v1/checkout/sessions";
const stripeSecret = "whsec_crm_test_fixture";
const checkoutUrl = "https://checkout.stripe.com/c/pay/cs_test_crmFixture";

async function enableStripe() {
  await host.fixtures.plugin.setting("stripeCheckoutKey", "rk_test_crmFixture");
  await host.fixtures.plugin.setting("stripeWebhookSecret", stripeSecret);
  await host.fixtures.plugin.setting("stripePortalUrl", "https://example.test/jetpack/client");
}

async function stripeEvent(
  object: object,
  type = "checkout.session.completed",
  timestamp = Math.floor(Date.now() / 1000),
) {
  const body = JSON.stringify({ type, created: timestamp, data: { object }, label: "Événement" });
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(stripeSecret),
    {
      name: "HMAC",
      hash: "SHA-256",
    },
    false,
    ["sign"],
  );
  const bytes = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${body}`));
  const signature = Array.from(new Uint8Array(bytes), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return { body, signature: `t=${timestamp},v1=${signature}` };
}

function sendStripeEvent(body: string, signature: string) {
  return host.actions.routes.request("stripe-invoice-webhook", {
    method: "POST",
    rawBody: body,
    headers: { "Content-Type": "application/json", "Stripe-Signature": signature },
  });
}

function stripeSession(id: string) {
  const request = host.http.requests().find(({ method }) => method === "POST")!;
  const fields = new URLSearchParams(new TextDecoder().decode(request.body));
  return {
    id: "cs_test_crmFixture",
    mode: "payment",
    status: "open",
    payment_status: "unpaid",
    amount_total: Number(fields.get("line_items[0][price_data][unit_amount]")),
    currency: fields.get("line_items[0][price_data][currency]"),
    created: Math.floor(Date.now() / 1000),
    expires_at: Number(fields.get("expires_at")),
    livemode: false,
    client_reference_id: id,
    metadata: {
      jetpack_crm_invoice: id,
      jetpack_crm_attempt: fields.get("metadata[jetpack_crm_attempt]"),
    },
    payment_intent: null,
    url: checkoutUrl,
  };
}

async function paymentFixture(currency = "NGN") {
  const contact = await createContact();
  const subscriber = await host.fixtures.user({ email, role: "subscriber" });
  await grant(contact);
  await enableStripe();
  const invoice = await createDocument("invoice", email, true, currency);
  const result = async () =>
    z
      .object({
        document: z.object({
          payment: z
            .object({
              revision: z.string(),
              pending: z.boolean(),
              providers: z.array(z.enum(["paystack", "flutterwave", "stripe"])).optional(),
            })
            .optional(),
          status: z.string(),
          balance: z.string(),
        }),
      })
      .parse(await portal({ operation: "detail", id: invoice.id }, subscriber));
  return { invoice, subscriber, result };
}

it("collects the saved invoice balance and records one verified payment after repeated delivery", async () => {
  const { invoice, subscriber, result } = await paymentFixture();
  await host.admin.submit("/invoices", form(invoice.issued, "Record transaction"), {
    kind: "payment",
    reference: "bank-transfer",
    amount: "100.00",
    occurredOn: "2026-01-01",
  });
  const { document } = await result();
  const pay = { operation: "pay", id: invoice.id, revision: document.payment!.revision };

  const otherEmail = "other-payer@example.test";
  const otherContact = await createContact(otherEmail);
  const other = await host.fixtures.user({ email: otherEmail, role: "subscriber" });
  await grant(otherContact);
  expect(await portal(pay, other)).toEqual({ view: "missing" });
  expect(
    (
      await host.actions.routes.request("client-portal", {
        body: pay,
        user: subscriber,
        headers: { "X-EmDash-Request": "1" },
      })
    ).status,
  ).toBe(403);
  expect(await portal({ ...pay, revision: "stale" }, subscriber)).toEqual({ view: "conflict" });
  expect(host.http.requests()).toHaveLength(0);

  await host.http.respond(stripeSessions, new Response(null, { status: 503 }));
  expect(await portal({ ...pay, amount: 1, currency: "USD" }, subscriber)).toEqual({
    view: "payment-pending",
  });
  const open = stripeSession(invoice.id);
  expect(open).toMatchObject({ amount_total: 11_500, currency: "ngn" });
  expect((await result()).document.payment?.pending).toBe(true);
  expect(await portal({ ...pay, revision: "old-balance" }, subscriber)).toEqual({
    view: "conflict",
  });
  const manual = await host.admin.submit("/invoices", form(invoice.issued, "Record transaction"), {
    kind: "credit",
    reference: "overlap",
    amount: "115.00",
    occurredOn: "2026-01-01",
  });
  expect(manual.toast).toMatchObject({ type: "error" });

  await host.http.respond(stripeSessions, Response.json(open));
  expect(await portal(pay, subscriber)).toEqual({ view: "checkout", url: checkoutUrl });
  const [first, retried] = host.http.requests();
  expect(first?.headers["idempotency-key"]).toMatch(/^jetpack-crm-[a-f0-9]{32}$/);
  expect(retried?.headers["idempotency-key"]).toBe(first?.headers["idempotency-key"]);
  expect(retried?.body).toEqual(first?.body);
  await host.http.respond(`${stripeSessions}/${open.id}`, Response.json(open));
  expect(await portal(pay, subscriber)).toEqual({ view: "checkout", url: checkoutUrl });

  const complete = {
    ...open,
    status: "complete",
    payment_status: "paid",
    payment_intent: "pi_fixturePaid",
  };
  const event = await stripeEvent(complete);
  expect((await sendStripeEvent(event.body + " ", event.signature)).status).toBe(400);
  const stale = await stripeEvent(
    complete,
    "checkout.session.completed",
    Math.floor(Date.now() / 1000) - 301,
  );
  expect((await sendStripeEvent(stale.body, stale.signature)).status).toBe(400);
  const wrong = await stripeEvent({ ...complete, amount_total: 1 });
  expect((await sendStripeEvent(wrong.body, wrong.signature)).status).toBe(503);
  expect((await result()).document.balance).toBe("NGN 115.00");

  const responses = await Promise.all([
    sendStripeEvent(event.body, event.signature),
    sendStripeEvent(event.body, event.signature),
  ]);
  expect(responses.map(({ status }) => status)).toEqual([204, 204]);
  expect((await result()).document).toMatchObject({ status: "Paid", balance: "NGN 0.00" });
  expect((await result()).document.payment).toBeUndefined();
  expect(await host.inspect.storage.get("billing_documents", invoice.id)).toMatchObject({
    entries: [
      { kind: "payment", amount: 10_000, reference: "bank-transfer" },
      { kind: "payment", amount: 11_500, reference: "pi_fixturePaid" },
    ],
  });
});

it("releases an expired and unpaid checkout without recording a transaction", async () => {
  const { invoice, subscriber, result } = await paymentFixture();
  const { document } = await result();
  const pay = { operation: "pay", id: invoice.id, revision: document.payment!.revision };
  await host.http.respond(stripeSessions, new Response(null, { status: 503 }));
  expect(await portal(pay, subscriber)).toEqual({ view: "payment-pending" });
  const open = stripeSession(invoice.id);
  const unpaid = await stripeEvent({ ...open, status: "complete" });
  expect((await sendStripeEvent(unpaid.body, unpaid.signature)).status).toBe(204);
  expect((await result()).document.payment?.pending).toBe(true);
  const expired = await stripeEvent({ ...open, status: "expired" }, "checkout.session.expired");
  expect((await sendStripeEvent(expired.body, expired.signature)).status).toBe(204);
  expect((await result()).document).toMatchObject({
    status: "Unpaid",
    balance: "NGN 215.00",
    payment: { pending: false },
  });
  expect(await host.inspect.storage.get("billing_documents", invoice.id)).toMatchObject({
    entries: [],
  });
});

it("lets staff recover a lost Stripe response after expiry if Stripe confirms no session", async () => {
  const { invoice, subscriber, result } = await paymentFixture();
  const pay = {
    operation: "pay",
    id: invoice.id,
    revision: (await result()).document.payment!.revision,
  };
  await host.http.respond(stripeSessions, new Response(null, { status: 503 }));
  expect(await portal(pay, subscriber)).toEqual({ view: "payment-pending" });
  const stored = await host.inspect.storage.get<BillingInvoice>("billing_documents", invoice.id);
  const expiresAt = Math.floor(Date.now() / 1000) - 360;
  await host.fixtures.plugin.storage("billing_documents", invoice.id, {
    ...stored,
    stripeCheckout: { ...stored!.stripeCheckout, expiresAt },
  });
  const query = new URLSearchParams({
    limit: "100",
    "created[gte]": String(expiresAt - 3600 - 300),
    "created[lte]": String(expiresAt),
  });
  const searchUrl = `${stripeSessions}?${query}`;
  const open = await host.admin.act("/invoices", "billing-open", { value: { id: invoice.id } });
  const selection = button(open, "billing-reconcile");
  await host.http.respond(searchUrl, new Response(null, { status: 503 }));
  const pending = await host.admin.act("/invoices", "billing-reconcile", { value: selection });
  expect(pending.toast?.type).toBe("error");
  expect((await result()).document.payment?.pending).toBe(true);

  await host.http.respond(searchUrl, Response.json({ has_more: false, data: [] }));
  const cleared = await host.admin.act("/invoices", "billing-reconcile", { value: selection });
  expect(cleared.toast?.type).toBe("success");
  expect((await result()).document.payment?.pending).toBe(false);
  expect(host.http.requests().map(({ method }) => method)).toEqual(["POST", "GET", "GET"]);
});

const paystackKey = "sk_test_crmFixture";
const paystackSecret = "whsec_crmPaystackFixture";
const flutterwaveSecret = "flutterwave-crm-test-hash";
const paystackApi = "https://api.paystack.co";
const flutterwaveApi = "https://api.flutterwave.com/v3";
const paystackCheckoutUrl = "https://checkout.paystack.com/crmfixture";
const flutterwaveCheckoutUrl = "https://checkout.flutterwave.com/v3/hosted/pay/flwlnk-fixture";

async function enableHostedPayments() {
  await host.fixtures.plugin.setting(
    "invoicePaymentPortalUrl",
    "https://example.test/jetpack/client",
  );
  await host.fixtures.plugin.setting("paystackCheckoutKey", paystackKey);
  await host.fixtures.plugin.setting("paystackWebhookSecret", paystackSecret);
  await host.fixtures.plugin.setting("flutterwaveCheckoutKey", "FLWSECK_TEST-crmFixture-X");
  await host.fixtures.plugin.setting("flutterwaveWebhookSecret", flutterwaveSecret);
}

function requestData(url: string) {
  const request = host.http
    .requests()
    .find((request) => request.url === url && request.method === "POST");
  if (!request) {
    throw new Error("Missing provider request");
  }
  return z
    .record(z.string(), z.unknown())
    .parse(JSON.parse(new TextDecoder().decode(request.body)));
}

async function expectedPaystackReference(id: string, revision: string, key = paystackKey) {
  const keyHash = await sha256Hex(key);
  const attemptId = (
    await sha256Hex(`invoice-checkout:paystack:${id}:${revision}:${keyHash}`)
  ).slice(0, 32);
  return `jcrm-${id}-${attemptId}`;
}

function requestPaystackEvent(body: string, headers: Record<string, string>) {
  return host.actions.routes.request("paystack-invoice-webhook", {
    method: "POST",
    rawBody: body,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function requestFlutterwaveEvent(body: object, secret = flutterwaveSecret) {
  return host.actions.routes.request("flutterwave-invoice-webhook", {
    method: "POST",
    rawBody: JSON.stringify(body),
    headers: { "Content-Type": "application/json", "verif-hash": secret },
  });
}

it("reserves one Paystack checkout and applies only the bound transaction in the correct mode", async () => {
  const { invoice, subscriber, result } = await paymentFixture();
  await enableHostedPayments();
  await host.admin.submit("/invoices", form(invoice.issued, "Record transaction"), {
    kind: "payment",
    reference: "wire",
    amount: "100.00",
    occurredOn: "2026-01-01",
  });
  const detail = await result();
  expect(detail.document.payment).toMatchObject({
    pending: false,
    providers: ["paystack", "flutterwave", "stripe"],
  });
  const pay = {
    operation: "pay",
    id: invoice.id,
    revision: detail.document.payment!.revision,
    provider: "paystack",
  };
  const reference = await expectedPaystackReference(invoice.id, pay.revision);
  const init = `${paystackApi}/transaction/initialize`;
  await host.http.respond(
    `${paystackApi}/integration/payment_session_timeout`,
    Response.json({
      status: true,
      data: { payment_session_timeout: 1800 },
    }),
  );
  await host.http.respond(
    init,
    Response.json({
      status: true,
      data: { authorization_url: paystackCheckoutUrl, reference },
    }),
  );
  expect(await portal(pay, subscriber)).toEqual({ view: "checkout", url: paystackCheckoutUrl });
  expect(await portal({ ...pay, provider: "flutterwave" }, subscriber)).toEqual({
    view: "conflict",
  });
  expect(requestData(init)).toMatchObject({ reference, amount: "11500", currency: "NGN", email });
  expect(requestData(init).callback_url).toBe(
    `https://example.test/jetpack/client?document=${invoice.id}&checkout=returned`,
  );
  expect((await result()).document.payment).toMatchObject({
    pending: true,
    providers: ["paystack"],
  });
  expect(await portal({ ...pay, provider: "stripe" }, subscriber)).toEqual({ view: "conflict" });

  const verify = `${paystackApi}/transaction/verify/${reference}`;
  const transaction = {
    reference,
    domain: "test",
    currency: "NGN",
    amount: 11_500,
    paid_at: "2026-01-15T11:00:00Z",
  };
  await host.http.respond(
    verify,
    Response.json({ status: true, data: { ...transaction, status: "abandoned" } }),
  );
  expect(await portal(pay, subscriber)).toEqual({ view: "checkout", url: paystackCheckoutUrl });

  const body = JSON.stringify({
    event: "charge.success",
    data: { reference, amount: 11_500 },
    note: "Échéance",
  });
  const now = Math.floor(Date.now() / 1000);
  const sign = (timestamp: number) =>
    `t=${timestamp},v1=whk_crm:${createHmac("sha512", paystackSecret).update(`${timestamp}.${body}`).digest("hex")}`;
  const legacy = createHmac("sha512", paystackKey).update(body).digest("hex");
  expect((await requestPaystackEvent(body + " ", { "x-paystack-signature": legacy })).status).toBe(
    401,
  );
  expect(
    (
      await requestPaystackEvent(body, {
        "paystack-signature": sign(now - 301),
        "x-paystack-signature": legacy,
      })
    ).status,
  ).toBe(401);
  await host.http.respond(
    verify,
    Response.json({ status: true, data: { ...transaction, status: "success", domain: "live" } }),
  );
  expect((await requestPaystackEvent(body, { "x-paystack-signature": legacy })).status).toBe(503);
  expect((await result()).document.balance).toBe("NGN 115.00");
  await host.http.respond(
    verify,
    Response.json({ status: true, data: { ...transaction, status: "success" } }),
  );
  const header = { "paystack-signature": sign(now) };
  expect((await requestPaystackEvent(body, header)).status).toBe(200);
  expect((await requestPaystackEvent(body, header)).status).toBe(200);
  expect((await result()).document).toMatchObject({ status: "Paid", balance: "NGN 0.00" });
  expect(await host.inspect.storage.get("billing_documents", invoice.id)).toMatchObject({
    entries: [
      { amount: 10_000, reference: "wire" },
      { kind: "payment", amount: 11_500, reference, occurredOn: "2026-01-15" },
    ],
  });
  expect(host.http.requests().filter(({ method }) => method === "POST")).toHaveLength(1);
});

it("verifies Flutterwave in major units and leaves the invoice unchanged after failed or mismatched charges", async () => {
  const { invoice, subscriber, result } = await paymentFixture();
  await enableHostedPayments();
  const pay = {
    operation: "pay",
    id: invoice.id,
    revision: (await result()).document.payment!.revision,
    provider: "flutterwave",
  };
  const init = `${flutterwaveApi}/payments`;
  await host.http.respond(
    init,
    Response.json({ status: "success", data: { link: flutterwaveCheckoutUrl } }),
  );
  expect(await portal(pay, subscriber)).toEqual({ view: "checkout", url: flutterwaveCheckoutUrl });
  const request = requestData(init);
  const reference = request.tx_ref;
  expect(request).toMatchObject({
    amount: "215.00",
    currency: "NGN",
    customer: { email },
    configurations: { session_duration: 60 },
  });

  const callback = {
    event: "charge.completed",
    data: { id: 567, tx_ref: reference, status: "successful" },
  };
  expect((await requestFlutterwaveEvent(callback, "invalid")).status).toBe(401);
  expect(
    (await requestFlutterwaveEvent({ ...callback, data: { ...callback.data, status: "failed" } }))
      .status,
  ).toBe(200);
  expect(host.http.requests()).toHaveLength(1);
  const verify = `${flutterwaveApi}/transactions/567/verify`;
  const confirmed = {
    id: 567,
    tx_ref: reference,
    status: "successful",
    amount: 215,
    currency: "NGN",
  };
  await host.http.respond(
    verify,
    Response.json({ status: "success", data: { ...confirmed, amount: "214.99" } }),
  );
  expect((await requestFlutterwaveEvent(callback)).status).toBe(503);
  expect((await result()).document.balance).toBe("NGN 215.00");
  await host.http.respond(verify, Response.json({ status: "success", data: confirmed }));
  expect((await requestFlutterwaveEvent(callback)).status).toBe(200);
  expect((await requestFlutterwaveEvent(callback)).status).toBe(200);
  expect((await result()).document).toMatchObject({ status: "Paid", balance: "NGN 0.00" });
});

it("disables an expired Flutterwave link and verifies again before reopening the invoice", async () => {
  const { invoice, subscriber, result } = await paymentFixture();
  await enableHostedPayments();
  const pay = {
    operation: "pay",
    id: invoice.id,
    revision: (await result()).document.payment!.revision,
    provider: "flutterwave",
  };
  const init = `${flutterwaveApi}/payments`;
  await host.http.respond(
    init,
    Response.json({ status: "success", data: { link: flutterwaveCheckoutUrl } }),
  );
  expect(await portal(pay, subscriber)).toEqual({ view: "checkout", url: flutterwaveCheckoutUrl });
  const stored = await host.inspect.storage.get<BillingInvoice>("billing_documents", invoice.id);
  await host.fixtures.plugin.storage("billing_documents", invoice.id, {
    ...stored,
    hostedCheckout: { ...stored!.hostedCheckout, expiresAt: Date.now() - 6 * 60_000 },
  });
  const reference = String(requestData(init).tx_ref);
  const verify = `${flutterwaveApi}/transactions/verify_by_reference?tx_ref=${reference}`;
  const disable = `${flutterwaveApi}/payments/link/disable`;
  await host.http.respond(verify, unpaidFlutterwaveResponse());
  await host.http.respond(disable, Response.json({ status: "success" }));
  await host.http.respond(
    verify,
    Response.json({
      status: "success",
      data: { tx_ref: reference, amount: 215, currency: "NGN", status: "pending" },
    }),
  );
  const check = { ...pay, checkOnly: true };
  expect(await portal(check, subscriber)).toEqual({ view: "payment-pending" });
  expect((await result()).document.payment?.pending).toBe(true);
  expect(requestData(disable)).toEqual({ link: flutterwaveCheckoutUrl });

  await host.http.respond(verify, unpaidFlutterwaveResponse());
  await host.http.respond(
    disable,
    Response.json(
      {
        status: "error",
        message: "This payment link is currently inactive",
      },
      { status: 400 },
    ),
  );
  await host.http.respond(verify, unpaidFlutterwaveResponse());
  expect(await portal(check, subscriber)).toEqual({ view: "updated" });
  expect((await result()).document.payment).toMatchObject({
    pending: false,
    providers: ["paystack", "flutterwave", "stripe"],
  });
  expect(await host.inspect.storage.get("billing_documents", invoice.id)).toMatchObject({
    entries: [],
  });
});

it("keeps an unpublished attempt reserved until it can verify the provider's outcome", async () => {
  const { invoice, subscriber, result } = await paymentFixture();
  await enableHostedPayments();
  const pay = {
    operation: "pay",
    id: invoice.id,
    revision: (await result()).document.payment!.revision,
    provider: "flutterwave",
  };
  const init = `${flutterwaveApi}/payments`;
  await host.http.respond(
    init,
    Response.json({ status: "success", data: { link: "https://other.example.test/payment" } }),
  );
  expect(await portal(pay, subscriber)).toEqual({ view: "payment-pending" });
  expect(await portal(pay, subscriber)).toEqual({ view: "payment-pending" });
  expect(host.http.requests()).toHaveLength(1);
  const stored = await host.inspect.storage.get<BillingInvoice>("billing_documents", invoice.id);
  expect(stored!.hostedCheckout?.url).toBeUndefined();
  await host.fixtures.plugin.storage("billing_documents", invoice.id, {
    ...stored,
    hostedCheckout: { ...stored!.hostedCheckout, startedAt: Date.now() - 3 * 60_000 },
  });
  const reference = String(requestData(init).tx_ref);
  const verify = `${flutterwaveApi}/transactions/verify_by_reference?tx_ref=${reference}`;
  await host.http.respond(
    verify,
    Response.json({ status: "error", message: "No transaction found" }, { status: 400 }),
  );
  expect(await portal({ ...pay, checkOnly: true }, subscriber)).toEqual({ view: "updated" });
  expect((await result()).document.payment?.pending).toBe(false);
});

it("uses whole XOF on the invoice and keeps Paystack locked until the timeout and unpaid status agree", async () => {
  const { invoice, subscriber, result } = await paymentFixture("XOF");
  await enableHostedPayments();
  const restrictedKey = "rk_test_invoiceFixture";
  await host.fixtures.plugin.setting("paystackCheckoutKey", restrictedKey);
  await host.fixtures.plugin.setting("paystackWebhookSecret", "");
  expect((await result()).document.payment).toMatchObject({ providers: ["flutterwave"] });
  await host.fixtures.plugin.setting("paystackWebhookSecret", paystackSecret);
  const pay = {
    operation: "pay",
    id: invoice.id,
    revision: (await result()).document.payment!.revision,
    provider: "paystack",
  };
  const reference = await expectedPaystackReference(invoice.id, pay.revision, restrictedKey);
  const timeout = `${paystackApi}/integration/payment_session_timeout`;
  const init = `${paystackApi}/transaction/initialize`;
  const verify = `${paystackApi}/transaction/verify/${reference}`;
  await host.http.respond(timeout, paystackTimeoutResponse(1800));
  await host.http.respond(
    init,
    Response.json({ status: true, data: { authorization_url: paystackCheckoutUrl, reference } }),
  );
  expect(await portal(pay, subscriber)).toEqual({ view: "checkout", url: paystackCheckoutUrl });
  expect(requestData(init)).toMatchObject({ amount: "21500", currency: "XOF" });
  expect((await result()).document.balance).toBe("XOF 215");

  const stored = await host.inspect.storage.get<BillingInvoice>("billing_documents", invoice.id);
  await host.fixtures.plugin.storage("billing_documents", invoice.id, {
    ...stored,
    hostedCheckout: { ...stored!.hostedCheckout, expiresAt: Date.now() - 6 * 60_000 },
  });
  const state = (status: string) =>
    Response.json({
      status: true,
      data: { status, reference, amount: 21_500, currency: "XOF", domain: "test" },
    });
  const check = { ...pay, checkOnly: true };
  await host.http.respond(verify, state("abandoned"));
  await host.http.respond(timeout, paystackTimeoutResponse(3600));
  expect(await portal(check, subscriber)).toEqual({ view: "payment-pending" });
  await host.http.respond(verify, state("abandoned"));
  await host.http.respond(timeout, paystackTimeoutResponse(1800));
  await host.http.respond(verify, state("processing"));
  expect(await portal(check, subscriber)).toEqual({ view: "payment-pending" });
  await host.http.respond(verify, state("abandoned"));
  await host.http.respond(timeout, paystackTimeoutResponse(1800));
  await host.http.respond(verify, state("abandoned"));
  expect(await portal(check, subscriber)).toEqual({ view: "updated" });
  expect((await result()).document.payment).toMatchObject({
    pending: false,
    providers: ["paystack", "flutterwave"],
  });
});

async function createCompany(name: string, billingEmail = "") {
  const saved = await host.admin.submit("/companies", "company-create", {
    name,
    email: billingEmail,
  });
  expect(saved.toast?.type).toBe("success");
  const rows = await host.inspect.storage.list<{ name: string }>("companies");
  return rows.find(({ data }) => data.name === name)!.id;
}

async function companyAccessPicker(id: string) {
  const contact = await host.admin.act(contactsPage, "open", { value: { id } });
  return host.admin.act(contactsPage, "portal-company-picker", {
    value: button(contact, "portal-company-picker"),
  });
}

function companyAccessValue(page: BlockResponse, actionId: string, companyId: string) {
  for (const block of page.blocks) {
    const item = block.type === "section" ? block.accessory : undefined;
    if (item?.type !== "button" || item.action_id !== actionId) {
      continue;
    }
    const value = item.value;
    if (
      value &&
      typeof value === "object" &&
      "companyId" in value &&
      value.companyId === companyId
    ) {
      return value;
    }
  }
  throw new Error(`Missing ${actionId} action for the company.`);
}

async function grantCompany(contactId: string, companyId: string) {
  const picker = await companyAccessPicker(contactId);
  const result = await host.admin.act(contactsPage, "portal-company-link", {
    value: companyAccessValue(picker, "portal-company-link", companyId),
  });
  expect(result.toast).toMatchObject({ type: "success" });
}

it("lets the same subscriber act for several companies with individual grants and revocation", async () => {
  const alpha = await createCompany("Alpha", "accounts-alpha@example.test");
  const beta = await createCompany("Beta");
  const gamma = await createCompany("Gamma");
  const representative = await createContact();
  const account = await host.fixtures.user({ email, role: "subscriber" });
  await grant(representative);
  const otherEmail = "member@example.test";
  const otherContact = await createContact(otherEmail);
  const otherAccount = await host.fixtures.user({ email: otherEmail, role: "subscriber" });
  await grant(otherContact);

  const companyQuote = await createDocument("quote", "", true, "NGN", alpha);
  const betaInvoice = await createDocument("invoice", "", true, "NGN", beta);
  const betaDraft = await createDocument("quote", "", false, "NGN", beta);
  const privateCompanyQuote = await createDocument("quote", "", true, "NGN", gamma);
  const personal = await createDocument("quote", email);
  const other = await createDocument("quote", otherEmail);
  const personalOfMember = await host.inspect.storage.get<BillingDocument>(
    "billing_documents",
    other.id,
  );
  await host.fixtures.plugin.storage("billing_documents", other.id, {
    ...personalOfMember,
    companyId: alpha,
  });

  const companyDetail = { operation: "detail", id: companyQuote.id };
  expect(await portal(companyDetail, account)).toEqual({ view: "missing" });
  expect(await portal({ operation: "companies" }, account)).toEqual({ view: "missing" });
  const picker = await companyAccessPicker(representative);
  const alphaGrant = companyAccessValue(picker, "portal-company-link", alpha);
  const unauthorized = await host.actions.routes.request("admin", {
    user: account,
    headers: { "X-EmDash-Request": "1" },
    body: { type: "block_action", action_id: "portal-company-link", value: alphaGrant },
  });
  expect(unauthorized.status).toBe(403);
  expect(await portal(companyDetail, account)).toEqual({ view: "missing" });
  await grantCompany(representative, alpha);
  await grantCompany(representative, beta);
  const grouping = await host.admin.act(contactsPage, "company-picker", {
    value: { id: representative },
  });
  const assigned = await host.admin.act(contactsPage, "company-assign", {
    value: companyAccessValue(grouping, "company-assign", gamma),
  });
  expect(assigned.toast?.type).toBe("success");

  const companies = await portal({ operation: "companies" }, account);
  expect(companies).toEqual({
    view: "companies",
    items: [
      { id: alpha, name: "Alpha" },
      { id: beta, name: "Beta" },
    ],
  });
  const list = await portal({ operation: "list", companyId: alpha }, account);
  expect(list).toMatchObject({
    view: "list",
    companyName: "Alpha",
    items: [{ id: companyQuote.id }],
  });
  expect(await portal({ operation: "list", companyId: beta }, account)).toMatchObject({
    view: "list",
    companyName: "Beta",
    items: [{ id: betaInvoice.id }],
  });
  expect(await portal({ operation: "list" }, account)).toMatchObject({
    view: "list",
    hasCompanies: true,
    items: [{ id: personal.id }],
  });
  for (const id of [other.id, betaDraft.id, privateCompanyQuote.id]) {
    expect(await portal({ operation: "detail", id }, account)).toEqual({ view: "missing" });
  }
  expect(await portal({ operation: "list", companyId: gamma }, account)).toEqual({
    view: "missing",
  });
  expect(await portal(companyDetail, otherAccount)).toEqual({ view: "missing" });

  const detail = z
    .object({ document: z.looseObject({ response: z.object({ revision: z.string() }) }) })
    .parse(await portal(companyDetail, account));
  expect(detail.document).toMatchObject({ companyId: alpha, recipient: "Alpha" });
  const decision = {
    operation: "decide",
    id: companyQuote.id,
    revision: detail.document.response.revision,
    decision: "accepted",
  };
  expect(await portal(decision, otherAccount)).toEqual({ view: "missing" });
  await grantCompany(otherContact, alpha);
  expect(await portal(decision, account)).toEqual({ view: "updated" });
  expect(await host.inspect.storage.get("billing_documents", companyQuote.id)).toMatchObject({
    decidedBy: account.id,
  });

  const current = await companyAccessPicker(representative);
  const revoked = await host.admin.act(contactsPage, "portal-company-unlink", {
    value: companyAccessValue(current, "portal-company-unlink", alpha),
  });
  expect(revoked.toast?.type).toBe("success");
  expect(await portal(companyDetail, account)).toEqual({ view: "missing" });
  expect(await portal(companyDetail, otherAccount)).toMatchObject({ view: "detail" });
  expect(await portal({ operation: "detail", id: betaInvoice.id }, account)).toMatchObject({
    view: "detail",
  });
  expect(await portal({ operation: "detail", id: personal.id }, account)).toMatchObject({
    view: "detail",
  });

  const contact = await host.admin.act(contactsPage, "open", { value: { id: representative } });
  const replacementEmail = "updated@example.test";
  const replacement = await host.fixtures.user({ email: replacementEmail, role: "subscriber" });
  const edited = await host.admin.submit(contactsPage, form(contact, "Save contact"), {
    email: replacementEmail,
    name: "Representative",
    tags: "",
    stage: "lead",
    note: "",
  });
  expect(edited.toast?.type).toBe("success");
  expect(await portal({ operation: "list" }, account)).toEqual({ view: "unlinked" });
  await grant(representative);
  expect(await portal({ operation: "detail", id: betaInvoice.id }, replacement)).toEqual({
    view: "missing",
  });
});

it("uses each company's billing email when supplied and falls back to the same signed-in representative", async () => {
  const alpha = await createCompany("Alpha", "accounts-alpha@example.test");
  const beta = await createCompany("Beta");
  const contactId = await createContact();
  const account = await host.fixtures.user({ email, role: "subscriber" });
  await grant(contactId);
  await grantCompany(contactId, alpha);
  await grantCompany(contactId, beta);
  await enableHostedPayments();

  const init = `${flutterwaveApi}/payments`;
  for (const [companyId, payer] of [
    [alpha, "accounts-alpha@example.test"],
    [beta, email],
  ] as const) {
    const invoice = await createDocument("invoice", "", true, "NGN", companyId);
    const detail = z
      .object({ document: z.looseObject({ payment: z.object({ revision: z.string() }) }) })
      .parse(await portal({ operation: "detail", id: invoice.id }, account));
    await host.http.respond(
      init,
      Response.json({ status: "success", data: { link: flutterwaveCheckoutUrl } }),
    );
    expect(
      await portal(
        {
          operation: "pay",
          id: invoice.id,
          provider: "flutterwave",
          revision: detail.document.payment.revision,
        },
        account,
      ),
    ).toEqual({ view: "checkout", url: flutterwaveCheckoutUrl });
    const request = host.http.requests().at(-1)!;
    expect(JSON.parse(new TextDecoder().decode(request.body))).toMatchObject({
      customer: { email: payer },
    });
  }
});

async function files(input: CrmFileInput, user: Awaited<ReturnType<typeof host.fixtures.user>>) {
  return readCrmFileResult(
    await host.transport.invokeRoute("files", input, {
      method: "POST",
      user,
    }),
  );
}

it("emails only eligible clients about staff changes to billing attachments", async () => {
  const company = await createCompany("Attachment alerts", "billing-office@example.test");
  const owner = await createContact();
  const client = await host.fixtures.user({ email, role: "subscriber" });
  const colleagueEmail = "attachment-alert-colleague@example.test";
  await host.fixtures.user({ email: colleagueEmail, role: "subscriber" });
  const colleague = await createContact(colleagueEmail);
  const admin = await host.fixtures.user({
    email: "attachment-alert-staff@example.test",
    role: "admin",
  });
  await grant(owner);
  await grant(colleague);
  await grantCompany(owner, company);
  await grantCompany(colleague, company);
  const portalUrl = "https://example.test/jetpack/client";
  await host.actions.plugin.updateSettings({
    invoicePaymentPortalUrl: portalUrl,
    notifyClientsAboutAttachments: true,
    clientPortalUploads: true,
  });
  const quote = await createDocument("quote", email, true, "USD", company, owner);
  const invoice = await createDocument("invoice", "", true, "USD", company);
  const attachment = {
    filename: "private-filename.txt",
    title: "Private label",
    description: "",
    content: "Y29udGVudA==",
  };
  const currentFile = async (subject: `document:${string}`) => {
    const listing = await files({ operation: "list", owner: subject }, admin);
    const file = listing.view === "list" ? listing.items[0] : undefined;
    if (!file?.revision) {
      throw new Error("Missing editable attachment.");
    }
    return { owner: subject, id: file.id, revision: file.revision };
  };
  const quoteOwner = `document:${quote.id}` as const;
  expect(await files({ operation: "upload", owner: quoteOwner, ...attachment }, admin)).toEqual({
    view: "updated",
  });
  const publish = {
    operation: "visibility",
    shared: true,
    ...(await currentFile(quoteOwner)),
  } as const;
  expect(await files(publish, admin)).toEqual({ view: "updated" });
  expect(await files(publish, admin)).toEqual({ view: "conflict" });
  expect(await files({ ...publish, ...(await currentFile(quoteOwner)) }, admin)).toEqual({
    view: "updated",
  });
  expect(await files({ operation: "remove", ...(await currentFile(quoteOwner)) }, admin)).toEqual({
    view: "updated",
  });

  const invoiceOwner = `document:${invoice.id}` as const;
  expect(await files({ operation: "upload", owner: invoiceOwner, ...attachment }, client)).toEqual({
    view: "updated",
  });
  expect(
    await files(
      { operation: "replace", ...(await currentFile(invoiceOwner)), replacement: attachment },
      admin,
    ),
  ).toEqual({ view: "updated" });
  expect(
    await files(
      { operation: "visibility", shared: true, ...(await currentFile(invoiceOwner)) },
      admin,
    ),
  ).toEqual({ view: "updated" });
  const picker = await companyAccessPicker(colleague);
  await host.admin.act(contactsPage, "portal-company-unlink", {
    value: companyAccessValue(picker, "portal-company-unlink", company),
  });
  expect(
    await files(
      { operation: "replace", ...(await currentFile(invoiceOwner)), replacement: attachment },
      admin,
    ),
  ).toEqual({ view: "updated" });
  expect(await files({ operation: "remove", ...(await currentFile(invoiceOwner)) }, admin)).toEqual(
    { view: "updated" },
  );

  const alerts = await host.inspect.email();
  const received = alerts
    .map(({ to, subject, text }) => `${to}|${subject}|${String(text).split("\n").at(-1)}`)
    .sort();
  expect(received).toEqual(
    [
      `${email}|CRM attachment shared|${portalUrl}?document=${quote.id}`,
      `${email}|CRM attachment removed|${portalUrl}?document=${quote.id}`,
      `${email}|CRM attachment replaced|${portalUrl}?document=${invoice.id}`,
      `${email}|CRM attachment shared|${portalUrl}?document=${invoice.id}`,
      `${colleagueEmail}|CRM attachment shared|${portalUrl}?document=${invoice.id}`,
      `${email}|CRM attachment replaced|${portalUrl}?document=${invoice.id}`,
    ].sort(),
  );
  for (const alert of alerts) {
    expect(alert.attachments ?? []).toEqual([]);
    expect(alert.text).not.toContain(attachment.filename);
    expect(alert.text).not.toContain(attachment.content);
  }
});

it("renders client attachment templates with one secure link and falls back for oversized alerts", async () => {
  const contact = await createContact();
  await host.fixtures.user({ email, role: "subscriber" });
  await grant(contact);
  const admin = await host.fixtures.user({ email: "template-staff@example.test", role: "admin" });
  const quote = await createDocument("quote", email);
  const invoice = await createDocument("invoice", email);
  const portalUrl = "https://example.test/jetpack/client";
  const quoteUrl = `${portalUrl}?document=${quote.id}`;
  const invoiceUrl = `${portalUrl}?document=${invoice.id}`;
  await host.actions.plugin.updateSettings({
    invoicePaymentPortalUrl: portalUrl,
    notifyClientsAboutAttachments: true,
    clientAttachmentEmailSubject:
      "{{attachment_action}} on the {{document_type}}\r\n{{business_name}}",
    clientAttachmentEmailBody:
      "Use {{portal_url}} to review.\r\n\r\n{{portal_url}}\r\n\r\nRef {{document_reference}}.\r\n{{portal_url}}",
  });

  const attachment = {
    filename: "private-filename.txt",
    title: "Client terms",
    description: "",
    content: "Y29udGVudA==",
  };
  async function selection(documentId: string) {
    const owner = `document:${documentId}` as const;
    const list = await files({ operation: "list", owner }, admin);
    const file = list.view === "list" ? list.items[0] : undefined;
    if (!file?.revision) {
      throw new Error("Missing editable attachment.");
    }
    return { owner, id: file.id, revision: file.revision };
  }
  for (const { id } of [quote, invoice]) {
    const upload = await files(
      { operation: "upload", owner: `document:${id}`, ...attachment },
      admin,
    );
    expect(upload).toEqual({ view: "updated" });
    const share = await files(
      { operation: "visibility", shared: true, ...(await selection(id)) },
      admin,
    );
    expect(share).toEqual({ view: "updated" });
  }

  await host.actions.plugin.updateSettings({
    clientAttachmentEmailBody: "Please review the {{document_type}}.",
  });
  expect(
    await files(
      { operation: "replace", ...(await selection(quote.id)), replacement: attachment },
      admin,
    ),
  ).toEqual({ view: "updated" });

  await host.actions.plugin.updateSettings({ clientAttachmentEmailSubject: "x".repeat(1100) });
  expect(await files({ operation: "remove", ...(await selection(invoice.id)) }, admin)).toEqual({
    view: "updated",
  });

  const alerts = await host.inspect.email();
  expect(alerts).toMatchObject([
    {
      to: email,
      subject: "shared on the quote Example Systems",
      text: `Use the client portal to review.\n\n${quoteUrl}\n\nRef QUO-${quote.id.toUpperCase()}.`,
    },
    {
      to: email,
      subject: "shared on the invoice Example Systems",
      text: `Use the client portal to review.\n\n${invoiceUrl}\n\nRef INV-${invoice.id.toUpperCase()}.`,
    },
    {
      to: email,
      subject: "replaced on the quote Example Systems",
      text: `Please review the quote.\n\n${quoteUrl}`,
    },
    {
      to: email,
      subject: "CRM attachment removed",
      text: `An attachment on your invoice was removed. Sign in to review the document.\n\n${invoiceUrl}`,
    },
  ]);
  for (const alert of alerts) {
    expect(alert.attachments ?? []).toEqual([]);
  }
});

it("keeps uploaded quote attachments private on drafts and checks the current recipient when shared", async () => {
  const contact = await createContact();
  const client = await host.fixtures.user({ email, role: "subscriber" });
  const admin = await host.fixtures.user({ email: "billing-staff@example.test", role: "admin" });
  const linked = await grant(contact);
  const quote = await createDocument("quote", email, false);
  const owner = `document:${quote.id}` as const;
  const upload = {
    operation: "upload",
    owner,
    filename: "terms.txt",
    title: "Supporting terms",
    description: "",
    content: "VGVybXM=",
  } as const;
  expect(await files(upload, admin)).toEqual({ view: "updated" });
  const list = { operation: "list", owner } as const;
  const draftFiles = await files(list, admin);
  expect(draftFiles).toMatchObject({ view: "list", canShare: false });
  const attachment = draftFiles.view === "list" ? draftFiles.items[0] : undefined;
  if (!attachment?.revision) {
    throw new Error("Expected the uploaded attachment.");
  }
  const { id, revision } = attachment;
  const share = { operation: "visibility", owner, id, revision, shared: true } as const;
  const download = { operation: "download", id } as const;
  expect(await files(share, admin)).toEqual({ view: "invalid" });
  expect(await files(download, client)).toEqual({ view: "missing" });

  const issued = await host.admin.act(quotesPage, "billing-issue", {
    value: button(quote.issued, "billing-issue"),
  });
  expect(issued.toast?.type).toBe("success");
  const detail = { operation: "detail", id: quote.id };
  const privateDetail = await portal(detail, client);
  expect(privateDetail).toMatchObject({ view: "detail" });
  expect(privateDetail).not.toHaveProperty("document.hasAttachments");
  expect(await files(upload, client)).toEqual({ view: "upload-disabled" });
  expect(await files(share, client)).toEqual({ view: "unlinked" });
  expect(await files(download, client)).toEqual({ view: "missing" });

  expect(await files(share, admin)).toEqual({ view: "updated" });
  expect(await portal(detail, client)).toMatchObject({
    view: "detail",
    document: { hasAttachments: true },
  });
  expect(await files(download, client)).toEqual({
    view: "download",
    filename: upload.filename,
    content: upload.content,
  });
  const shared = await files(list, admin);
  const sharedRevision = shared.view === "list" ? shared.items[0]?.revision : undefined;
  if (!sharedRevision) {
    throw new Error("Missing shared attachment revision.");
  }
  const replacement = { ...upload, filename: "revised-terms.txt", content: "TmV3" };
  const replace = {
    operation: "replace",
    owner,
    id,
    revision: sharedRevision,
    replacement,
  } as const;
  expect(await files(replace, client)).toEqual({ view: "missing" });
  expect(
    await files({ ...replace, replacement: { ...replacement, filename: ".." } }, admin),
  ).toEqual({ view: "invalid" });
  expect(await files(download, client)).toMatchObject({ view: "download" });
  const edits = await Promise.all([files(replace, admin), files(replace, admin)]);
  expect(edits.map(({ view }) => view).sort()).toEqual(["conflict", "updated"]);
  expect(await files(download, admin)).toEqual({ view: "missing" });
  expect(await files(download, client)).toEqual({ view: "missing" });

  const replaced = await files(list, admin);
  const newFile = replaced.view === "list" ? replaced.items[0] : undefined;
  if (!newFile?.contentKey || !newFile.revision) {
    throw new Error("Missing replacement download key.");
  }
  expect(newFile.visibility).toBe("private");
  expect(await host.inspect.storage.list("file_contents")).toHaveLength(1);
  const newDownload = { ...download, contentKey: newFile.contentKey };
  expect(await files(newDownload, client)).toEqual({ view: "missing" });
  expect(await files({ ...share, revision: newFile.revision }, admin)).toEqual({ view: "updated" });
  expect(await files(newDownload, client)).toEqual({
    view: "download",
    filename: replacement.filename,
    content: replacement.content,
  });
  expect(await files(download, client)).toEqual({ view: "missing" });
  await host.admin.act(contactsPage, "portal-unlink", { value: button(linked, "portal-unlink") });
  expect(await files(newDownload, client)).toEqual({ view: "unlinked" });
  expect(await files(newDownload, admin)).toMatchObject({ view: "download" });
});

it("accepts uploads on granted company invoices and keeps them private to their uploader", async () => {
  const company = await createCompany("Invoice upload customer");
  const contact = await createContact();
  const client = await host.fixtures.user({ email, role: "subscriber" });
  const otherEmail = "invoice-upload-colleague@example.test";
  const otherContact = await createContact(otherEmail);
  const colleague = await host.fixtures.user({ email: otherEmail, role: "subscriber" });
  const admin = await host.fixtures.user({
    email: "invoice-upload-staff@example.test",
    role: "admin",
  });
  await grant(contact);
  await grant(otherContact);
  await grantCompany(contact, company);

  const invoice = await createDocument("invoice", "", true, "USD", company);
  const draft = await createDocument("invoice", "", false, "USD", company);
  const owner = `document:${invoice.id}` as const;
  const list = { operation: "list", owner } as const;
  const submissions = { ...list, uploads: true };
  const detail = { operation: "detail", id: invoice.id };
  const upload = {
    operation: "upload",
    owner,
    filename: "purchase-order.txt",
    title: "Purchase order",
    description: "",
    content: "UE8tMTA=",
  } as const;
  expect(await files(upload, client)).toEqual({ view: "upload-disabled" });
  await host.actions.plugin.updateSettings({ clientPortalUploads: true });
  expect(await portal(detail, client)).toMatchObject({ document: { hasAttachments: true } });
  expect(await files(submissions, client)).toMatchObject({
    view: "list",
    canUpload: true,
    items: [],
  });
  expect(await files(upload, colleague)).toEqual({ view: "missing" });
  expect(await files({ ...upload, owner: `document:${draft.id}` }, client)).toEqual({
    view: "missing",
  });
  await grantCompany(otherContact, company);

  expect(await files(upload, client)).toEqual({ view: "updated" });
  const staffFiles = await files(list, admin);
  const file = staffFiles.view === "list" ? staffFiles.items[0] : undefined;
  if (!file?.revision) {
    throw new Error("Missing client submission.");
  }
  expect(file).toMatchObject({ uploaderEmail: email, visibility: "private" });
  expect(await files(list, client)).toMatchObject({ view: "list", items: [] });
  expect(await files(submissions, client)).toMatchObject({ items: [{ id: file.id }] });
  expect(await files(submissions, colleague)).toMatchObject({ view: "list", items: [] });
  const download = { operation: "download", id: file.id } as const;
  expect(await files(download, client)).toMatchObject({
    view: "download",
    content: upload.content,
  });
  expect(await files(download, colleague)).toEqual({ view: "missing" });

  await host.actions.plugin.updateSettings({ clientPortalUploads: false });
  expect(await files(upload, client)).toEqual({ view: "upload-disabled" });
  expect(await portal(detail, client)).toMatchObject({ document: { hasAttachments: true } });
  expect(await portal(detail, colleague)).not.toHaveProperty("document.hasAttachments");
  expect(await files(download, client)).toMatchObject({ view: "download" });
  const share = {
    operation: "visibility",
    owner,
    id: file.id,
    revision: file.revision,
    shared: true,
  } as const;
  expect(await files(share, admin)).toEqual({ view: "updated" });
  expect(await files(download, colleague)).toMatchObject({
    view: "download",
    content: upload.content,
  });

  const picker = await companyAccessPicker(contact);
  await host.admin.act(contactsPage, "portal-company-unlink", {
    value: companyAccessValue(picker, "portal-company-unlink", company),
  });
  expect(await files(download, client)).toEqual({ view: "missing" });
  expect(await files(submissions, client)).toEqual({ view: "missing" });

  await grantCompany(contact, company);
  const shared = await files(list, admin);
  const current = shared.view === "list" ? shared.items[0] : undefined;
  if (!current?.revision) {
    throw new Error("Missing shared submission.");
  }
  expect(
    await files(
      {
        operation: "replace",
        owner,
        id: current.id,
        revision: current.revision,
        replacement: upload,
      },
      admin,
    ),
  ).toEqual({ view: "updated" });
  expect(await files(submissions, client)).toMatchObject({ view: "list", items: [] });
  const replaced = await files(list, admin);
  const replacement = replaced.view === "list" ? replaced.items[0] : undefined;
  if (!replacement?.contentKey) {
    throw new Error("Missing replacement download key.");
  }
  expect(await files({ ...download, contentKey: replacement.contentKey }, client)).toEqual({
    view: "missing",
  });
});

it("lets the uploader replace or remove their own invoice file while they have access", async () => {
  const company = await createCompany("Attachment edits");
  const contact = await createContact();
  const client = await host.fixtures.user({ email, role: "subscriber" });
  const otherEmail = "attachment-edits-colleague@example.test";
  const other = await host.fixtures.user({ email: otherEmail, role: "subscriber" });
  const otherContact = await createContact(otherEmail);
  const admin = await host.fixtures.user({
    email: "attachment-edits-staff@example.test",
    role: "admin",
  });
  await grant(contact);
  await grant(otherContact);
  await grantCompany(contact, company);
  await grantCompany(otherContact, company);
  const inbox = "billing-team@example.test";
  await host.actions.plugin.updateSettings({
    clientPortalUploads: true,
    clientAttachmentAlertEmail: inbox,
  });
  const invoice = await createDocument("invoice", "", true, "USD", company);
  const owner = `document:${invoice.id}` as const;
  const list = { operation: "list", owner, uploads: true } as const;
  const upload = {
    operation: "upload",
    owner,
    filename: "receipt.txt",
    title: "Receipt",
    description: "",
    content: "YWJj",
  } as const;
  expect(await files({ ...upload, owner: `company:${company}` }, client)).toEqual({
    view: "updated",
  });
  expect(await host.inspect.email()).toHaveLength(0);
  expect(await files(upload, client)).toEqual({ view: "updated" });

  async function currentFile() {
    const result = await files(list, client);
    const file = result.view === "list" ? result.items[0] : undefined;
    if (!file?.revision) {
      throw new Error("Missing editable submission.");
    }
    return { ...file, revision: file.revision };
  }
  const { id, revision } = await currentFile();
  const remove = { operation: "remove", owner, id, revision } as const;
  const download = { operation: "download", id } as const;
  const share = { operation: "visibility", owner, id, revision, shared: true } as const;
  expect(await files(share, client)).toEqual({ view: "unlinked" });
  expect(await files(share, admin)).toEqual({ view: "updated" });
  expect(await files(download, other)).toMatchObject({ view: "download" });
  expect(await files(remove, client)).toEqual({ view: "conflict" });
  const current = await currentFile();
  const replacement = { ...upload, filename: "corrected.txt", content: "ZGVm" };
  const replace = {
    ...remove,
    operation: "replace",
    revision: current.revision,
    replacement,
  } as const;
  expect(await files(replace, other)).toEqual({ view: "missing" });
  expect(await files({ ...remove, revision: current.revision }, other)).toEqual({
    view: "missing",
  });
  await host.actions.plugin.updateSettings({
    staffAttachmentEmailSubject: "{{attachment_action}} on {{document_type}}\r\n{{document_title}}",
    staffAttachmentEmailBody:
      "{{client_email}} sent {{attachment_filename}}. Visit {{portal_url}}.\r\n\r\n{{portal_url}}\r\n{{portal_url}}",
  });
  expect(await files(replace, client)).toEqual({ view: "updated" });

  const updated = await currentFile();
  if (!updated.contentKey) {
    throw new Error("Missing new download key.");
  }
  const newDownload = { ...download, contentKey: updated.contentKey };
  expect(updated.visibility).toBe("private");
  expect(await files(download, admin)).toEqual({ view: "missing" });
  expect(await files(download, other)).toEqual({ view: "missing" });
  expect(await files(newDownload, other)).toEqual({ view: "missing" });
  expect(await files(newDownload, client)).toMatchObject({ content: replacement.content });
  expect(await files(newDownload, admin)).toMatchObject({ content: replacement.content });

  await host.actions.plugin.updateSettings({
    clientPortalUploads: false,
    staffAttachmentEmailSubject: "x".repeat(1100),
  });
  expect(await files({ ...replace, revision: updated.revision }, client)).toEqual({
    view: "upload-disabled",
  });
  const removeCurrent = { ...remove, revision: updated.revision };
  const picker = await companyAccessPicker(contact);
  await host.admin.act(contactsPage, "portal-company-unlink", {
    value: companyAccessValue(picker, "portal-company-unlink", company),
  });
  expect(await files(removeCurrent, client)).toEqual({ view: "missing" });
  await grantCompany(contact, company);
  expect(await files(removeCurrent, client)).toEqual({ view: "updated" });
  expect(await files(list, client)).toMatchObject({ items: [] });
  expect(await files(newDownload, client)).toEqual({ view: "missing" });
  expect(await files(newDownload, admin)).toEqual({ view: "missing" });

  const alerts = await host.inspect.email();
  const path = `/_emdash/admin/jetpack-crm/files?document=${invoice.id}`;
  const link = String(alerts[0]?.text).split("\n").at(-1);
  expect(link).toMatch(/^https?:\/\//);
  expect(link?.endsWith(path)).toBe(true);
  expect(alerts).toMatchObject([
    {
      to: inbox,
      subject: "CRM attachment uploaded",
      text: `${email} uploaded ${upload.filename} on Issued invoice.\n\n${link}`,
    },
    {
      to: inbox,
      subject: "replaced on invoice Issued invoice",
      text: `${email} sent corrected.txt. Visit the staff attachment page.\n\n${link}`,
    },
    {
      to: inbox,
      subject: "CRM attachment removed",
      text: `${email} removed ${replacement.filename} on Issued invoice.\n\n${link}`,
    },
  ]);
  for (const alert of alerts) {
    expect(alert.text).toContain(`/_emdash/admin/jetpack-crm/files?document=${invoice.id}`);
    expect(alert.attachments ?? []).toEqual([]);
  }
});

it("shares personal files only with the linked contact, and rejects a stale visibility update", async () => {
  const contact = await createContact();
  const client = await host.fixtures.user({ email, role: "subscriber" });
  const otherEmail = "second-file-client@example.test";
  const otherContact = await createContact(otherEmail);
  const other = await host.fixtures.user({ email: otherEmail, role: "subscriber" });
  const admin = await host.fixtures.user({ email: "files-admin@example.test", role: "admin" });
  await grant(contact);
  await grant(otherContact);

  const owner = `contact:${contact}` as const;
  const content = Buffer.alloc(1024 * 1024, 19).toString("base64");
  const upload = {
    operation: "upload",
    owner,
    filename: "client.bin",
    title: "Client file",
    description: "",
    content,
  } as const;
  expect(await files(upload, client)).toEqual({ view: "upload-disabled" });
  expect(await files(upload, admin)).toEqual({ view: "updated" });

  const listing = await files({ operation: "list", owner }, admin);
  expect(listing.view).toBe("list");
  if (listing.view !== "list") {
    throw new Error("Expected a staff file listing.");
  }
  const { id, revision } = listing.items[0]!;
  if (!revision) {
    throw new Error("Expected a file revision.");
  }
  const download = { operation: "download", id } as const;
  expect(await files(download, client)).toEqual({ view: "missing" });
  const publish = { operation: "visibility", owner, id, revision, shared: true } as const;
  expect(await files(publish, admin)).toEqual({ view: "updated" });
  expect(await files({ ...publish, shared: false }, admin)).toEqual({ view: "conflict" });
  expect(await files(download, other)).toEqual({ view: "missing" });
  expect(await files({ operation: "list", owner }, other)).toEqual({ view: "missing" });
  const downloaded = await files(download, client);
  expect(downloaded.view).toBe("download");
  if (downloaded.view !== "download") {
    throw new Error("Expected the shared file download.");
  }
  expect(downloaded.filename).toBe("client.bin");
  expect(await sha256Hex(downloaded.content)).toBe(await sha256Hex(content));
});

it("accepts opt-in uploads only for the linked contact and granted companies", async () => {
  const company = await createCompany("Client uploads");
  const contact = await createContact();
  const client = await host.fixtures.user({ email, role: "subscriber" });
  const otherEmail = "co-representative@example.test";
  const otherContact = await createContact(otherEmail);
  const colleague = await host.fixtures.user({ email: otherEmail, role: "subscriber" });
  const admin = await host.fixtures.user({ email: "files-staff@example.test", role: "admin" });
  await grant(contact);
  await grant(otherContact);

  const personal = { operation: "list", uploads: true } as const;
  const upload = {
    operation: "upload",
    title: "Supporting document",
    description: "",
    filename: "document.txt",
    content: "UEFSVFM=",
  } as const;
  const owner = `company:${company}` as const;
  const companyUploads = { ...personal, owner };

  expect(await files(personal, client)).toMatchObject({ view: "list", items: [] });
  expect(await files(upload, client)).toEqual({ view: "upload-disabled" });

  await host.actions.plugin.updateSettings({ clientPortalUploads: true });
  expect(await files(personal, client)).toMatchObject({ view: "list", items: [], canUpload: true });
  expect(await files({ ...upload, owner: `contact:${otherContact}` }, client)).toEqual({
    view: "missing",
  });
  expect(await files({ ...upload, owner }, client)).toEqual({ view: "missing" });
  expect(await files(upload, client)).toEqual({ view: "updated" });
  expect(await files(personal, client)).toMatchObject({
    view: "list",
    items: [{ title: upload.title, visibility: "private" }],
  });
  expect(await files(personal, colleague)).toMatchObject({ view: "list", items: [] });

  await grantCompany(contact, company);
  await grantCompany(otherContact, company);
  expect(await files({ ...upload, owner }, client)).toEqual({ view: "updated" });
  expect(await files(companyUploads, colleague)).toMatchObject({ view: "list", items: [] });
  expect(await files({ operation: "list", owner }, colleague)).toMatchObject({
    view: "list",
    items: [],
  });

  const staff = await files({ operation: "list", owner }, admin);
  if (staff.view !== "list") {
    throw new Error("Expected company staff files.");
  }
  expect(staff.items).toMatchObject([
    { title: upload.title, uploaderEmail: email, visibility: "private" },
  ]);
  const { id, revision } = staff.items[0]!;
  if (!revision) {
    throw new Error("Expected an upload revision.");
  }
  const download = { operation: "download", id } as const;
  expect(await files(download, colleague)).toEqual({ view: "missing" });
  expect(await files(download, client)).toMatchObject({
    view: "download",
    content: upload.content,
  });
  expect(
    await files({ operation: "visibility", owner, id, revision, shared: true }, client),
  ).toEqual({ view: "unlinked" });
  expect(
    await files({ operation: "visibility", owner, id, revision, shared: true }, admin),
  ).toEqual({ view: "updated" });
  expect(await files({ operation: "list", owner }, colleague)).toMatchObject({
    view: "list",
    items: [{ id, visibility: "shared" }],
  });
  const shared = await files({ operation: "list", owner }, colleague);
  expect(JSON.stringify(shared)).not.toContain(email);

  const current = await companyAccessPicker(contact);
  const revoked = await host.admin.act(contactsPage, "portal-company-unlink", {
    value: companyAccessValue(current, "portal-company-unlink", company),
  });
  expect(revoked.toast?.type).toBe("success");
  expect(await files(download, client)).toEqual({ view: "missing" });
  expect(await files({ ...upload, owner }, client)).toEqual({ view: "missing" });
  expect(await files(download, colleague)).toMatchObject({
    view: "download",
    content: upload.content,
  });

  await host.actions.plugin.updateSettings({ clientPortalUploads: false });
  expect(await files(upload, client)).toEqual({ view: "upload-disabled" });
  const saved = await files(personal, client);
  expect(saved).toMatchObject({ view: "list", items: [{ title: upload.title }] });
  expect(saved).not.toHaveProperty("canUpload");
});

it("delivers an authenticated quote link once to its linked contact", async () => {
  const id = await createContact();
  const client = await host.fixtures.user({ email, role: "subscriber" });
  const quote = await createDocument("quote", email);
  const draft = await createDocument("quote", email, false);
  const delivery = () =>
    host.admin.act(quotesPage, "billing-delivery", { value: { id: quote.id } });

  const openDraft = await host.admin.act(quotesPage, "billing-delivery", {
    value: { id: draft.id },
  });
  expect(JSON.stringify(openDraft)).toContain("Only issued, active documents");
  expect(JSON.stringify(await delivery())).toContain("Set Client portal URL");
  await host.actions.plugin.updateSettings({
    invoicePaymentPortalUrl: "https://crm.example.test/business/jetpack/client",
    quoteEmailSubject: "",
    quoteEmailBody: "   ",
  });
  const view = await delivery();
  const actions = view.blocks.flatMap((block) => (block.type === "actions" ? block.elements : []));
  const send = actions.find((item) => item.type === "button" && item.label === "Send portal link");
  if (!send || send.type !== "button") {
    throw new Error("Expected a quote delivery action.");
  }

  const unauthorized = await host.actions.routes.request("admin", {
    user: client,
    headers: { "X-EmDash-Request": "1" },
    body: { type: "block_action", action_id: send.action_id },
  });
  expect(unauthorized.status).toBe(403);
  expect((await host.admin.act(quotesPage, send.action_id)).toast?.type).toBe("error");
  expect(await host.inspect.email()).toEqual([]);
  await grant(id);
  expect((await host.admin.act(quotesPage, send.action_id)).toast?.message).toBe(
    "Portal link sent.",
  );
  expect((await host.admin.act(quotesPage, send.action_id)).toast?.message).toBe(
    "This portal link was already sent.",
  );
  expect(await host.inspect.email()).toMatchObject([
    {
      to: email,
      subject: "A quote is available in your client portal",
      text: `Sign in to your client portal to view the quote.

https://crm.example.test/business/jetpack/client?document=${quote.id}`,
    },
  ]);
  const history = await host.inspect.storage.list("billing_deliveries");
  expect(history).toHaveLength(1);
  expect(history[0]?.data).toMatchObject({
    recipient: email,
    status: "sent",
    documentId: quote.id,
  });
});

it("delivers a company invoice to an explicitly authorized representative", async () => {
  const company = await createCompany("Delivery customer", "office@example.test");
  const id = await createContact();
  const client = await host.fixtures.user({ email, role: "subscriber" });
  await grant(id);
  const invoice = await createDocument("invoice", "", true, "NGN", company);
  await host.actions.plugin.updateSettings({
    invoicePaymentPortalUrl: "https://crm.example.test/jetpack/client",
  });
  const delivery = await host.admin.act("/invoices", "billing-delivery", {
    value: { id: invoice.id },
  });
  const send = form(delivery, "Send portal link");
  const submit = (recipient: string) => host.admin.submit("/invoices", send, { recipient });

  expect((await submit("office@example.test")).toast?.type).toBe("error");
  expect((await submit(email)).toast?.type).toBe("error");
  expect(await host.inspect.email()).toEqual([]);
  await grantCompany(id, company);
  expect((await submit(email)).toast?.message).toBe("Portal link sent.");
  expect(await host.inspect.email()).toMatchObject([
    {
      to: email,
      subject: "An invoice is available in your client portal",
    },
  ]);

  const current = await companyAccessPicker(id);
  await host.admin.act(contactsPage, "portal-company-unlink", {
    value: companyAccessValue(current, "portal-company-unlink", company),
  });
  expect(await portal({ operation: "detail", id: invoice.id }, client)).toEqual({
    view: "missing",
  });
  const newDelivery = await host.admin.act("/invoices", "billing-delivery", {
    value: { id: invoice.id },
  });
  expect(
    (
      await host.admin.submit("/invoices", form(newDelivery, "Send portal link"), {
        recipient: email,
      })
    ).toast?.type,
  ).toBe("error");
  expect(await host.inspect.email()).toHaveLength(1);
});

it("previews and sends separate email templates with the authenticated document link", async () => {
  const contact = await createContact();
  await host.fixtures.user({ email, role: "subscriber" });
  await grant(contact);
  const quote = await createDocument("quote", email);
  const invoice = await createDocument("invoice", email);
  const portalUrl = "https://crm.example.test/jetpack/client";
  const quoteUrl = `${portalUrl}?document=${quote.id}`;
  const invoiceUrl = `${portalUrl}?document=${invoice.id}`;
  await host.actions.plugin.updateSettings({ invoicePaymentPortalUrl: portalUrl });

  async function delivery(page: string, id: string) {
    const response = await host.admin.act(page, "billing-delivery", { value: { id } });
    const buttons = response.blocks.flatMap((block) =>
      block.type === "actions" ? block.elements : [],
    );
    const send = buttons.find(
      (button) => button.type === "button" && button.label === "Send portal link",
    );
    if (!send || send.type !== "button") {
      throw new Error("Expected an email send action.");
    }
    return { response, send: () => host.admin.act(page, send.action_id) };
  }

  const previous = await delivery(quotesPage, quote.id);
  await host.actions.plugin.updateSettings({
    quoteEmailSubject: "Quote from {{business_name}}\r\n{{document_reference}}",
    quoteEmailBody:
      "Please review the {{document_type}}.\r\n\r\n{{portal_url}}\r\n\r\nThank you.\r\n{{portal_url}}",
    invoiceEmailSubject: "Your {{document_type}} from {{business_name}}",
    invoiceEmailBody: "Your document is ready to review in {{portal_url}}.",
  });
  expect((await previous.send()).toast?.message).toContain("email template changed");
  expect(await host.inspect.email()).toEqual([]);

  const quoteMessage = {
    subject: `Quote from Example Systems QUO-${quote.id.toUpperCase()}`,
    text: `Please review the quote.\n\n${quoteUrl}\n\nThank you.`,
  };
  const invoiceMessage = {
    subject: "Your invoice from Example Systems",
    text: `Your document is ready to review in the client portal.\n\n${invoiceUrl}`,
  };
  for (const { page, id, message } of [
    { page: quotesPage, id: quote.id, message: quoteMessage },
    { page: "/invoices", id: invoice.id, message: invoiceMessage },
  ]) {
    const { response, send } = await delivery(page, id);
    expect(response.blocks).toContainEqual(
      expect.objectContaining({ type: "code", code: message.text }),
    );
    const subject = response.blocks.flatMap((block) =>
      block.type === "fields" ? block.fields : [],
    );
    expect(subject).toContainEqual(
      expect.objectContaining({ label: "Subject", value: message.subject }),
    );
    expect((await send()).toast?.message).toBe("Portal link sent.");
  }
  expect(await host.inspect.email()).toMatchObject([
    { to: email, ...quoteMessage },
    { to: email, ...invoiceMessage },
  ]);
  expect(JSON.stringify(await host.inspect.email())).not.toContain('"html"');
});

it.each(["stripe", "paystack", "flutterwave"] as const)(
  "reconciles finalized %s refunds once and keeps the refunded invoice settled",
  async (provider) => {
    const contact = await createContact();
    const subscriber = await host.fixtures.user({ email, role: "subscriber" });
    await grant(contact);
    const { id } = await createDocument("invoice", email);
    const doc = await host.inspect.storage.get<BillingInvoice>("billing_documents", id);
    if (!doc) {
      throw new Error("Expected the issued invoice.");
    }
    await enableHostedPayments();
    await host.fixtures.plugin.setting("stripeCheckoutKey", "sk_test_refunds");

    const paymentId = "ab".repeat(16);
    const reference = provider === "stripe" ? "pi_RfundFixture" : `jcrm-${id}-${paymentId}`;
    const payment = {
      id: paymentId,
      kind: "payment" as const,
      reference,
      amount: 21_500,
      // Exercise Stripe and Paystack receipts saved before provider information was recorded.
      ...(provider === "flutterwave" && { provider }),
      occurredOn: "2026-01-15",
      recordedAt: "2026-01-15T10:00:00.000Z",
    };
    const previous =
      provider === "stripe"
        ? [
            {
              id: "staff-refund",
              kind: "refund" as const,
              reference: "re_First",
              amount: 5000,
              occurredOn: "2026-01-18",
              recordedAt: "2026-01-18T10:00:00.000Z",
              staffId: "staff",
            },
          ]
        : [];
    await host.fixtures.plugin.storage("billing_documents", id, {
      ...doc,
      entries: [payment, ...previous],
    });
    const invoice = () => host.admin.act("/invoices", "billing-open", { value: { id } });
    const check = async () =>
      host.admin.act("/invoices", "billing-refunds", {
        value: button(await invoice(), "billing-refunds"),
      });
    const detail = () => portal({ operation: "detail", id }, subscriber);

    async function provide(final = false, excessive = false) {
      const rest = excessive ? 30_000 : 16_500;
      if (provider === "stripe") {
        const endpoint = `https://api.stripe.com/v1/refunds?payment_intent=${reference}&limit=100`;
        const base = { payment_intent: reference, currency: "ngn", created: 1_769_000_000 };
        await host.http.respond(
          endpoint,
          Response.json({
            has_more: true,
            data: [{ ...base, id: "re_First", amount: 5000, status: "succeeded" }],
          }),
        );
        await host.http.respond(
          `${endpoint}&starting_after=re_First`,
          Response.json({
            has_more: false,
            data: [
              { ...base, id: "re_Second", amount: rest, status: final ? "succeeded" : "pending" },
              {
                ...base,
                payment_intent: "pi_other",
                id: "re_Unrelated",
                amount: 100,
                status: "succeeded",
              },
            ],
          }),
        );
      } else if (provider === "paystack") {
        await host.http.respond(
          `${flutterwaveApi}/transactions/verify_by_reference?tx_ref=${reference}`,
          Response.json({ status: "error", message: "Transaction not found" }, { status: 404 }),
        );
        await host.http.respond(
          `${paystackApi}/transaction/verify/${reference}`,
          Response.json({
            status: true,
            data: {
              id: 234,
              reference,
              domain: "test",
              amount: payment.amount,
              currency: "NGN",
              status: "reversed",
            },
          }),
        );
        const base = { transaction: 234, currency: "NGN", refunded_at: "2026-01-20T11:00:00Z" };
        await host.http.respond(
          `${paystackApi}/refund?page=1&transaction=234&perPage=50`,
          Response.json({
            status: true,
            data: [
              { ...base, id: 41, amount: 5000, status: "processed" },
              { ...base, id: 42, amount: rest, status: final ? "processed" : "processing" },
            ],
          }),
        );
      } else {
        await host.http.respond(
          `${flutterwaveApi}/transactions/verify_by_reference?tx_ref=${reference}`,
          Response.json({
            status: "success",
            data: {
              id: 345,
              tx_ref: reference,
              amount: 215,
              currency: "NGN",
              status: "successful",
            },
          }),
        );
        const base = { transaction_id: 345, created_at: "2026-01-20T11:00:00Z" };
        await host.http.respond(
          `${flutterwaveApi}/refunds?page=1&id=345&currency=NGN`,
          Response.json({
            status: "success",
            data: [{ ...base, id: 51, amount_refunded: 50, status: "completed-mpgs" }],
            meta: { page_info: { current_page: 1, total_pages: 2 } },
          }),
        );
        await host.http.respond(
          `${flutterwaveApi}/refunds?page=2&id=345&currency=NGN`,
          Response.json({
            status: "success",
            data: [
              {
                ...base,
                id: 52,
                amount_refunded: rest / 100,
                status: final ? "completed-bank-transfer" : "completed",
              },
            ],
            meta: { page_info: { current_page: 2, total_pages: 2 } },
          }),
        );
      }
    }

    await provide();
    expect((await check()).toast).toEqual({ type: "success", message: "Gateway refunds checked." });
    expect(await detail()).toMatchObject({
      document: {
        status: "Partially refunded",
        balance: "NGN 0.00",
        transactions: [{ kind: "payment" }, { kind: "refund", amount: "NGN 50.00" }],
      },
    });
    expect(await detail()).toHaveProperty("document.payment", undefined);
    const saved = () => host.inspect.storage.get<BillingInvoice>("billing_documents", id);
    expect((await saved())?.entries[1]).toMatchObject({ provider, paymentId });

    await provide(true, true);
    expect((await check()).toast?.type).toBe("error");
    expect((await saved())?.entries).toHaveLength(2);
    await provide(true);
    expect((await check()).toast).toEqual({ type: "success", message: "Gateway refunds checked." });
    expect(await detail()).toMatchObject({
      document: {
        status: "Refunded",
        balance: "NGN 0.00",
        transactions: [
          { kind: "payment" },
          { kind: "refund" },
          { kind: "refund", amount: "NGN 165.00" },
        ],
      },
    });
    await provide(true);
    expect((await check()).toast).toEqual({ type: "success", message: "Gateway refunds checked." });
    expect((await saved())?.entries).toHaveLength(3);
    expect(host.http.requests().every(({ method }) => method === "GET")).toBe(true);
  },
);
