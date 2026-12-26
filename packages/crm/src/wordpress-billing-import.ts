import {
  check as valCheck,
  object as valObject,
  optional as valOptional,
  pipe as valPipe,
  crmInputMap,
  crmArrayLimit,
  crmPicklist,
  crmPattern,
  crmMinLength,
  crmRequiredText,
  crmNormalizedEmail,
  crmText as text,
  crmUnknown,
  safeParseCrm,
} from "../../shared/src/crm-validation.js";
import type { CrmInputMap, InferOutput } from "../../shared/src/crm-validation.js";
import { transactions as crmTransactions } from "./transactions.js";
import { blocks, elements, contextResponse } from "./admin/block-kit.js";
import type { BlockResponse } from "@emdash-cms/blocks/server";
import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";
import {
  billingCurrencyCode,
  billingDraftFields,
  billingEntryFields,
  billingKinds,
} from "../../shared/src/crm-billing.js";
import type { BillingDocument } from "../../shared/src/crm-billing.js";
import type { CrmAdminAction } from "../../shared/src/crm-contacts.js";
import { crmDate } from "../../shared/src/crm-workspace.js";
import { documents, MAX_DOCUMENT_TOTAL, MAX_ENTRIES, MAX_LINES } from "./billing.js";
import { contactByEmail, contacts } from "./contacts.js";
import { currencyPrecision } from "./money.js";
import { CRM_ADMIN_ROLE } from "./tasks.js";
import { recipientFor } from "./admin/billing-views.js";
import { feedback } from "./admin/records.js";
import {
  importCompanyRecord,
  resolveWordPressCompany,
  WordPressImportProblem,
  wordpressId,
  wordpressRecordId,
} from "./wordpress-companies.js";

import { importBillingDetail } from "./wordpress-billing-details.js";

const page = "/wordpress-billing";
const actionId = "wordpress-billing-import";
const amount = valPipe(text(24), crmPattern(/^\d+(?:\.\d+)?$/));
const money = valObject({
  subtotal: amount,
  tax: amount,
  total: amount,
  discount: valOptional(amount, "0"),
  shipping: valOptional(amount, "0"),
});
const owner = {
  id: wordpressId,
  contactEmail: valOptional(crmNormalizedEmail),
  company: valOptional(wordpressId),
  name: valOptional(text(240)),
  currency: billingCurrencyCode,
};
const entry = valObject({
  ...billingEntryFields.entries,
  id: wordpressId,
  reference: crmRequiredText(128),
  amount,
  description: valOptional(text(600), ""),
  currency: billingCurrencyCode,
  status: crmPicklist([
    "Succeeded",
    "Completed",
    "Failed",
    "Refunded",
    "Processing",
    "Pending",
    "Hold",
    "Cancelled",
  ]),
});
const line = valObject({
  id: wordpressId,
  description: crmRequiredText(600),
  quantity: valOptional(amount),
  price: amount,
  amounts: money,
});
const sourceDocument = valPipe(
  valObject({
    ...billingDraftFields.entries,
    ...owner,
    date: crmDate,
    updatedOn: valOptional(crmDate),
    kind: billingKinds,
    terms: valOptional(text(8192), ""),
    reference: crmRequiredText(128),
    status: crmPicklist(["draft", "issued", "accepted", "void", "paid", "overdue"]),
    decidedOn: valOptional(crmDate),
    totals: money,
    lines: crmArrayLimit(line, MAX_LINES),
    entries: valOptional(crmArrayLimit(entry, MAX_ENTRIES), []),
  }),
  valCheck(({ kind, status, entries, decidedOn }) =>
    kind === "quote"
      ? ["draft", "issued", "accepted"].includes(status) &&
        entries.length === 0 &&
        (status === "accepted") === Boolean(decidedOn)
      : status !== "accepted" && !decidedOn,
  ),
);
const standalone = valObject({ ...owner, ...entry.entries });
const exportIssue = valObject({ id: wordpressId, error: text(220) });
const batch = valObject({
  source: crmRequiredText(240),
  records: valPipe(crmArrayLimit(crmUnknown, 10), crmMinLength<Array<unknown>>(1)),
});

function view() {
  return {
    blocks: [
      blocks.header("Import WordPress CRM"),
      blocks.form({
        blockId: actionId,
        fields: [
          elements.textInput("batch", "Jetpack CRM export batch", { multiline: true }),
          elements.textInput("companies", "Company ID mapping (optional JSON)", {
            multiline: true,
          }),
        ],
        submit: { actionId, label: "Import records" },
      }),
    ],
  };
}
function parseJson(input: unknown) {
  if (typeof input !== "string") {
    return;
  }
  try {
    return JSON.parse(input) as unknown;
  } catch {
    return;
  }
}
function minorUnits(input: string, precision: number) {
  const [whole, fraction = ""] = input.split(".");
  const significant = fraction.replace(/0+$/, "");
  const units = Number(whole + significant.padEnd(precision, "0"));
  if (
    significant.length > precision ||
    !Number.isSafeInteger(units) ||
    units > MAX_DOCUMENT_TOTAL
  ) {
    throw new WordPressImportProblem("Amount does not fit its currency.");
  }
  return units;
}
function asEntry(value: InferOutput<typeof entry>, currency: string, precision: number) {
  if (value.currency !== currency) {
    throw new WordPressImportProblem("A transaction has a different currency from its invoice.");
  }
  const { id, kind, amount, reference, occurredOn, description, status } = value;
  return {
    id,
    kind,
    amount: minorUnits(amount, precision),
    reference,
    occurredOn,
    recordedAt: occurredOn + "T00:00:00.000Z",
    description,
    sourceStatus: status,
  };
}
async function importRecord(
  ctx: PluginContext,
  userId: string,
  source: string,
  value: unknown,
  mapping: CrmInputMap,
) {
  const problem = safeParseCrm(exportIssue, value);
  if (problem.success) {
    throw new WordPressImportProblem(`WordPress record ${problem.data.id}. ${problem.data.error}`);
  }
  const detail = await importBillingDetail(ctx, source, value);
  if (detail !== undefined) {
    return detail;
  }
  const companyImport = await importCompanyRecord(ctx, source, value, mapping);
  if (companyImport !== undefined) {
    return companyImport;
  }
  const parsed = safeParseCrm(sourceDocument, value);
  const transaction = safeParseCrm(standalone, value);
  const record = parsed.success ? parsed.data : transaction.success ? transaction.data : undefined;
  if (!record) {
    throw new WordPressImportProblem("Invalid export record or unsupported limits.");
  }
  const { kind, id: sourceId, currency, company, contactEmail } = record;
  const id = await wordpressRecordId(source, parsed.success ? kind : "transaction", sourceId);
  const transactions = crmTransactions(ctx);
  const collection = documents(ctx);
  if (await (parsed.success ? collection : transactions).exists(id)) {
    return false;
  }
  const precision = currencyPrecision(currency);
  if (precision === undefined) {
    throw new WordPressImportProblem("Unsupported currency.");
  }
  const contactId = contactEmail ? (await contactByEmail(contacts(ctx), contactEmail))?.id : "";
  if (company && contactEmail) {
    throw new WordPressImportProblem("Choose a company or contact as the billing recipient.");
  }
  const companyId = company ? await resolveWordPressCompany(ctx, source, company, mapping) : "";
  const scope = { contactId: contactId || "", companyId: companyId || "" };
  const linked = await recipientFor(ctx, scope);
  if ((company && !linked) || (contactEmail && linked?.email !== contactEmail)) {
    throw new WordPressImportProblem("Import or map the billing recipient first.");
  }
  const recipient = {
    name: record.name || linked?.name || "Unassigned",
    email: linked?.email || "",
  };
  if (!parsed.success && transaction.success) {
    const entry = asEntry(transaction.data, currency, precision);
    return (
      await transactions.compareAndSet(id, null, {
        ...entry,
        ...scope,
        id,
        currency,
        precision,
        recipient: recipient.name,
        staffId: userId,
        wordpress: { source, id: sourceId },
      })
    ).applied;
  }
  if (!parsed.success) {
    return false;
  }
  const row = parsed.data;
  const units = (value: string) => minorUnits(value, precision);
  const totals = {
    subtotal: units(row.totals.subtotal),
    tax: units(row.totals.tax),
    total: units(row.totals.total),
    discount: units(row.totals.discount),
    shipping: units(row.totals.shipping),
  };
  const lines = row.lines.map(({ id, description, quantity, price, amounts }) => ({
    id,
    description,
    quantityMillis: minorUnits(quantity ?? "1", 3),
    unitPrice: units(price),
    taxBps: 0,
    recordedAmounts: {
      subtotal: units(amounts.subtotal),
      tax: units(amounts.tax),
      total: units(amounts.total),
    },
  }));
  if (!lines.length && row.kind === "quote") {
    lines.push({
      id: "quoted-value",
      description: row.title,
      quantityMillis: 1000,
      unitPrice: totals.total,
      taxBps: 0,
      recordedAmounts: totals,
    });
  }
  if (
    new Set(lines.map(({ id }) => id)).size !== lines.length ||
    new Set(row.entries.map(({ id }) => id)).size !== row.entries.length
  ) {
    throw new WordPressImportProblem("Duplicate line or transaction ID.");
  }
  const at = row.date + "T00:00:00.000Z";
  const base = {
    ...scope,
    title: row.title,
    issuer: row.issuer,
    issuerDetails: row.issuerDetails,
    recipientAddress: row.recipientAddress,
    dueOn: row.dueOn,
    terms: row.terms,
    currency,
    precision,
    recipient,
    lines,
    updatedAt: row.updatedOn ? row.updatedOn + "T00:00:00.000Z" : at,
    ...(row.status !== "draft" && { issuedAt: at }),
    wordpress: { source, id: sourceId, reference: row.reference, status: row.status, totals },
  };
  const doc: BillingDocument =
    row.kind === "quote"
      ? {
          ...base,
          kind: "quote",
          status: row.status === "accepted" || row.status === "draft" ? row.status : "issued",
          ...(row.decidedOn && { decidedAt: row.decidedOn + "T00:00:00.000Z" }),
        }
      : {
          ...base,
          kind: "invoice",
          status: row.status === "draft" || row.status === "void" ? row.status : "issued",
          entries: row.entries.map((entry) => asEntry(entry, currency, precision)),
        };
  return (await collection.compareAndSet(id, null, doc)).applied;
}
export async function wordpressBillingAction(
  ctx: PluginContext,
  action: CrmAdminAction,
  user: SandboxedRouteContext["user"],
): Promise<BlockResponse | undefined> {
  if (action.type === "page_load" && action.page === page) {
    return view();
  }
  if (action.type !== "form_submit" || action.action_id !== actionId) {
    return;
  }
  if (!user || user.role < CRM_ADMIN_ROLE) {
    return contextResponse("Importing WordPress records requires a CRM administrator.");
  }
  const parsed = safeParseCrm(batch, parseJson(action.values.batch));
  const companies = safeParseCrm(crmInputMap, parseJson(action.values.companies || "{}"));
  if (!parsed.success || !companies.success) {
    return feedback(view(), "error", "Paste a valid export batch and company mapping.");
  }
  let imported = 0;
  let skipped = 0;
  const issues: Array<string> = [];
  for (const [index, record] of parsed.data.records.entries()) {
    try {
      if (await importRecord(ctx, user.id, parsed.data.source, record, companies.data)) {
        imported++;
      } else {
        skipped++;
      }
    } catch (error) {
      const message =
        error &&
        typeof error === "object" &&
        "name" in error &&
        error.name === "WordPressImportProblem" &&
        "message" in error &&
        typeof error.message === "string"
          ? error.message
          : "";
      issues.push(`Record ${index + 1}. ${message || "Import failed. Retry this batch."}`);
    }
  }
  const result = feedback(
    view(),
    issues.length ? "error" : "success",
    `Imported ${imported}. Already imported ${skipped}.`,
  );
  return { ...result, blocks: [...result.blocks, ...issues.map((issue) => blocks.context(issue))] };
}
