import { safeParseCrm } from "../../../shared/src/crm-validation.js";
import { blocks, elements, buttonRow, contextResponse } from "./block-kit.js";
import type { Block, BlockResponse } from "@emdash-cms/blocks/server";
import type { PluginContext } from "emdash/plugin";

import {
  crmCompanyAssignment,
  crmCompanyFields,
  crmCompanyPicker,
  crmCompanySearch,
  crmSelection,
} from "../../../shared/src/crm-workspace.js";
import type { CrmCompany, CrmCompanySearch } from "../../../shared/src/crm-workspace.js";
import { CrmContactRecordSchema } from "../../../shared/src/crm-contacts.js";
import type { CrmAdminAction } from "../../../shared/src/crm-contacts.js";
import { generateRandomToken } from "../../../shared/src/crypto.js";
import { companyPortalGrants, contacts } from "../contacts.js";
import { companies, companyContacts, contactsForCompany } from "../company-contacts.js";
import { feedback, recordEdit, staffFilesLink } from "./records.js";

export { companies };

const defaultSearch = { search: "" };

async function companyPage(
  ctx: PluginContext,
  search: CrmCompanySearch,
  contact?: {
    id: string;
    revision: string;
    companyId?: string | undefined;
    portalCompanyIds?: Array<string> | undefined;
  },
) {
  const { items, cursor } = await companies(ctx).query({
    where: search.search ? { sortName: { startsWith: search.search } } : {},
    orderBy: { sortName: "asc" },
    limit: 12,
    ...(search.cursor && { cursor: search.cursor }),
  });
  const portal = contact?.portalCompanyIds !== undefined;
  const action = portal ? "portal-company-picker" : contact ? "company-picker" : "company-list";
  const searchAction = contact
    ? `${portal ? "portal-company-find" : "company-find"}:${contact.id}`
    : "company-find";
  const heading = portal
    ? "Company portal access"
    : contact
      ? "Assign primary company"
      : "CRM companies";
  const response: Array<Block> = [
    blocks.header(heading),
    contact
      ? blocks.actions([
          elements.button("open", "Back to contact", { value: { id: contact.id } }),
          ...(!portal && contact.companyId
            ? [
                elements.button("company-assign", "Remove primary company", {
                  value: { id: contact.id, revision: contact.revision, companyId: "" },
                }),
              ]
            : []),
        ])
      : buttonRow("company-new", "Add company", { style: "primary" }),
    blocks.form({
      blockId: searchAction,
      fields: [
        elements.textInput("search", "Company name starts with", { initialValue: search.search }),
      ],
      submit: { actionId: searchAction, label: "Find companies" },
    }),
    ...items.map(({ id, data }) => {
      const name = data.email ? `${data.name} · ${data.email}` : data.name;
      if (!contact) {
        return blocks.section(name, {
          accessory: elements.button("company-open", "View company", { value: { id } }),
        });
      }
      const value = { id: contact.id, revision: contact.revision, companyId: id };
      if (!portal) {
        return blocks.section(name, {
          accessory: elements.button("company-assign", "Assign", { value }),
        });
      }
      const hasAccess = contact.portalCompanyIds?.includes(id);
      return blocks.section(name, {
        accessory: hasAccess
          ? elements.button("portal-company-unlink", "Revoke access", {
              value: { ...value, ...search },
            })
          : elements.button("portal-company-link", "Grant access", {
              value: { ...value, ...search },
              confirm: {
                title: "Grant company portal access?",
                text: "This subscriber can view and download the company’s issued billing documents, respond to company quotes, and pay company invoices.",
                confirm: "Grant access",
                deny: "Cancel",
              },
            }),
      });
    }),
    ...(items.length ? [] : [blocks.context("No companies found.")]),
  ];
  if (cursor) {
    response.push(
      buttonRow(action, "Next page", {
        value: { ...(contact && { id: contact.id }), search: search.search, cursor },
      }),
    );
  }
  return { blocks: response };
}

function companyForm(actionId: string, data?: CrmCompany) {
  return blocks.form({
    blockId: actionId,
    fields: [
      elements.textInput("name", "Company name", { initialValue: data?.name ?? "" }),
      elements.textInput("email", "Company email", { initialValue: data?.email ?? "" }),
      elements.textInput("phone", "Phone", { initialValue: data?.phone ?? "" }),
      elements.textInput("notes", "Notes", { initialValue: data?.notes ?? "", multiline: true }),
    ],
    submit: { label: data ? "Save company" : "Create company", actionId },
  });
}

function newCompany(): BlockResponse {
  return {
    blocks: [
      buttonRow("company-list", "All companies"),
      blocks.header("Add company"),
      companyForm("company-create"),
    ],
  };
}

async function showCompany(
  ctx: PluginContext,
  id: string,
  cursor?: string,
  staffBase?: string,
): Promise<BlockResponse> {
  const saved = await companies(ctx).getVersioned(id);
  if (!saved) {
    return feedback(await companyPage(ctx, defaultSearch), "error", "Company unavailable.");
  }
  const people = await contactsForCompany(ctx, id, 12, cursor);
  const source = saved.value.wordpress;
  return {
    blocks: [
      buttonRow("company-list", "All companies"),
      blocks.header(saved.value.name),
      blocks.fields([
        { label: "Company ID", value: id },
        ...(source
          ? [
              { label: "WordPress company ID", value: source.id },
              ...(source.status ? [{ label: "WordPress status", value: source.status }] : []),
              ...(source.address ? [{ label: "Address", value: source.address }] : []),
              ...(source.secondaryAddress
                ? [{ label: "Secondary address", value: source.secondaryAddress }]
                : []),
            ]
          : []),
      ]),
      companyForm(`company-save:${id}:${saved.revision}`, saved.value),
      blocks.actions([
        elements.button("task-list", "Company tasks", { value: { companyId: id } }),
        elements.button("billing-list", "Billing documents", { value: { companyId: id } }),
        elements.button("transactions-list", "Transactions", { value: { companyId: id } }),
        ...staffFilesLink(staffBase, "company", id),
        elements.button("segment-new", "Create company segment", { value: { id } }),
      ]),
      blocks.header("Contacts"),
      ...people.items.map(({ id: contactId, data }) => {
        const contact = CrmContactRecordSchema.parse(data);
        const name = contact.name || contact.email;
        return blocks.section(
          companyPortalGrants(contact).includes(id) ? `${name} · Company portal access` : name,
          {
            accessory: elements.button("open", "View contact", { value: { id: contactId } }),
          },
        );
      }),
      ...(people.items.length ? [] : [blocks.context("No contacts linked to this company.")]),
      ...(people.cursor
        ? [
            buttonRow("company-open", "Next contacts", {
              value: { id, cursor: people.cursor },
            }),
          ]
        : []),
    ],
  };
}

async function contactCompanies(ctx: PluginContext, value: unknown): Promise<BlockResponse> {
  const selection = safeParseCrm(crmSelection, value);
  if (!selection.success) {
    return contextResponse("Select a contact first.");
  }
  const { id, cursor } = selection.data;
  const contact = CrmContactRecordSchema.safeParse(await contacts(ctx).get(id));
  if (!contact.success) {
    return contextResponse("Contact unavailable.");
  }
  const { items, cursor: next } = await companyContacts(ctx).query({
    where: { contactId: id },
    orderBy: { companyId: "asc" },
    limit: 12,
    ...(cursor && { cursor }),
  });
  const primary = contact.data.companyId;
  const companyIds = [
    ...new Set([
      ...(primary && !cursor ? [primary] : []),
      ...items
        .map(({ data }) => data.companyId)
        .filter((companyId) => !cursor || companyId !== primary),
    ]),
  ];
  const records = await companies(ctx).getMany(companyIds);
  return {
    blocks: [
      blocks.header("Company relationships"),
      buttonRow("open", "Back to contact", { value: { id } }),
      ...companyIds.flatMap((companyId) => {
        const company = records.get(companyId);
        return company
          ? [
              blocks.section(company.name, {
                accessory: elements.button("company-open", "View company", {
                  value: { id: companyId },
                }),
              }),
            ]
          : [];
      }),
      ...(records.size ? [] : [blocks.context("No company relationships found.")]),
      ...(next
        ? [
            buttonRow("company-contact-links", "Next page", {
              value: { id, cursor: next },
            }),
          ]
        : []),
    ],
  };
}

export async function pickCompany(
  ctx: PluginContext,
  value: unknown,
  portal = false,
): Promise<BlockResponse> {
  const parsed = safeParseCrm(crmCompanyPicker, value);
  if (!parsed.success) {
    return contextResponse("Select a contact first.");
  }
  const { id, ...search } = parsed.data;
  const stored = await contacts(ctx).getVersioned(id);
  if (!stored) {
    return contextResponse("Contact unavailable.");
  }
  const contact = CrmContactRecordSchema.parse(stored.value);
  return companyPage(ctx, search, {
    id,
    revision: stored.revision,
    companyId: contact.companyId,
    ...(portal && { portalCompanyIds: companyPortalGrants(contact) }),
  });
}

export async function assignCompany(ctx: PluginContext, value: unknown) {
  const parsed = safeParseCrm(crmCompanyAssignment, value);
  if (!parsed.success) {
    return;
  }
  const { id, revision, companyId } = parsed.data;
  if (companyId && !(await companies(ctx).exists(companyId))) {
    return { id, applied: false, message: "Company unavailable." };
  }
  const collection = contacts(ctx);
  const current = await collection.getVersioned(id);
  if (current?.revision === revision) {
    const contact = CrmContactRecordSchema.parse(current.value);
    const saved = await collection.compareAndSet(id, revision, {
      ...contact,
      companyId: companyId || undefined,
      updatedAt: new Date().toISOString(),
    });
    if (saved.applied) {
      return {
        id,
        applied: true,
        message: companyId ? "Primary company assigned." : "Primary company removed.",
      };
    }
  }
  return { id, applied: false, message: "The contact changed. Try assigning its company again." };
}

export async function companyAction(
  ctx: PluginContext,
  action: CrmAdminAction,
  staffBase?: string,
): Promise<BlockResponse | undefined> {
  if (action.type === "page_load") {
    if (action.page === "/companies") {
      return companyPage(ctx, defaultSearch);
    }
    return;
  }
  if (!action.action_id.startsWith("company-")) {
    return;
  }
  if (action.type === "block_action") {
    if (action.action_id === "company-new") {
      return newCompany();
    }
    if (action.action_id === "company-picker") {
      return pickCompany(ctx, action.value);
    }
    if (action.action_id === "company-contact-links") {
      return contactCompanies(ctx, action.value);
    }
    if (action.action_id === "company-open") {
      const selected = safeParseCrm(crmSelection, action.value);
      if (selected.success) {
        return showCompany(ctx, selected.data.id, selected.data.cursor, staffBase);
      }
    }
    const filters = safeParseCrm(crmCompanySearch, action.value);
    return companyPage(ctx, filters.success ? filters.data : defaultSearch);
  }
  if (action.action_id.startsWith("company-find:")) {
    return pickCompany(ctx, {
      ...action.values,
      id: action.action_id.slice("company-find:".length),
    });
  }
  if (action.action_id === "company-find") {
    const filters = safeParseCrm(crmCompanySearch, action.values);
    return companyPage(ctx, filters.success ? { search: filters.data.search } : defaultSearch);
  }
  const edit = recordEdit(action.action_id, "company-save");
  if (!edit && action.action_id !== "company-create") {
    return;
  }
  const parsed = safeParseCrm(crmCompanyFields, action.values);
  const id = edit?.id ?? generateRandomToken(16);
  if (!parsed.success) {
    return feedback(
      edit ? await showCompany(ctx, id, undefined, staffBase) : newCompany(),
      "error",
      "Check the company name and email.",
    );
  }
  const collection = companies(ctx);
  const previous = edit ? await collection.getVersioned(id) : undefined;
  const saved = await collection.compareAndSet(id, edit?.revision ?? null, {
    ...(previous?.value.wordpress && { wordpress: previous.value.wordpress }),
    ...parsed.data,
    sortName: parsed.data.name.toLowerCase(),
  });
  return feedback(
    await showCompany(ctx, id, undefined, staffBase),
    saved.applied ? "success" : "error",
    saved.applied ? "Company saved." : "The company changed. Review it and try again.",
  );
}
