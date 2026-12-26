import {
  object as valObject,
  optional as valOptional,
  withContactParse,
  crmPicklist,
  crmRequiredText,
  crmLimitedString,
  crmRegex,
  crmText as text,
  safeParseCrm,
} from "../../shared/src/crm-validation.js";
import { validatedStorage } from "../../shared/src/validated-storage.js";
import { transactions as crmTransactions } from "./transactions.js";
import { blocks, elements, contextResponse } from "./admin/block-kit.js";
import type { BlockResponse } from "@emdash-cms/blocks/server";
import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";
import type { CrmAdminAction } from "../../shared/src/crm-contacts.js";
import { crmFileInput } from "../../shared/src/crm-file-request.js";
import { crmCursor, crmRecordId, crmSelection } from "../../shared/src/crm-workspace.js";
import { billingKinds } from "../../shared/src/crm-billing.js";
import { sha256Hex } from "../../shared/src/crypto.js";
import { documents } from "./billing.js";
import { checkFileContent, crmFiles, storeCrmFile } from "./files.js";
import { staffFilesLink } from "./admin/records.js";
import { CRM_ADMIN_ROLE } from "./tasks.js";
import { WordPressImportProblem, wordpressId, wordpressRecordId } from "./wordpress-companies.js";

const target = { id: wordpressId, parentId: wordpressId };
const field = valObject({
  ...target,
  parentKind: crmPicklist(["quote", "invoice", "transaction"]),
  transaction: valOptional(wordpressId),
  key: crmRequiredText(100),
  label: text(120),
  fieldType: text(50),
  value: crmLimitedString(2000),
});
const attachment = valObject({
  ...target,
  parentKind: billingKinds,
  asset: crmRegex(/^[a-f0-9]{64}$/),
  ...crmFileInput,
});
const { parentKind: _parentKind, ...billingFieldEntries } = field.entries;
const fieldSchema = withContactParse(valObject({ ...billingFieldEntries, parentId: crmRecordId }));
const fields = (ctx: PluginContext) =>
  validatedStorage(ctx.storage.wordpress_billing_fields, fieldSchema);
const transactions = (ctx: PluginContext) => crmTransactions(ctx);

export async function importBillingDetail(ctx: PluginContext, source: string, input: unknown) {
  if (!input || typeof input !== "object" || !("kind" in input)) {
    return;
  }
  const isFile = input.kind === "billing-attachment";
  if (!isFile && input.kind !== "billing-field") {
    return;
  }
  const parsed = safeParseCrm(isFile ? attachment : field, input);
  if (!parsed.success) {
    throw new WordPressImportProblem("Check the WordPress billing detail.");
  }
  const { parentKind, parentId: wordpressParent } = parsed.data;
  const parentId = await wordpressRecordId(source, parentKind, wordpressParent);
  const document = parentKind === "transaction" ? undefined : await documents(ctx).get(parentId);
  const parent = parentKind === "transaction" ? await transactions(ctx).get(parentId) : document;
  if (!parent?.wordpress) {
    throw new WordPressImportProblem(`Import WordPress ${parentKind} ${wordpressParent} first.`);
  }
  if ("asset" in parsed.data) {
    const { content, asset, title, description } = parsed.data;
    const filename = checkFileContent(parsed.data.filename, content);
    if (!filename) {
      throw new WordPressImportProblem("Choose a valid attachment up to 1 MiB.");
    }
    const id = (
      await sha256Hex(JSON.stringify(["wordpress-attachment", parentId, asset, content]))
    ).slice(0, 32);
    return storeCrmFile(
      ctx,
      {
        owner: `document:${parentId}`,
        filename,
        title: title || filename,
        description,
        createdAt: new Date().toISOString(),
        visibility: "private",
      },
      content,
      id,
    );
  }
  const { id, key, label, fieldType, value, transaction } = parsed.data;
  if (
    transaction &&
    (document?.kind !== "invoice" || !document.entries.some((entry) => entry.id === transaction))
  ) {
    throw new WordPressImportProblem(
      `Import the invoice with WordPress transaction ${transaction} first.`,
    );
  }
  const keyId = await wordpressRecordId(source, "billing-field", id);
  return (
    await fields(ctx).compareAndSet(keyId, null, {
      id,
      parentId,
      key,
      label,
      fieldType,
      value,
      transaction,
    })
  ).applied;
}

const detailsSelection = valObject({ ...crmSelection.entries, fileCursor: crmCursor });

export async function wordpressDetailsAction(
  ctx: PluginContext,
  action: CrmAdminAction,
  user: SandboxedRouteContext["user"],
  staffBase?: string,
): Promise<BlockResponse | undefined> {
  if (action.type !== "block_action") {
    return;
  }
  const transaction = action.action_id === "wordpress-transaction-details";
  if (!transaction && action.action_id !== "wordpress-document-details") {
    return;
  }
  const selected = safeParseCrm(detailsSelection, action.value);
  if (!selected.success || !user || user.role < CRM_ADMIN_ROLE) {
    return contextResponse("WordPress details unavailable.");
  }
  const { id, cursor, fileCursor } = selected.data;
  const record = await (transaction ? transactions(ctx) : documents(ctx)).get(id);
  if (!record?.wordpress) {
    return contextResponse("WordPress details unavailable.");
  }
  const [custom, files] = await Promise.all([
    fields(ctx).query({ where: { parentId: id }, limit: 12, ...(cursor && { cursor }) }),
    transaction
      ? undefined
      : crmFiles(ctx).query({
          where: { owner: `document:${id}` },
          limit: 12,
          ...(fileCursor && { cursor: fileCursor }),
        }),
  ]);
  const fileBase = staffBase && new URL("../../../jetpack/client/files/", staffBase);
  return {
    blocks: [
      blocks.actions([
        ...staffFilesLink(files?.items.length ? staffBase : undefined, "document", id),
        elements.button(transaction ? "transactions-list" : "billing-open", "Back to record", {
          value: transaction
            ? { contactId: record.contactId, companyId: record.companyId }
            : { id },
        }),
      ]),
      blocks.header("WordPress custom billing fields"),
      ...custom.items.map(({ data }) =>
        blocks.fields([
          {
            label: data.transaction
              ? `Transaction ${data.transaction} · ${data.label}`
              : data.label,
            value: data.value,
          },
          { label: "WordPress field", value: `${data.key} · ${data.fieldType}` },
        ]),
      ),
      ...(custom.items.length ? [] : [blocks.context("No custom fields imported.")]),
      ...(files
        ? [
            blocks.header("WordPress attachments"),

            ...files.items.flatMap(({ id, data }) =>
              data.owner
                ? [
                    blocks.section(
                      data.title,
                      fileBase
                        ? {
                            accessory: elements.link("Download", {
                              kind: "external",
                              url: new URL(
                                data.contentKey ? `${id}?v=${data.contentKey}` : id,
                                fileBase,
                              ).href,
                            }),
                          }
                        : undefined,
                    ),
                  ]
                : [],
            ),
            ...(files.items.length ? [] : [blocks.context("No attachments imported.")]),
          ]
        : []),
      ...(custom.cursor || files?.cursor
        ? [
            blocks.actions([
              ...(custom.cursor
                ? [
                    elements.button(action.action_id, "More fields", {
                      value: { id, cursor: custom.cursor, fileCursor },
                    }),
                  ]
                : []),
              ...(files?.cursor
                ? [
                    elements.button(action.action_id, "More attachments", {
                      value: { id, cursor, fileCursor: files.cursor },
                    }),
                  ]
                : []),
            ]),
          ]
        : []),
    ],
  };
}
