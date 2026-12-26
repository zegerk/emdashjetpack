import { blocks, elements, buttonRow, contextResponse } from "./block-kit.js";
import type { Block, BlockResponse } from "@emdash-cms/blocks/server";
import type { PluginContext } from "emdash/plugin";

import type {
  BillingDocument,
  BillingKind,
  BillingLine,
  BillingListFilter,
} from "../../../shared/src/crm-billing.js";
import { CrmContactRecordSchema } from "../../../shared/src/crm-contacts.js";
import { generateRandomToken } from "../../../shared/src/crypto.js";
import {
  amountLabel,
  billingStatus,
  billingToday as today,
  documentReference,
  documents,
  billingTotals,
  invoiceBalance,
  invoiceIdForQuote,
  lineAmounts,
  MAX_ENTRIES,
  MAX_LINES,
  billingTitle as titleFor,
} from "../billing.js";
import { contacts } from "../contacts.js";
import { deliveryAvailable } from "./billing-delivery.js";
import { hasGatewayPayment } from "../invoice-refunds.js";
import { activeProvider } from "../invoice-checkout-state.js";
import { hostedReference } from "../hosted-checkout.js";
import { formatAmount } from "../money.js";
import { companies } from "./companies.js";
import { feedback, staffFilesLink } from "./records.js";
import { transactionForm, transactionColumns, transactionRow } from "./transaction-views.js";

const pageSize = 12;

function listNavigation(scope: { contactId: string; companyId: string }) {
  return blocks.actions([
    elements.button("billing-list", "Quotes", {
      value: { kind: "quote", contactId: scope.contactId, companyId: scope.companyId },
    }),
    elements.button("billing-list", "Invoices", {
      value: { kind: "invoice", contactId: scope.contactId, companyId: scope.companyId },
    }),
  ]);
}

export async function listDocuments(
  ctx: PluginContext,
  filter: BillingListFilter,
): Promise<BlockResponse> {
  const { kind, contactId, companyId, cursor } = filter;
  const { items, cursor: next } = await documents(ctx).query({
    where: { kind, ...(contactId && { contactId }), ...(companyId && { companyId }) },
    orderBy: { updatedAt: "desc" },
    limit: pageSize,
    ...(cursor && { cursor }),
  });
  const date = today();
  return {
    blocks: [
      blocks.header(`CRM ${titleFor[kind].toLowerCase()}s`),
      listNavigation(filter),
      buttonRow("billing-new", `New ${kind}`, {
        style: "primary",
        value: { kind, contactId, companyId },
      }),
      ...items.map(({ id, data }) => {
        const total = billingTotals(data)?.total ?? 0;
        return blocks.section(
          `${data.title} · ${data.recipient.name} · ${billingStatus(data, total, date)}`,
          {
            accessory: elements.button("billing-open", `View ${kind}`, { value: { id } }),
          },
        );
      }),
      ...(items.length ? [] : [blocks.context(`No ${kind}s found.`)]),
      ...(next
        ? [buttonRow("billing-list", "Next page", { value: { ...filter, cursor: next } })]
        : []),
    ],
  };
}

export async function recipientFor(
  ctx: PluginContext,
  scope: { contactId: string; companyId: string },
) {
  const [person, company] = await Promise.all([
    scope.contactId ? contacts(ctx).get(scope.contactId) : null,
    scope.companyId ? companies(ctx).get(scope.companyId) : null,
  ]);
  if ((scope.contactId && !person) || (scope.companyId && !company)) {
    return;
  }
  if (person) {
    const contact = CrmContactRecordSchema.parse(person);
    return { name: contact.name || contact.email, email: contact.email };
  }
  if (company) {
    return { name: company.name, email: company.email };
  }
}

function headerForm(
  actionId: string,
  kind: BillingKind,
  options: {
    issuer: string;
    doc?: BillingDocument;
    recipient?: { name: string; email: string } | undefined;
  },
) {
  const { doc, recipient } = options;
  return blocks.form({
    blockId: actionId,
    fields: [
      elements.textInput("title", `${titleFor[kind]} title`, { initialValue: doc?.title ?? "" }),
      ...(!doc && !recipient ? [elements.textInput("contactEmail", "Existing contact email")] : []),
      ...(!doc ? [elements.textInput("currency", "Currency code", { placeholder: "NGN" })] : []),
      elements.textInput("issuer", "From (business name)", {
        initialValue: doc?.issuer ?? options.issuer,
      }),
      elements.textInput("issuerDetails", "Business details", {
        initialValue: doc?.issuerDetails ?? "",
        multiline: true,
      }),
      elements.textInput("recipientAddress", "Billing address", {
        initialValue: doc?.recipientAddress ?? "",
        multiline: true,
      }),
      elements.dateInput(
        "dueOn",
        kind === "quote" ? "Valid through (optional)" : "Due date (optional)",
        {
          initialValue: doc?.dueOn ?? "",
        },
      ),
      elements.textInput("terms", "Terms", { initialValue: doc?.terms ?? "", multiline: true }),
    ],
    submit: { actionId, label: doc ? "Save draft" : "Create draft" },
  });
}

export async function newDocument(
  ctx: PluginContext,
  filter: BillingListFilter,
): Promise<BlockResponse> {
  const { kind, contactId, companyId } = filter;
  const recipient = await recipientFor(ctx, filter);
  if ((contactId || companyId) && !recipient) {
    return feedback(
      await listDocuments(ctx, filter),
      "error",
      "The linked contact or company is unavailable.",
    );
  }
  return {
    blocks: [
      listNavigation(filter),
      blocks.header(`New ${kind}`),
      ...(recipient ? [blocks.fields([{ label: "Bill to", value: recipient.name }])] : []),
      headerForm(`billing-create:${kind}:${contactId}:${companyId}`, kind, {
        issuer: ctx.site.name,
        recipient,
      }),
    ],
  };
}

export function lineForm(id: string, revision: string, doc: BillingDocument, line?: BillingLine) {
  const actionId = `billing-line-save:${id}:${revision}:${line?.id ?? generateRandomToken(16)}`;
  return blocks.form({
    blockId: actionId,
    fields: [
      elements.textInput("description", "Description", { initialValue: line?.description ?? "" }),
      elements.textInput("quantity", "Quantity", {
        initialValue: line ? formatAmount(line.quantityMillis, 3) : "1",
      }),
      elements.textInput("price", `Unit price (${doc.currency})`, {
        initialValue: line ? formatAmount(line.unitPrice, doc.precision) : "",
      }),
      elements.textInput("tax", "Tax rate (%)", {
        initialValue: line?.taxBps ? formatAmount(line.taxBps, 2) : "",
      }),
    ],
    submit: { actionId, label: line ? "Save line item" : "Add line item" },
  });
}

function lineItems(doc: BillingDocument, id: string, revision: string) {
  const isDraft = !doc.wordpress && doc.status === "draft";
  return blocks.table({
    pageActionId: "billing-open",
    columns: [
      { key: "description", label: "Description" },
      { key: "quantity", label: "Quantity" },
      { key: "price", label: "Unit price" },
      { key: "tax", label: "Tax" },
      { key: "total", label: "Total" },
      ...(isDraft ? [{ key: "edit", label: "Edit", format: "element" as const }] : []),
    ],
    rows: doc.lines.map((line) => {
      const amounts = lineAmounts(line);
      return {
        description: line.description,
        quantity: formatAmount(line.quantityMillis, 3),
        price: amountLabel(doc, line.unitPrice),
        tax: amountLabel(doc, Number(amounts.tax)),
        total: amountLabel(doc, Number(amounts.total)),
        ...(isDraft && {
          edit: elements.button("billing-line-open", "Edit item", {
            value: { id, revision, itemId: line.id },
          }),
        }),
      };
    }),
    emptyText: "No line items yet.",
  });
}

function invoiceEntries(
  doc: Extract<BillingDocument, { kind: "invoice" }>,
  id: string,
  revision: string,
) {
  const response: Array<Block> = [
    blocks.header("Transactions"),
    blocks.table({
      pageActionId: "billing-open",
      columns: transactionColumns,
      rows: doc.entries.map((entry) => transactionRow(entry, doc)),
      emptyText: "No transactions recorded.",
    }),
  ];
  if (activeProvider(doc)) {
    response.push(
      blocks.context("An online checkout is pending for this invoice."),
      ...(doc.hostedCheckout
        ? [blocks.context(`Payment reference ${hostedReference(id, doc.hostedCheckout)}`)]
        : []),
      buttonRow("billing-reconcile", "Check checkout status", {
        value: { id, revision },
      }),
    );
  } else if (doc.status === "issued" && !doc.commerce && !doc.wordpress) {
    if (hasGatewayPayment(id, doc)) {
      response.push(
        buttonRow("billing-refunds", "Check gateway refunds", { value: { id, revision } }),
      );
    }
    if (doc.entries.length >= MAX_ENTRIES) {
      return response;
    }
    response.push(transactionForm(`billing-entry:${id}:${revision}`, doc.currency));
  }
  return response;
}

const quoteStates = [
  { value: "accepted", label: "Record acceptance" },
  { value: "declined", label: "Record decline" },
] as const;

function totalFields(doc: BillingDocument, totals: NonNullable<ReturnType<typeof billingTotals>>) {
  return [
    { label: "Subtotal", value: amountLabel(doc, totals.subtotal) },
    ...(totals.discount ? [{ label: "Discount", value: amountLabel(doc, -totals.discount) }] : []),
    ...(totals.shipping ? [{ label: "Shipping", value: amountLabel(doc, totals.shipping) }] : []),
    { label: "Tax", value: amountLabel(doc, totals.tax) },
    { label: "Total", value: amountLabel(doc, totals.total) },
  ];
}

function pdfActions(id: string, staffBase?: string) {
  return staffBase
    ? [
        elements.link("Download PDF", {
          kind: "external",
          url: new URL(`documents/${id}.pdf`, staffBase).href,
        }),
      ]
    : [];
}

export async function showDocument(
  ctx: PluginContext,
  id: string,
  staffBase?: string,
): Promise<BlockResponse> {
  const saved = await documents(ctx).getVersioned(id);
  if (!saved) {
    return contextResponse("Document unavailable.");
  }
  const { value: doc, revision } = saved;
  const totals = billingTotals(doc);
  if (!totals) {
    return contextResponse("Document totals are outside the supported range.");
  }
  const linkedInvoice =
    doc.kind === "quote" && doc.status === "accepted" && !doc.wordpress
      ? await invoiceIdForQuote(id)
      : undefined;
  const invoiceExists = linkedInvoice ? await documents(ctx).exists(linkedInvoice) : false;
  const invoice = doc.kind === "invoice" ? invoiceBalance(doc, totals.total) : undefined;
  const commerce = doc.kind === "invoice" ? doc.commerce : undefined;
  const changes = { id, revision };
  return {
    blocks: [
      listNavigation(doc),
      blocks.header(doc.title),
      blocks.fields([
        { label: "Reference", value: documentReference(doc, id) },
        { label: "Status", value: billingStatus(doc, totals.total, today()) },
        { label: "Bill to", value: doc.recipient.name },
        { label: "Currency", value: doc.currency },
        ...(doc.wordpress ? [{ label: "Source", value: "Jetpack CRM on WordPress" }] : []),
        ...(commerce ? [{ label: "DashCommerce order", value: commerce.orderNumber }] : []),
        ...(doc.dueOn
          ? [{ label: doc.kind === "quote" ? "Valid through" : "Due date", value: doc.dueOn }]
          : []),
        ...(doc.issuedAt ? [{ label: "Issued on (UTC)", value: doc.issuedAt.slice(0, 10) }] : []),
      ]),
      blocks.actions([
        elements.button("billing-preview", "Preview document", { value: { id } }),
        ...pdfActions(id, staffBase),
        ...staffFilesLink(staffBase, "document", id),
        ...(doc.wordpress
          ? [elements.button("wordpress-document-details", "WordPress details", { value: { id } })]
          : []),
        ...(deliveryAvailable(doc)
          ? [elements.button("billing-delivery", "Deliver in portal", { value: { id } })]
          : []),
        ...(commerce
          ? [
              elements.button("commerce-order", "View DashCommerce order", {
                value: { id: doc.contactId, orderId: `${commerce.source}:${commerce.orderId}` },
              }),
            ]
          : []),
        ...(!doc.wordpress && doc.status === "draft"
          ? [
              elements.button("billing-issue", `Issue ${doc.kind}`, {
                value: changes,
                confirm: {
                  title: `Issue this ${doc.kind}?`,
                  text: "The issued document's details and line items will be locked.",
                  confirm: "Issue",
                  deny: "Keep draft",
                },
              }),
            ]
          : []),
        ...(doc.kind === "quote" && doc.status === "issued" && !doc.wordpress
          ? quoteStates.map((state) =>
              elements.button(`billing-${state.value}`, state.label, { value: changes }),
            )
          : []),
        ...(linkedInvoice
          ? [
              invoiceExists
                ? elements.button("billing-open", "View linked invoice", {
                    value: { id: linkedInvoice },
                  })
                : elements.button("billing-convert", "Create invoice draft", { value: changes }),
            ]
          : []),
        ...(doc.kind === "invoice" &&
        doc.status === "issued" &&
        !doc.commerce &&
        !doc.wordpress &&
        !activeProvider(doc) &&
        doc.entries.length === 0
          ? [
              elements.button("billing-void", "Void invoice", {
                value: changes,
                style: "danger",
                confirm: {
                  title: "Void this invoice?",
                  text: "This will close the invoice permanently.",
                  confirm: "Void invoice",
                  deny: "Keep invoice",
                },
              }),
            ]
          : []),
      ]),
      ...(!doc.wordpress && doc.status === "draft"
        ? [
            headerForm(`billing-save:${id}:${revision}`, doc.kind, {
              issuer: doc.issuer,
              doc,
            }),
          ]
        : []),
      blocks.header("Line items"),
      lineItems(doc, id, revision),
      ...(!doc.wordpress && doc.status === "draft" && doc.lines.length < MAX_LINES
        ? [lineForm(id, revision, doc)]
        : []),
      blocks.fields([
        ...totalFields(doc, totals),
        ...(invoice
          ? [
              { label: "Net payments", value: amountLabel(doc, invoice.netReceived) },
              { label: "Credits", value: amountLabel(doc, invoice.credited) },
              {
                label: "Balance",
                value: amountLabel(doc, doc.status === "void" ? 0 : invoice.outstanding),
              },
            ]
          : []),
      ]),
      ...(doc.kind === "invoice" && doc.status !== "draft"
        ? invoiceEntries(doc, id, revision)
        : []),
    ],
  };
}

export async function previewDocument(
  ctx: PluginContext,
  id: string,
  staffBase?: string,
): Promise<BlockResponse> {
  const doc = await documents(ctx).get(id);
  const totals = doc && billingTotals(doc);
  if (!doc || !totals) {
    return contextResponse("Document unavailable.");
  }
  const lines = doc.lines.map((line) => {
    const amounts = lineAmounts(line);
    const tax = line.recordedAmounts
      ? amountLabel(doc, Number(amounts.tax))
      : `${formatAmount(line.taxBps, 2)}%`;
    return `${line.description} · ${formatAmount(line.quantityMillis, 3)} × ${amountLabel(doc, line.unitPrice)} · Tax ${tax} · ${amountLabel(doc, Number(amounts.total))}`;
  });
  const balance = doc.kind === "invoice" ? invoiceBalance(doc, totals.total) : undefined;
  const preview = [
    `${titleFor[doc.kind]} ${documentReference(doc, id)} · ${billingStatus(doc, totals.total, today())}`,
    doc.title,
    `From ${doc.issuer}`,
    doc.issuerDetails,
    `Bill to ${doc.recipient.name}`,
    doc.recipient.email,
    doc.recipientAddress,
    doc.issuedAt ? `Issued ${doc.issuedAt.slice(0, 10)} UTC` : "",
    doc.dueOn ? `${doc.kind === "quote" ? "Valid through" : "Due"} ${doc.dueOn}` : "",
    ...lines,
    ...totalFields(doc, totals).map(({ label, value }) => `${label} ${value}`),
    ...(balance
      ? [
          `Net payments ${amountLabel(doc, balance.netReceived)}`,
          `Credits ${amountLabel(doc, balance.credited)}`,
          `Balance ${amountLabel(doc, doc.status === "void" ? 0 : balance.outstanding)}`,
        ]
      : []),
    doc.terms,
  ]
    .filter(Boolean)
    .join("\n");
  return {
    blocks: [
      blocks.actions([
        elements.button("billing-open", `Back to ${doc.kind}`, { value: { id } }),
        ...pdfActions(id, staffBase),
        ...(deliveryAvailable(doc)
          ? [elements.button("billing-delivery", "Deliver in portal", { value: { id } })]
          : []),
      ]),
      blocks.header("Document preview"),
      blocks.code({ code: preview }),
    ],
  };
}
