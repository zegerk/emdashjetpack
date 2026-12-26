import { transactions as crmTransactions } from "../transactions.js";
import { safeParseCrm } from "../../../shared/src/crm-validation.js";
import { blocks, elements, contextResponse } from "./block-kit.js";
import type { BlockResponse } from "@emdash-cms/blocks/server";
import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";

import {
  standaloneTransactionFields,
  standaloneTransactionFilter,
} from "../../../shared/src/crm-billing.js";
import type { CrmAdminAction } from "../../../shared/src/crm-contacts.js";
import { sha256Hex } from "../../../shared/src/crypto.js";
import { billingToday, MAX_DOCUMENT_TOTAL } from "../billing.js";
import { currencyPrecision, parseAmount } from "../money.js";
import { recipientFor } from "./billing-views.js";
import { feedback } from "./records.js";
import { transactionColumns, transactionForm, transactionRow } from "./transaction-views.js";
import { CRM_ADMIN_ROLE } from "../tasks.js";

const all = { contactId: "", companyId: "" };

export async function transactionAction(
  ctx: PluginContext,
  action: CrmAdminAction,
  user: SandboxedRouteContext["user"],
): Promise<BlockResponse | undefined> {
  const list =
    action.type === "page_load"
      ? action.page === "/transactions"
      : action.type === "block_action" && action.action_id === "transactions-list";
  const create =
    action.type === "form_submit" && action.action_id.startsWith("transactions-record:");
  if (!list && !create) {
    return;
  }
  if (!user || user.role < CRM_ADMIN_ROLE) {
    return contextResponse("Recording transactions requires a CRM administrator.");
  }

  const [, contactId, companyId, extra] =
    action.type === "page_load" ? [] : action.action_id.split(":");
  const scope = safeParseCrm(
    standaloneTransactionFilter,
    create ? { contactId, companyId } : action.type === "block_action" ? action.value : {},
  );
  if (!scope.success || extra !== undefined || (scope.data.contactId && scope.data.companyId)) {
    return contextResponse("Select a contact or a company.");
  }

  const { contactId: contact, companyId: company, cursor } = scope.data;
  const filter = { contactId: contact, companyId: company };
  const recipient = (contact || company) && (await recipientFor(ctx, filter));
  if ((contact || company) && !recipient) {
    return contextResponse("Contact or company unavailable.");
  }

  const transactions = crmTransactions(ctx);
  const view = async (pageCursor?: string): Promise<BlockResponse> => {
    const { items, cursor: next } = await transactions.query({
      where: contact ? { contactId: contact } : company ? { companyId: company } : {},
      orderBy: { occurredOn: "desc" },
      limit: 20,
      ...(pageCursor && { cursor: pageCursor }),
    });
    return {
      blocks: [
        blocks.header("CRM transactions"),
        recipient
          ? blocks.fields([{ label: "Account", value: recipient.name }])
          : blocks.context("Choose a contact or company to record a transaction."),
        blocks.actions(
          recipient
            ? [
                elements.button("transactions-list", "All transactions", { value: all }),
                elements.button(contact ? "open" : "company-open", "Back to record", {
                  value: { id: contact || company },
                }),
              ]
            : [
                elements.button("list", "Choose a contact"),
                elements.button("company-list", "Choose a company"),
              ],
        ),
        ...(recipient ? [transactionForm(`transactions-record:${contact}:${company}`)] : []),
        blocks.table({
          pageActionId: "transactions-list",
          columns: [
            { key: "recipient", label: "Account" },
            ...transactionColumns,
            { key: "description", label: "Description" },
            { key: "details", label: "Import details", format: "element" },
          ],
          rows: items.map(({ data }) => ({
            ...transactionRow(data, data),
            recipient: data.recipient,
            description: data.description,
            ...(data.wordpress && {
              details: elements.button("wordpress-transaction-details", "WordPress details", {
                value: { id: data.id },
              }),
            }),
          })),
          emptyText: "No transactions recorded.",
        }),
        ...(pageCursor || next
          ? [
              blocks.actions([
                ...(pageCursor
                  ? [elements.button("transactions-list", "First page", { value: filter })]
                  : []),
                ...(next
                  ? [
                      elements.button("transactions-list", "Next page", {
                        value: { ...filter, cursor: next },
                      }),
                    ]
                  : []),
              ]),
            ]
          : []),
      ],
    };
  };
  if (!create) {
    return view(cursor);
  }

  const input = safeParseCrm(standaloneTransactionFields, action.values);
  if (!recipient || !input.success || input.data.occurredOn > billingToday()) {
    return feedback(
      await view(),
      "error",
      "Check the account, transaction reference, date, and amount.",
    );
  }
  const { kind, currency, reference, description, occurredOn } = input.data;
  const precision = currencyPrecision(currency);
  const amount =
    precision === undefined
      ? undefined
      : parseAmount(input.data.amount, precision, MAX_DOCUMENT_TOTAL);
  if (!amount || precision === undefined) {
    return feedback(
      await view(),
      "error",
      "Enter a positive amount and a supported currency code.",
    );
  }

  const id = (await sha256Hex(JSON.stringify([contact, company, kind, reference]))).slice(0, 32);
  const saved = await transactions.compareAndSet(id, null, {
    id,
    ...filter,
    kind,
    amount,
    currency,
    precision,
    reference,
    description,
    occurredOn,
    recipient: recipient.name,
    staffId: user.id,
    recordedAt: new Date().toISOString(),
  });
  if (saved.applied) {
    return feedback(await view(), "success", "Transaction recorded.");
  }
  const prior = await transactions.get(id);
  if (
    prior?.amount === amount &&
    prior.currency === currency &&
    prior.occurredOn === occurredOn &&
    prior.description === description
  ) {
    return feedback(await view(), "success", "Transaction already recorded.");
  }
  return feedback(
    await view(),
    "error",
    "That reference is already recorded with different details.",
  );
}
