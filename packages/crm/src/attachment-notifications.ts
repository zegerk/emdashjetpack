import { CrmContactRecordSchema } from "../../shared/src/crm-contacts.js";
import type { PluginContext } from "emdash/plugin";

import type { BillingDocument } from "../../shared/src/crm-billing.js";
import { billingEmail } from "./billing-email.js";
import type { AttachmentAlertAction } from "./billing-email.js";
import { canEmailDocument, visibleStatuses } from "./client-portal.js";
import { companyPortalGrants, contacts } from "./contacts.js";
import { billingDocumentPortalUrl } from "./invoice-checkout-state.js";

export async function notifyDocumentClients(
  ctx: PluginContext,
  doc: BillingDocument,
  id: string,
  action: AttachmentAlertAction,
  uploader?: { id: string; email: string },
) {
  const transport = ctx.email;
  if (!transport || !visibleStatuses.includes(doc.status)) {
    return;
  }
  const warn = () => ctx.log.warn("CRM client attachment alert failed", { document: id });
  try {
    if ((await ctx.settings.get("notifyClientsAboutAttachments")) !== true) {
      return;
    }
    const url = await billingDocumentPortalUrl(ctx, id);
    const message = url && (await billingEmail(ctx, doc, id, url, action));
    if (!message) {
      return;
    }
    const send = async (email: string, userId?: string) => {
      const to = email.toLowerCase();
      if (await canEmailDocument(ctx, doc, to, userId)) {
        await transport.send({ to, ...message }).catch(warn);
      }
    };
    if (uploader) {
      return await send(uploader.email, uploader.id);
    }
    if (doc.contactId) {
      return await send(doc.recipient.email);
    }
    if (!doc.companyId) {
      return;
    }

    // Company grants live on linked contacts and can span multiple companies.
    let cursor: string | undefined;
    do {
      const page = await contacts(ctx).query({
        where: { portalUserId: { gt: "" } },
        limit: 100,
        ...(cursor && { cursor }),
      });
      for (const { data } of page.items) {
        const contact = CrmContactRecordSchema.safeParse(data).data;
        if (contact && companyPortalGrants(contact).includes(doc.companyId)) {
          await send(contact.email, contact.portalUserId);
        }
      }
      cursor = page.cursor;
    } while (cursor);
  } catch {
    warn();
  }
}
