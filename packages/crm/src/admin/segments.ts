import { commerceOrders } from "../commerce.js";
import { validatedStorage } from "../../../shared/src/validated-storage.js";
import { withContactParse, safeParseCrm } from "../../../shared/src/crm-validation.js";
import { blocks, elements, buttonRow } from "./block-kit.js";
import type { BlockResponse } from "@emdash-cms/blocks/server";
import type { PluginContext } from "emdash/plugin";

import { CrmContactRecordSchema } from "../../../shared/src/crm-contacts.js";
import type { CrmAdminAction } from "../../../shared/src/crm-contacts.js";
import { generateRandomToken } from "../../../shared/src/crypto.js";
import {
  crmSegmentFields,
  crmSegmentEditor,
  crmRecordId,
  crmCursor,
  crmSelection,
} from "../../../shared/src/crm-workspace.js";
import type { CrmSegment } from "../../../shared/src/crm-workspace.js";
import { contacts, stageOptions } from "../contacts.js";
import { companies } from "./companies.js";
import { companyContacts, companyContactKey, contactsForCompany } from "../company-contacts.js";
import { feedback, recordEdit } from "./records.js";

const PAGE_SIZE = 12;
const segmentList = () => buttonRow("segment-list", "All segments");

const segmentSchema = withContactParse(crmSegmentFields);

function segments(ctx: PluginContext) {
  return validatedStorage(ctx.storage.segments, segmentSchema);
}

async function listSegments(ctx: PluginContext, cursor?: string): Promise<BlockResponse> {
  const { items, cursor: next } = await segments(ctx).query({
    orderBy: { name: "asc" },
    limit: PAGE_SIZE,
    ...(cursor && { cursor }),
  });
  return {
    blocks: [
      blocks.header("CRM segments"),
      buttonRow("segment-new", "Add segment", { style: "primary" }),
      ...items.map(({ id, data }) =>
        blocks.section(data.name, {
          accessory: elements.button("segment-open", "View segment", { value: { id } }),
        }),
      ),
      ...(items.length ? [] : [blocks.context("No saved segments.")]),
      ...(next ? [buttonRow("segment-list", "Next page", { value: next })] : []),
    ],
  };
}

function segmentForm(actionId: string, segment?: CrmSegment, companyName?: string) {
  return blocks.form({
    blockId: actionId,
    fields: [
      elements.textInput("name", "Segment name", { initialValue: segment?.name ?? "" }),
      elements.select(
        "mode",
        "Match",
        [
          { value: "all", label: "All conditions" },
          { value: "any", label: "Any condition" },
        ],
        { initialValue: segment?.mode ?? "all" },
      ),
      elements.select("stage", "Stage", [{ value: "", label: "Any stage" }, ...stageOptions], {
        initialValue: segment?.stage ?? "",
      }),
      ...(companyName
        ? [
            elements.toggle("companyOnly", `Company is ${companyName}`, {
              initialValue: true,
            }),
          ]
        : []),
      elements.textInput("tag", "Has tag", { initialValue: segment?.tag ?? "" }),
      elements.textInput("email", "Email starts with", { initialValue: segment?.email ?? "" }),
      elements.select(
        "orders",
        "DashCommerce order history",
        [
          { value: "", label: "Any" },
          { value: "yes", label: "Has synced orders" },
          { value: "no", label: "Has no synced orders" },
        ],
        { initialValue: segment?.orders ?? "" },
      ),
    ],
    submit: { actionId, label: "Save segment" },
  });
}

async function newSegment(ctx: PluginContext, companyId?: string): Promise<BlockResponse> {
  const company = companyId ? await companies(ctx).get(companyId) : null;
  return {
    blocks: [
      segmentList(),
      blocks.header("Add segment"),
      segmentForm(
        company ? `segment-create:${companyId}` : "segment-create",
        undefined,
        company?.name,
      ),
    ],
  };
}

async function showSegment(
  ctx: PluginContext,
  id: string,
  cursor?: string,
): Promise<BlockResponse> {
  const saved = await segments(ctx).getVersioned(id);
  if (!saved) {
    return feedback(await listSegments(ctx), "error", "Segment unavailable.");
  }
  const rule = saved.value;
  const company = rule.companyId ? await companies(ctx).get(rule.companyId) : null;
  const companyOnly = rule.mode === "all" && rule.companyId;
  const { items, cursor: next } = companyOnly
    ? await contactsForCompany(ctx, companyOnly, PAGE_SIZE, cursor)
    : await contacts(ctx).query({
        ...(rule.mode === "all" && {
          where: {
            ...(rule.stage && { stage: rule.stage }),
            ...(rule.email && { email: { startsWith: rule.email } }),
          },
        }),
        orderBy: { email: "asc" },
        limit: PAGE_SIZE,
        ...(cursor && { cursor }),
      });
  const matches = await Promise.all(
    items.map(async ({ id: contactId, data }) => {
      const contact = CrmContactRecordSchema.parse(data);
      const conditions: Array<boolean> = [];
      if (rule.stage) {
        conditions.push(contact.stage === rule.stage);
      }
      if (rule.companyId) {
        conditions.push(
          Boolean(companyOnly) ||
            contact.companyId === rule.companyId ||
            (await companyContacts(ctx).exists(companyContactKey(contactId, rule.companyId))),
        );
      }
      if (rule.email) {
        conditions.push(contact.email.startsWith(rule.email));
      }
      if (rule.tag) {
        conditions.push(contact.tags.some((tag) => tag.toLowerCase() === rule.tag.toLowerCase()));
      }
      const matchesCondition =
        rule.mode === "all" ? conditions.every(Boolean) : conditions.some(Boolean);
      if (rule.orders && (conditions.length === 0 || matchesCondition === (rule.mode === "all"))) {
        const orders = await commerceOrders(ctx).count({ contactId });
        return Boolean(orders) === (rule.orders === "yes") ? { contactId, contact } : undefined;
      }
      return matchesCondition ? { contactId, contact } : undefined;
    }),
  );
  const rows = matches.flatMap((match) =>
    match
      ? [
          blocks.section(
            `${match.contact.name ? `${match.contact.name} · ` : ""}${match.contact.email}`,
            {
              accessory: elements.button("open", "View contact", {
                value: { id: match.contactId },
              }),
            },
          ),
        ]
      : [],
  );
  return {
    blocks: [
      segmentList(),
      blocks.header(rule.name),
      segmentForm(`segment-save:${id}:${saved.revision}`, rule, company?.name),
      blocks.header("Matching contacts"),
      ...rows,
      ...(rows.length
        ? []
        : [
            blocks.context(
              next || cursor ? "No matches on this page." : "No contacts match this segment.",
            ),
          ]),
      ...(next
        ? [
            buttonRow("segment-open", "Scan next contacts", {
              value: { id, cursor: next },
            }),
          ]
        : []),
    ],
  };
}

export async function segmentAction(
  ctx: PluginContext,
  action: CrmAdminAction,
): Promise<BlockResponse | undefined> {
  if (action.type === "page_load") {
    if (action.page === "/segments") {
      return listSegments(ctx);
    }
    return;
  }
  if (!action.action_id.startsWith("segment-")) {
    return;
  }
  if (action.type === "block_action") {
    if (action.action_id === "segment-new") {
      const selected = safeParseCrm(crmSelection, action.value);
      return newSegment(ctx, selected.success ? selected.data.id : undefined);
    }
    if (action.action_id === "segment-open") {
      const selected = safeParseCrm(crmSelection, action.value);
      if (selected.success) {
        return showSegment(ctx, selected.data.id, selected.data.cursor);
      }
      return listSegments(ctx);
    }
    const cursor = safeParseCrm(crmCursor, action.value);
    return listSegments(ctx, cursor.success ? cursor.data : undefined);
  }
  const edit = recordEdit(action.action_id, "segment-save");
  const createCompany = action.action_id.startsWith("segment-create:")
    ? safeParseCrm(crmRecordId, action.action_id.slice("segment-create:".length))
    : undefined;
  if (!edit && action.action_id !== "segment-create" && !createCompany?.success) {
    return;
  }
  const id = edit?.id ?? generateRandomToken(16);
  const previous = edit ? await segments(ctx).get(id) : null;
  const companyId = previous?.companyId || (createCompany?.success ? createCompany.data : "");
  const includedCompanyId = action.values.companyOnly === true ? companyId : "";
  const parsed = safeParseCrm(crmSegmentEditor, { ...action.values, companyId: includedCompanyId });
  if (!parsed.success || (includedCompanyId && !(await companies(ctx).exists(includedCompanyId)))) {
    return feedback(
      edit ? await showSegment(ctx, id) : await newSegment(ctx, companyId),
      "error",
      "Enter a segment name and at least one valid condition.",
    );
  }
  const saved = await segments(ctx).compareAndSet(id, edit?.revision ?? null, parsed.data);
  return feedback(
    await showSegment(ctx, id),
    saved.applied ? "success" : "error",
    saved.applied ? "Segment saved." : "The segment changed. Review it and try again.",
  );
}
