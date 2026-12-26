import type { PluginContext } from "emdash/plugin";

import { contactStages } from "../../shared/src/crm-contacts.js";
import type { CrmContactRecord, CrmContactFields } from "../../shared/src/crm-contacts.js";
import { generateRandomToken } from "../../shared/src/crypto.js";

export const stageOptions = contactStages.map((value) => ({
  value,
  label: value.charAt(0).toUpperCase() + value.slice(1),
}));

export function contacts(ctx: PluginContext) {
  const collection = ctx.storage.contacts;
  if (!collection) {
    throw new Error("CRM contacts storage is unavailable.");
  }
  return collection;
}

export function contactByEmail(collection: ReturnType<typeof contacts>, email: string) {
  return collection.query({ where: { email }, limit: 1 }).then(({ items }) => items[0]);
}

export function companyPortalGrants(contact: CrmContactRecord) {
  return (contact.portalUserId && contact.portalCompanyIds) || [];
}

export async function createContact(
  collection: ReturnType<typeof contacts>,
  record: CrmContactRecord,
) {
  const id = generateRandomToken(16);
  try {
    const saved = await collection.compareAndSet(id, null, record);
    return saved.applied ? id : undefined;
  } catch (error) {
    // A different ID can win the unique email constraint during a concurrent create.
    if (!(await contactByEmail(collection, record.email))) {
      throw error;
    }
    return undefined;
  }
}

export function newManagedContact(
  fields: CrmContactFields,
  source: "manual" | "wordpress",
  wordpress?: CrmContactRecord["wordpress"],
): CrmContactRecord {
  const now = new Date().toISOString();
  return {
    email: fields.email,
    name: fields.name || undefined,
    nameManaged: true,
    stage: fields.stage,
    tags: fields.tags,
    source,
    wordpress,
    createdAt: now,
    updatedAt: now,
    timeline: [
      {
        at: now,
        type: "created",
        summary: source === "wordpress" ? "Imported from WordPress" : "Added in CRM",
      },
      ...(fields.note ? [{ at: now, type: "note" as const, summary: fields.note }] : []),
    ],
  };
}
