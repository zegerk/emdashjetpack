import {
  exactOptional as valExactOptional,
  object as valObject,
  crmString,
  withContactParse,
} from "../../shared/src/crm-validation.js";
import { validatedStorage } from "../../shared/src/validated-storage.js";
import type { PluginContext } from "emdash/plugin";

import { CrmContactRecordSchema } from "../../shared/src/crm-contacts.js";
import { contacts } from "./contacts.js";

const companySchema = withContactParse(
  valObject({
    name: crmString,
    email: crmString,
    phone: crmString,
    notes: crmString,
    sortName: crmString,
    wordpress: valExactOptional(
      valObject({
        source: crmString,
        id: crmString,
        status: crmString,
        address: crmString,
        secondaryAddress: crmString,
      }),
    ),
  }),
);

export function companies(ctx: PluginContext) {
  return validatedStorage(ctx.storage.companies, companySchema);
}

export type CompanyContact = { companyId: string; contactId: string };

const companyContactSchema = withContactParse(
  valObject({
    companyId: crmString,
    contactId: crmString,
  }),
);

export function companyContacts(ctx: PluginContext) {
  return validatedStorage(ctx.storage.company_contacts, companyContactSchema);
}

export function companyContactKey(contactId: string, companyId: string) {
  return `${contactId}:${companyId}`;
}

const membershipCursor = "memberships:";

export async function contactsForCompany(
  ctx: PluginContext,
  companyId: string,
  limit: number,
  cursor?: string,
) {
  const collection = contacts(ctx);
  const linkedCursor = cursor?.startsWith(membershipCursor)
    ? cursor.slice(membershipCursor.length)
    : undefined;
  const primary =
    linkedCursor !== undefined
      ? { items: [], cursor: undefined }
      : await collection.query({
          where: { companyId },
          orderBy: { email: "asc" },
          limit,
          ...(cursor && { cursor }),
        });
  if (primary.cursor) {
    return primary;
  }

  const available = limit - primary.items.length;
  const linked = await companyContacts(ctx).query({
    where: { companyId },
    orderBy: { contactId: "asc" },
    limit: Math.max(1, available),
    ...(linkedCursor && { cursor: linkedCursor }),
  });
  if (!available) {
    return { items: primary.items, cursor: linked.items.length ? membershipCursor : undefined };
  }

  const relatedIds = linked.items.map(({ data }) => data.contactId);
  const people = await collection.getMany(relatedIds);
  const related = relatedIds.flatMap((id) => {
    const contact = CrmContactRecordSchema.safeParse(people.get(id));
    return contact.success && contact.data.companyId !== companyId
      ? [{ id, data: contact.data }]
      : [];
  });
  return {
    items: [...primary.items, ...related],
    cursor: linked.cursor ? membershipCursor + linked.cursor : undefined,
  };
}
