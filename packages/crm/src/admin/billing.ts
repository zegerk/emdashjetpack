import { parse as valParse, safeParseCrm } from "../../../shared/src/crm-validation.js";
import type { CrmInputMap } from "../../../shared/src/crm-validation.js";
import { blocks, contextResponse, buttonRow } from "./block-kit.js";
import type { BlockResponse } from "@emdash-cms/blocks/server";
import type { PluginContext } from "emdash/plugin";

import {
  billingDraftFields,
  billingEditSelection,
  billingEntryFields,
  billingHeaderFields,
  billingKinds,
  billingLineFields,
  billingListFilter,
  billingRemoveSelection,
} from "../../../shared/src/crm-billing.js";
import type { BillingDocument } from "../../../shared/src/crm-billing.js";
import { crmSelection, crmTaskScope } from "../../../shared/src/crm-workspace.js";
import type { CrmAdminAction } from "../../../shared/src/crm-contacts.js";
import { generateRandomToken } from "../../../shared/src/crypto.js";
import {
  billingToday as today,
  billingTitle as titleFor,
  documents,
  documentTotals,
  invoiceBalance,
  invoiceIdForQuote,
  MAX_DOCUMENT_TOTAL,
  MAX_ENTRIES,
  MAX_LINES,
} from "../billing.js";
import { contactByEmail, contacts } from "../contacts.js";
import { invoiceCheckout } from "../invoice-payment.js";
import {
  hasGatewayPayment,
  manualRefundAvailable,
  reconcileInvoiceRefunds,
} from "../invoice-refunds.js";
import { activeProvider } from "../invoice-checkout-state.js";
import { currencyPrecision, parseAmount } from "../money.js";
import {
  lineForm,
  listDocuments,
  newDocument,
  previewDocument,
  recipientFor,
  showDocument,
} from "./billing-views.js";
import { feedback, recordEdit } from "./records.js";

type BillingOptions = { staffId?: string | undefined; staffBase?: string | undefined };

async function createDocument(
  ctx: PluginContext,
  action: Extract<CrmAdminAction, { type: "form_submit" }>,
  staffBase?: string,
) {
  const [, rawKind, contactId, companyId] = action.action_id.split(":");
  const kind = safeParseCrm(billingKinds, rawKind);
  const scope = safeParseCrm(crmTaskScope, { contactId, companyId });
  if (!kind.success || !scope.success) {
    return;
  }
  const filter = { kind: kind.data, ...scope.data };
  const parsed = safeParseCrm(billingDraftFields, action.values);
  const invalid = async (message: string) =>
    feedback(await newDocument(ctx, filter), "error", message);
  if (!parsed.success) {
    return invalid("Check the title, currency, business name, and date.");
  }
  const { currency, contactEmail, ...details } = parsed.data;
  const precision = currencyPrecision(currency);
  if (precision === undefined) {
    return invalid("Enter a supported currency code.");
  }
  const linked = { ...scope.data };
  if (!linked.contactId && !linked.companyId && contactEmail) {
    linked.contactId = (await contactByEmail(contacts(ctx), contactEmail))?.id ?? "";
  }
  const recipient = await recipientFor(ctx, linked);
  if (!recipient) {
    return invalid("Choose an existing contact or begin from a company.");
  }
  const id = generateRandomToken(16);
  const base = {
    ...details,
    ...linked,
    currency,
    precision,
    recipient,
    lines: [],
    status: "draft" as const,
    updatedAt: new Date().toISOString(),
  };
  const doc: BillingDocument =
    kind.data === "quote" ? { ...base, kind: "quote" } : { ...base, kind: "invoice", entries: [] };
  const saved = await documents(ctx).compareAndSet(id, null, doc);
  if (!saved.applied) {
    return invalid("The draft could not be created. Try again.");
  }
  return feedback(await showDocument(ctx, id, staffBase), "success", "Draft created.");
}

async function changeDocument(
  ctx: PluginContext,
  action: string,
  selection: { id: string; revision: string; itemId?: string | undefined },
  { staffId, staffBase }: BillingOptions,
  values: CrmInputMap = {},
): Promise<BlockResponse> {
  const { id, revision, itemId } = selection;
  const collection = documents(ctx);
  const stored = await collection.getVersioned(id);
  if (!stored) {
    return contextResponse("Document unavailable.");
  }
  const doc = stored.value;
  const fail = async (message: string) =>
    feedback(await showDocument(ctx, id, staffBase), "error", message);
  if (doc.wordpress) {
    return fail("Imported WordPress documents are read-only.");
  }
  if (doc.kind === "invoice" && doc.commerce) {
    return fail("Manage payment and refund changes on the DashCommerce order.");
  }
  if (activeProvider(doc)) {
    if (action !== "billing-reconcile") {
      return fail("Check the pending online checkout before changing this invoice.");
    }
    const result = await invoiceCheckout(ctx, id, stored, revision, { checkOnly: true });
    return result.view === "updated"
      ? feedback(await showDocument(ctx, id, staffBase), "success", "Checkout status updated.")
      : fail("Online checkout is still pending. Check its status again later.");
  }

  if (
    action === "billing-refunds" &&
    doc.kind === "invoice" &&
    doc.status === "issued" &&
    staffId
  ) {
    if (stored.revision !== revision) {
      return fail("This invoice changed. Review it and try again.");
    }
    if (!hasGatewayPayment(id, doc)) {
      return fail("No gateway payment is recorded on this invoice.");
    }
    try {
      if (!(await reconcileInvoiceRefunds(ctx, id, doc, revision))) {
        return await fail("The invoice changed. Review its transactions and try again.");
      }
    } catch (error) {
      return fail(error instanceof Error ? error.message : "Gateway refunds could not be checked.");
    }
    return feedback(await showDocument(ctx, id, staffBase), "success", "Gateway refunds checked.");
  }

  if (action === "billing-entry" && doc.kind === "invoice" && doc.status === "issued") {
    const transaction = safeParseCrm(billingEntryFields, values);
    const total = documentTotals(doc.lines);
    if (!transaction.success || !total || !staffId || transaction.data.occurredOn > today()) {
      return fail("Check the transaction reference, date, and amount.");
    }
    const { kind, reference, occurredOn } = transaction.data;
    const amount = parseAmount(transaction.data.amount, doc.precision, MAX_DOCUMENT_TOTAL);
    if (!amount) {
      return fail("Enter a positive amount in the invoice currency.");
    }
    const existing = doc.entries.find(
      (entry) => entry.kind === kind && entry.reference === reference,
    );
    if (existing) {
      if (existing.amount !== amount || existing.occurredOn !== occurredOn) {
        return fail("That reference is already recorded with different details.");
      }
      return feedback(
        await showDocument(ctx, id, staffBase),
        "success",
        "Transaction already recorded.",
      );
    }
    if (stored.revision !== revision) {
      return fail("This invoice changed. Review the balance before recording a transaction.");
    }
    const { netReceived, outstanding } = invoiceBalance(doc, total.total);
    if (
      kind === "refund" &&
      hasGatewayPayment(id, doc) &&
      amount > manualRefundAvailable(id, doc.entries)
    ) {
      return fail("Check gateway refunds to record a refund against an online payment.");
    }
    const available = kind === "refund" ? netReceived : outstanding;
    if (amount > available) {
      return fail(
        kind === "refund"
          ? "The refund exceeds net payments."
          : "The amount exceeds the outstanding balance.",
      );
    }
    if (doc.entries.length >= MAX_ENTRIES) {
      return fail("This invoice has reached its transaction limit.");
    }
    const recordedAt = new Date().toISOString();
    const saved = await collection.compareAndSet(id, revision, {
      ...doc,
      updatedAt: recordedAt,
      entries: [
        ...doc.entries,
        { id: generateRandomToken(16), kind, reference, amount, occurredOn, recordedAt, staffId },
      ],
    });
    return saved.applied
      ? feedback(await showDocument(ctx, id, staffBase), "success", "Transaction recorded.")
      : fail("The invoice changed. Review its transactions and try again.");
  }
  if (stored.revision !== revision) {
    return fail("This document changed. Review it and try again.");
  }

  if (action === "billing-convert" && doc.kind === "quote" && doc.status === "accepted") {
    const invoiceId = await invoiceIdForQuote(id);
    const {
      issuedAt: _issuedAt,
      issuedBy: _issuedBy,
      decidedAt: _decidedAt,
      decidedBy: _decidedBy,
      ...copied
    } = doc;
    await collection.compareAndSet(invoiceId, null, {
      ...copied,
      kind: "invoice",
      status: "draft",
      entries: [],
      quoteId: id,
      dueOn: "",
      updatedAt: new Date().toISOString(),
    } satisfies BillingDocument);
    const invoice = await collection.get(invoiceId);
    if (invoice?.kind !== "invoice" || invoice.quoteId !== id) {
      return fail("Could not create the linked invoice.");
    }
    return feedback(
      await showDocument(ctx, invoiceId, staffBase),
      "success",
      "Linked invoice opened.",
    );
  }

  let next: BillingDocument;
  let message: string;
  const now = new Date().toISOString();
  if (doc.status === "draft" && action === "billing-save") {
    const fields = safeParseCrm(billingHeaderFields, values);
    if (!fields.success) {
      return fail("Check the document title, business name, and date.");
    }
    next = { ...doc, ...fields.data };
    message = "Draft saved.";
  } else if (doc.status === "draft" && action === "billing-line-save" && itemId) {
    const fields = safeParseCrm(billingLineFields, values);
    if (!fields.success) {
      return fail("Check the line item fields.");
    }
    const unitPrice = parseAmount(fields.data.price, doc.precision, MAX_DOCUMENT_TOTAL);
    const quantityMillis = parseAmount(fields.data.quantity, 3, 1_000_000_000);
    const taxBps = parseAmount(fields.data.tax || "0", 2, 10_000);
    if (unitPrice === undefined || !quantityMillis || taxBps === undefined) {
      return fail("Use a valid price, positive quantity, and tax rate from 0% to 100%.");
    }
    const line = {
      id: itemId,
      description: fields.data.description,
      unitPrice,
      quantityMillis,
      taxBps,
    };
    const lines = doc.lines.some((entry) => entry.id === itemId)
      ? doc.lines.map((entry) => (entry.id === itemId ? line : entry))
      : [...doc.lines, line];
    if (lines.length > MAX_LINES || !documentTotals(lines)) {
      return fail("This draft exceeds the line-item or total limit.");
    }
    next = { ...doc, lines };
    message = "Line item saved.";
  } else if (doc.status === "draft" && action === "billing-line-remove" && itemId) {
    next = { ...doc, lines: doc.lines.filter((line) => line.id !== itemId) };
    message = "Line item removed.";
  } else if (doc.status === "draft" && action === "billing-issue") {
    if (!documentTotals(doc.lines)?.total || (doc.dueOn && doc.dueOn < today())) {
      return fail("Add a positive total and use a current or future date before issuing.");
    }
    if (!staffId) {
      return fail("Sign in as an administrator to issue this document.");
    }
    next = { ...doc, status: "issued", issuedAt: now, issuedBy: staffId };
    message = `${titleFor[doc.kind]} issued.`;
  } else if (
    doc.kind === "quote" &&
    doc.status === "issued" &&
    (action === "billing-accepted" || action === "billing-declined")
  ) {
    if (action === "billing-accepted" && doc.dueOn && doc.dueOn < today()) {
      return fail("This quote has expired.");
    }
    if (!staffId) {
      return fail("Sign in as an administrator to record a decision.");
    }
    next = {
      ...doc,
      status: action === "billing-accepted" ? "accepted" : "declined",
      decidedAt: now,
      decidedBy: staffId,
    };
    message =
      action === "billing-accepted" ? "Quote acceptance recorded." : "Quote decline recorded.";
  } else if (
    doc.kind === "invoice" &&
    doc.status === "issued" &&
    action === "billing-void" &&
    !doc.entries.length
  ) {
    next = { ...doc, status: "void" };
    message = "Invoice voided.";
  } else {
    return fail("This action is unavailable for the current document.");
  }
  const saved = await collection.compareAndSet(id, revision, { ...next, updatedAt: now });
  return saved.applied
    ? feedback(await showDocument(ctx, id, staffBase), "success", message)
    : fail("This document changed. Review it and try again.");
}

export async function billingAction(
  ctx: PluginContext,
  action: CrmAdminAction,
  options: BillingOptions,
): Promise<BlockResponse | undefined> {
  const { staffBase } = options;
  if (action.type === "page_load") {
    if (action.page === "/quotes" || action.page === "/invoices") {
      return listDocuments(
        ctx,
        valParse(billingListFilter, { kind: action.page === "/quotes" ? "quote" : "invoice" }),
      );
    }
    return;
  }
  const name = action.action_id;
  if (!name.startsWith("billing-")) {
    return;
  }
  if (action.type === "form_submit") {
    if (name.startsWith("billing-create:")) {
      return createDocument(ctx, action, staffBase);
    }
    const [verb, id, revision, itemId] = name.split(":");
    if (verb === "billing-line-save") {
      const selection = safeParseCrm(billingRemoveSelection, { id, revision, itemId });
      if (selection.success) {
        return changeDocument(ctx, verb, selection.data, options, action.values);
      }
    } else if (verb === "billing-entry" || verb === "billing-save") {
      const edit = recordEdit(name, verb);
      if (edit) {
        return changeDocument(ctx, verb, edit, options, action.values);
      }
    }
    return;
  }
  if (name === "billing-list" || name === "billing-new") {
    const filter = safeParseCrm(billingListFilter, action.value);
    if (!filter.success) {
      return listDocuments(ctx, valParse(billingListFilter, {}));
    }
    return name === "billing-new" ? newDocument(ctx, filter.data) : listDocuments(ctx, filter.data);
  }
  if (name === "billing-open" || name === "billing-preview") {
    const selection = safeParseCrm(crmSelection, action.value);
    if (selection.success) {
      return name === "billing-open"
        ? showDocument(ctx, selection.data.id, staffBase)
        : previewDocument(ctx, selection.data.id, staffBase);
    }
    return;
  }
  if (name === "billing-line-open" || name === "billing-line-remove") {
    const selection = safeParseCrm(billingRemoveSelection, action.value);
    if (!selection.success) {
      return;
    }
    const { id, revision, itemId } = selection.data;
    if (name === "billing-line-remove") {
      return changeDocument(ctx, name, selection.data, options);
    }
    const stored = await documents(ctx).getVersioned(id);
    const doc = stored?.value;
    const line = doc?.lines.find((line) => line.id === itemId);
    if (!doc || doc.status !== "draft" || !line || stored?.revision !== revision) {
      return feedback(
        await showDocument(ctx, id, staffBase),
        "error",
        "This draft changed. Try again.",
      );
    }
    return {
      blocks: [
        buttonRow("billing-open", `Back to ${doc.kind}`, { value: { id } }),
        blocks.header("Edit line item"),
        lineForm(id, revision, doc, line),
        buttonRow("billing-line-remove", "Remove item", {
          value: selection.data,
          style: "danger",
          confirm: {
            title: "Remove this line item?",
            text: line.description,
            confirm: "Remove",
            deny: "Keep item",
          },
        }),
      ],
    };
  }
  const selected = safeParseCrm(billingEditSelection, action.value);
  if (selected.success) {
    return changeDocument(ctx, name, selected.data, options);
  }
}
