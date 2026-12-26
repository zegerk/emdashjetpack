import type { CrmInputMap } from "../../../shared/src/crm-validation.js";
import { blocks, elements, buttonRow, contextResponse } from "./block-kit.js";
import type { Block, BlockResponse } from "@emdash-cms/blocks/server";
import { CRM_FILE_JSON_BYTES } from "../../../astro/src/crm-file-types.js";
import { wordpressDetailsAction } from "../wordpress-billing-details.js";
import { wordpressBillingAction } from "../wordpress-billing-import.js";
import { pluginRoute } from "emdash/plugin";
import type { PluginContext } from "emdash/plugin";

import {
  CrmActivitySelectionSchema,
  CrmAdminActionSchema,
  CrmContactFieldsSchema,
  CrmContactFilterSchema,
  CrmContactRecordSchema,
} from "../../../shared/src/crm-contacts.js";
import type { CrmContactFilter, CrmContactRecord } from "../../../shared/src/crm-contacts.js";
import { changePortalAccount, portalAccountBlocks } from "./portal-account.js";
import { STAFF_BILLING_PDF_HEADER, staffWorkspaceBase } from "../billing-export.js";
import { billingAction } from "./billing.js";
import { transactionAction } from "./transactions.js";
import { billingDeliveryAction } from "./billing-delivery.js";
import { commerceContactAction } from "./commerce.js";
import { assignCompany, companies, companyAction, pickCompany } from "./companies.js";
import { feedback, staffFilesLink } from "./records.js";
import { segmentAction } from "./segments.js";
import { taskAction } from "./tasks.js";
import { CRM_ADMIN_ROLE } from "../tasks.js";
import {
  contactByEmail,
  contacts,
  createContact,
  newManagedContact,
  stageOptions,
} from "../contacts.js";
import { importWordPressContacts, readWordPressContacts } from "../wordpress-import.js";

const PAGE_SIZE = 15;
const TIMELINE_PAGE_SIZE = 15;

function stageLabel(value: CrmContactRecord["stage"]) {
  return stageOptions.find((stage) => stage.value === value)?.label ?? value;
}

function error(message: string) {
  return { type: "error", message } as const;
}

async function listContacts(
  ctx: PluginContext,
  input: CrmContactFilter = { stage: "", email: "" },
) {
  const { items, cursor } = await contacts(ctx).query({
    where: {
      ...(input.stage && { stage: input.stage }),
      ...(input.email && { email: { startsWith: input.email } }),
    },
    orderBy: { email: "asc" },
    ...(input.cursor && { cursor: input.cursor }),
    limit: PAGE_SIZE,
  });
  const response: Array<Block> = [
    blocks.header("CRM contacts"),
    blocks.actions([
      elements.button("new", "Add contact", { style: "primary" }),
      elements.button("import", "Import WordPress CSV"),
    ]),
    blocks.form({
      blockId: "contact-filters",
      fields: [
        elements.textInput("email", "Email starts with", { initialValue: input.email }),
        elements.select("stage", "Stage", [{ label: "All stages", value: "" }, ...stageOptions], {
          initialValue: input.stage,
        }),
      ],
      submit: { label: "Filter contacts", actionId: "filter" },
    }),
  ];
  for (const { id, data } of items) {
    const contact = CrmContactRecordSchema.parse(data);
    const title = contact.name ? `${contact.name} · ${contact.email}` : contact.email;
    response.push(
      blocks.section(`${title} · ${stageLabel(contact.stage)}`, {
        accessory: elements.button("open", "View contact", { value: { id } }),
      }),
    );
  }
  if (items.length === 0) {
    response.push(blocks.context("No contacts found."));
  }
  const navigation = [];
  if (input.cursor) {
    navigation.push(
      elements.button("page", "First page", { value: { ...input, cursor: undefined } }),
    );
  }
  if (cursor) {
    navigation.push(elements.button("page", "Next page", { value: { ...input, cursor } }));
  }
  if (navigation.length) {
    response.push(blocks.actions(navigation));
  }
  return { blocks: response };
}

function contactForm(id: string, record?: CrmContactRecord) {
  return blocks.form({
    blockId: id,
    fields: [
      elements.textInput("email", "Email", { initialValue: record?.email ?? "" }),
      elements.textInput("name", "Name", { initialValue: record?.name ?? "" }),
      elements.select("stage", "Stage", stageOptions, { initialValue: record?.stage ?? "lead" }),
      elements.textInput("tags", "Tags (separate with |)", {
        initialValue: record?.tags.join(" | ") ?? "",
      }),
      elements.textInput("note", "Add a note", { multiline: true }),
    ],
    submit: { label: record ? "Save contact" : "Create contact", actionId: id },
  });
}

const backToContacts = () => buttonRow("list", "All contacts");

async function showContact(
  ctx: PluginContext,
  id: string,
  before?: number,
  staffBase?: string,
): Promise<BlockResponse> {
  const stored = await contacts(ctx).getVersioned(id);
  if (!stored) {
    return { ...(await listContacts(ctx)), toast: error("This contact could not be found.") };
  }
  const contact = CrmContactRecordSchema.parse(stored.value);
  const company = contact.companyId ? await companies(ctx).get(contact.companyId) : null;
  const end = Math.min(before ?? contact.timeline.length, contact.timeline.length);
  const start = Math.max(0, end - TIMELINE_PAGE_SIZE);
  const eventLabels = {
    created: "Created",
    form_submit: "Form submission",
    stage_change: "Stage change",
    note: "Note",
    newsletter_optin: "Newsletter opt-in",
  };
  return {
    blocks: [
      backToContacts(),
      blocks.header(contact.name?.slice(0, 120) || "Contact details"),
      blocks.context(`Source: ${contact.source || "Unknown"}`),
      contactForm(`save:${id}:${stored.revision}`, contact),
      blocks.actions([
        elements.button("commerce-orders", "DashCommerce orders", { value: { id } }),
        elements.button("task-list", "Contact tasks", { value: { contactId: id } }),
        elements.button("billing-list", "Billing documents", { value: { contactId: id } }),
        elements.button("transactions-list", "Transactions", { value: { contactId: id } }),
        ...staffFilesLink(staffBase, "contact", id),
        elements.button("company-contact-links", "Company relationships", { value: { id } }),
        elements.button(
          "company-picker",
          company ? "Change primary company" : "Assign primary company",
          {
            value: { id },
          },
        ),
        ...(company && contact.companyId
          ? [elements.button("company-open", company.name, { value: { id: contact.companyId } })]
          : []),
      ]),
      ...(await portalAccountBlocks(ctx, contact, { id, revision: stored.revision })),
      blocks.header("Activity"),
      ...contact.timeline
        .slice(start, end)
        .reverse()
        .map(({ at, summary, type }) =>
          blocks.fields([
            { label: eventLabels[type], value: summary },
            { label: "Recorded at (UTC)", value: at },
          ]),
        ),
      ...(contact.timeline.length ? [] : [blocks.context("No activity yet.")]),
      ...(start
        ? [
            buttonRow("open", "Older activity", {
              value: { id, before: start },
            }),
          ]
        : []),
      ...(before === undefined ? [] : [buttonRow("open", "Latest activity", { value: { id } })]),
    ],
  };
}

function newContactPage(): BlockResponse {
  return { blocks: [backToContacts(), blocks.header("Add contact"), contactForm("create")] };
}

function importPage(messages: Array<string> = []): BlockResponse {
  return {
    blocks: [
      backToContacts(),
      blocks.header("Import WordPress contacts"),
      blocks.context(
        "Paste up to 50 contact rows with the CSV header. Contacts with a matching email are skipped.",
      ),
      ...messages.map((text) => blocks.banner({ variant: "alert", description: text })),
      blocks.form({
        blockId: "wordpress-import",
        fields: [elements.textInput("csv", "Contacts CSV", { multiline: true })],
        submit: { label: "Import contacts", actionId: "import" },
      }),
    ],
  };
}

async function addContact(
  ctx: PluginContext,
  values: CrmInputMap,
  staffBase?: string,
): Promise<BlockResponse> {
  const parsed = CrmContactFieldsSchema.safeParse(values);
  if (!parsed.success) {
    return { ...newContactPage(), toast: error("Check the email and contact fields.") };
  }
  const id = await createContact(contacts(ctx), newManagedContact(parsed.data, "manual"));
  if (!id) {
    return { ...newContactPage(), toast: error("A contact already uses that email.") };
  }
  return {
    ...(await showContact(ctx, id, undefined, staffBase)),
    toast: { type: "success", message: "Contact created." },
  };
}

async function saveContact(
  ctx: PluginContext,
  id: string,
  revision: string,
  values: CrmInputMap,
  staffBase?: string,
): Promise<BlockResponse> {
  const collection = contacts(ctx);
  const stored = await collection.getVersioned(id);
  const changed = error("This contact changed. Review the current details and try again.");
  if (stored?.revision !== revision) {
    return { ...(await showContact(ctx, id, undefined, staffBase)), toast: changed };
  }

  const contact = CrmContactRecordSchema.parse(stored.value);
  const tagsUnchanged = values.tags === contact.tags.join(" | ");
  const parsed = CrmContactFieldsSchema.safeParse({
    ...values,
    tags: tagsUnchanged ? "" : values.tags,
  });
  if (!parsed.success) {
    return {
      ...(await showContact(ctx, id, undefined, staffBase)),
      toast: error("Check the email and contact fields."),
    };
  }

  const { note, ...fields } = parsed.data;
  const now = new Date().toISOString();
  const timeline = [...contact.timeline];
  if (fields.stage !== contact.stage) {
    timeline.push({
      at: now,
      type: "stage_change",
      summary: `${stageLabel(contact.stage)} → ${stageLabel(fields.stage)}`,
    });
  }
  if (note) {
    timeline.push({ at: now, type: "note", summary: note });
  }
  try {
    const saved = await collection.compareAndSet(id, revision, {
      ...contact,
      ...fields,
      name: fields.name || undefined,
      nameManaged: true,
      portalUserId: fields.email === contact.email ? contact.portalUserId : undefined,
      portalCompanyIds: fields.email === contact.email ? contact.portalCompanyIds : undefined,
      stageManaged: contact.stageManaged || fields.stage !== contact.stage,
      tags: tagsUnchanged ? contact.tags : fields.tags,
      updatedAt: now,
      timeline,
    });
    if (!saved.applied) {
      return { ...(await showContact(ctx, id, undefined, staffBase)), toast: changed };
    }
  } catch (error_) {
    const existing = await contactByEmail(collection, fields.email);
    if (!existing || existing.id === id) {
      throw error_;
    }
    return {
      ...(await showContact(ctx, id, undefined, staffBase)),
      toast: error("A contact already uses that email."),
    };
  }
  return {
    ...(await showContact(ctx, id, undefined, staffBase)),
    toast: { type: "success", message: "Contact saved." },
  };
}

export const adminRoute = pluginRoute({
  methods: ["POST"],
  permission: "plugins:manage",
  request: { body: "json", maxBytes: CRM_FILE_JSON_BYTES, headers: [STAFF_BILLING_PDF_HEADER] },
  handler: async ({ input, request, user }, ctx): Promise<BlockResponse> => {
    const interaction = CrmAdminActionSchema.safeParse(input);
    if (!interaction.success) {
      return listContacts(ctx);
    }
    const action = interaction.data;
    const staffBase =
      user && user.role >= CRM_ADMIN_ROLE ? staffWorkspaceBase(request, ctx.plugin.id) : undefined;
    if (action.type !== "page_load" && action.action_id.startsWith("portal-company-")) {
      if (!user || user.role < CRM_ADMIN_ROLE) {
        return contextResponse("Company portal access requires a CRM administrator.");
      }
      if (action.type === "form_submit" && action.action_id.startsWith("portal-company-find:")) {
        return pickCompany(
          ctx,
          {
            search: action.values.search,
            id: action.action_id.slice("portal-company-find:".length),
          },
          true,
        );
      }
      if (action.type === "block_action") {
        if (action.action_id === "portal-company-picker") {
          return pickCompany(ctx, action.value, true);
        }
        if (
          action.action_id === "portal-company-link" ||
          action.action_id === "portal-company-unlink"
        ) {
          const result = await changePortalAccount(ctx, action.action_id, action.value);
          if (result) {
            return feedback(
              await pickCompany(ctx, action.value, true),
              result.type,
              result.message,
            );
          }
        }
      }
      return listContacts(ctx);
    }
    if (action.type === "block_action" && action.action_id === "company-assign") {
      const result = await assignCompany(ctx, action.value);
      if (result) {
        return feedback(
          await showContact(ctx, result.id, undefined, staffBase),
          result.applied ? "success" : "error",
          result.message,
        );
      }
      return listContacts(ctx);
    }
    const related =
      (await companyAction(ctx, action, staffBase)) ??
      (await segmentAction(ctx, action)) ??
      (await taskAction(ctx, action, user?.email)) ??
      (await billingDeliveryAction(ctx, action, user)) ??
      (await transactionAction(ctx, action, user)) ??
      (await wordpressBillingAction(ctx, action, user)) ??
      (await wordpressDetailsAction(ctx, action, user, staffBase)) ??
      (await billingAction(ctx, action, {
        staffId: user?.id,
        staffBase,
      }));
    if (related) {
      return related;
    }
    if (action.type === "block_action") {
      if (action.action_id === "commerce-orders" || action.action_id === "commerce-order") {
        return commerceContactAction(ctx, action.action_id, action.value);
      }
      if (action.action_id === "portal-link" || action.action_id === "portal-unlink") {
        const result = await changePortalAccount(ctx, action.action_id, action.value);
        if (!result) {
          return listContacts(ctx);
        }
        return feedback(
          await showContact(ctx, result.id, undefined, staffBase),
          result.type,
          result.message,
        );
      }
      if (action.action_id === "new") {
        return newContactPage();
      }
      if (action.action_id === "import") {
        return importPage();
      }
      if (action.action_id === "open") {
        const selection = CrmActivitySelectionSchema.safeParse(action.value);
        if (selection.success) {
          return showContact(ctx, selection.data.id, selection.data.before, staffBase);
        }
      }
      if (action.action_id === "page") {
        const filter = CrmContactFilterSchema.safeParse(action.value);
        if (filter.success) {
          return listContacts(ctx, filter.data);
        }
      }
    }
    if (action.type === "form_submit") {
      if (action.action_id === "filter") {
        const filter = CrmContactFilterSchema.safeParse(action.values);
        if (filter.success) {
          return listContacts(ctx, { ...filter.data, cursor: undefined });
        }
      }
      if (action.action_id === "create") {
        return addContact(ctx, action.values, staffBase);
      }
      if (action.action_id === "import") {
        const { errors, records } = readWordPressContacts(action.values.csv);
        if (errors.length) {
          return importPage(errors);
        }
        const { created, skipped } = await importWordPressContacts(contacts(ctx), records);
        return {
          ...(await listContacts(ctx)),
          toast: {
            type: "success",
            message: `Imported: ${created}. Existing contacts skipped: ${skipped}.`,
          },
        };
      }
      const edit = /^save:([a-f0-9]{32}):([^:]{1,128})$/.exec(action.action_id);
      if (edit?.[1] && edit[2]) {
        return saveContact(ctx, edit[1], edit[2], action.values, staffBase);
      }
    }
    return listContacts(ctx);
  },
});
