import { safeParseCrm } from "../../shared/src/crm-validation.js";
import { pluginRoute } from "emdash/plugin";
import type { PluginContext } from "emdash/plugin";

import { clientPortalRequest } from "../../shared/src/crm-billing.js";
import type { BillingDocument } from "../../shared/src/crm-billing.js";
import { CrmContactRecordSchema } from "../../shared/src/crm-contacts.js";
import { billingDocumentView, documentSummary } from "./billing-document-view.js";
import { billingToday, documents } from "./billing.js";
import { companyPortalGrants, contactByEmail, contacts } from "./contacts.js";
import { invoiceCheckout, portalPayment } from "./invoice-payment.js";

export const PORTAL_SUBSCRIBER_ROLE = 10;
export const visibleStatuses = ["issued", "accepted", "declined", "void"];

export function documentScope(
  doc: BillingDocument,
  access: { contactId: string; email: string; companyIds: Array<string> },
) {
  if (!visibleStatuses.includes(doc.status)) {
    return;
  }
  if (doc.contactId === access.contactId && doc.recipient.email.toLowerCase() === access.email) {
    return "personal";
  }
  if (doc.contactId === "" && access.companyIds.includes(doc.companyId)) {
    return "company";
  }
}

export async function portalAccess(ctx: PluginContext, userId: string, email: string) {
  const entry = await contactByEmail(contacts(ctx), email);
  const contact = CrmContactRecordSchema.safeParse(entry?.data);
  if (!entry || !contact.success || contact.data.portalUserId !== userId) {
    return;
  }
  return {
    email,
    contactId: entry.id,
    companyIds: companyPortalGrants(contact.data),
  };
}

export async function companyName(ctx: PluginContext, id: string) {
  const company = await ctx.storage.companies?.get(id);
  if (
    company &&
    typeof company === "object" &&
    "name" in company &&
    typeof company.name === "string"
  ) {
    return company.name;
  }
}

export async function portalDocumentScope(
  ctx: PluginContext,
  doc: BillingDocument,
  access: NonNullable<Awaited<ReturnType<typeof portalAccess>>>,
) {
  const scope = documentScope(doc, access);
  if (scope === "company" && !(await companyName(ctx, doc.companyId))) {
    return;
  }
  return scope;
}

export async function portalSubscriberId(ctx: PluginContext, email: string) {
  const user = await ctx.users?.getByEmail(email);
  if (user?.role === PORTAL_SUBSCRIBER_ROLE && user.email.toLowerCase() === email) {
    return user.id;
  }
}

export async function canEmailDocument(
  ctx: PluginContext,
  doc: BillingDocument,
  email: string,
  uploader?: string,
) {
  const id = await portalSubscriberId(ctx, email);
  if (!id || (uploader && uploader !== id)) {
    return;
  }
  const access = await portalAccess(ctx, id, email);
  return access && portalDocumentScope(ctx, doc, access);
}

export const clientPortalRoute = pluginRoute({
  methods: ["POST"],
  permission: "plugins:manage",
  request: { body: "json", maxBytes: 4096 },
  handler: async ({ input, user }, ctx) => {
    if (user?.role !== PORTAL_SUBSCRIBER_ROLE) {
      return { view: "unlinked" } as const;
    }
    const email = user.email.trim().toLowerCase();
    const access = await portalAccess(ctx, user.id, email);
    if (!access) {
      return { view: "unlinked" } as const;
    }
    const parsed = safeParseCrm(clientPortalRequest, input);
    if (!parsed.success) {
      return { view: "invalid" } as const;
    }
    const request = parsed.data;
    const collection = documents(ctx);
    if (request.operation === "companies") {
      if (!access.companyIds.length) {
        return { view: "missing" } as const;
      }
      const offset = request.offset ?? 0;
      const end = offset + 20;
      const items = await Promise.all(
        access.companyIds.slice(offset, end).map(async (id) => {
          const name = await companyName(ctx, id);
          return name ? { id, name } : undefined;
        }),
      );
      return {
        view: "companies",
        items: items.filter((item) => item !== undefined),
        ...(end < access.companyIds.length && { next: end }),
      } as const;
    }
    if (request.operation === "list") {
      const companyId = request.companyId;
      const name =
        companyId && access.companyIds.includes(companyId)
          ? await companyName(ctx, companyId)
          : undefined;
      if (companyId && !name) {
        return { view: "missing" } as const;
      }
      const { items, cursor } = await collection.query({
        where: {
          ...(companyId ? { contactId: "", companyId } : { contactId: access.contactId }),
          status: { in: visibleStatuses },
        },
        orderBy: { updatedAt: "desc" },
        limit: 20,
        ...(request.cursor && { cursor: request.cursor }),
      });
      return {
        view: "list",
        ...(access.companyIds.length > 0 && { hasCompanies: true }),
        ...(name && { companyName: name }),
        items: items
          .filter(
            ({ data }) => documentScope(data, access) === (companyId ? "company" : "personal"),
          )
          .map(({ id, data }) => documentSummary(id, data)),
        cursor,
      } as const;
    }
    const stored = await collection.getVersioned(request.id);
    const scope = stored && (await portalDocumentScope(ctx, stored.value, access));
    if (!stored || !scope) {
      return { view: "missing" } as const;
    }
    const doc = stored.value;
    if (request.operation === "detail") {
      const owner = `document:${request.id}`;
      const files = ctx.storage.files;
      if (!files) {
        throw new Error("CRM files storage is unavailable");
      }
      const hasAttachments =
        (await ctx.settings.get<boolean>("clientPortalUploads")) === true ||
        (await files.count({ owner, visibility: "shared" })) > 0 ||
        (await files.count({ owner, uploaderId: user.id })) > 0;
      return {
        view: "detail",
        document: {
          ...billingDocumentView(request.id, doc),
          ...(hasAttachments && { hasAttachments: true }),
          ...(scope === "company" && { companyId: doc.companyId }),
          payment: await portalPayment(ctx, doc, stored.revision),
          response:
            doc.kind === "quote" && doc.status === "issued" && !doc.wordpress
              ? { revision: stored.revision, canAccept: !doc.dueOn || doc.dueOn >= billingToday() }
              : undefined,
        },
      } as const;
    }
    if (request.operation === "pay") {
      return invoiceCheckout(ctx, request.id, stored, request.revision, {
        provider: request.provider,
        checkOnly: request.checkOnly,
        payerEmail: scope === "company" && !doc.recipient.email ? email : undefined,
      });
    }
    if (
      doc.kind !== "quote" ||
      doc.wordpress ||
      doc.status !== "issued" ||
      stored.revision !== request.revision ||
      (request.decision === "accepted" && doc.dueOn && doc.dueOn < billingToday())
    ) {
      return { view: "conflict" } as const;
    }
    const now = new Date().toISOString();
    const saved = await collection.compareAndSet(request.id, request.revision, {
      ...doc,
      status: request.decision,
      decidedAt: now,
      decidedBy: user.id,
      updatedAt: now,
    });
    return { view: saved.applied ? "updated" : "conflict" } as const;
  },
});
