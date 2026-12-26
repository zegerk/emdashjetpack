import { safeParseCrm } from "../../../shared/src/crm-validation.js";
import { blocks, elements, buttonRow } from "./block-kit.js";
import type { PluginContext } from "emdash/plugin";

import { billingEditSelection } from "../../../shared/src/crm-billing.js";
import { CrmContactRecordSchema } from "../../../shared/src/crm-contacts.js";
import type { CrmContactRecord } from "../../../shared/src/crm-contacts.js";
import { crmCompanyAssignment } from "../../../shared/src/crm-workspace.js";
import { portalSubscriberId as subscriberId } from "../client-portal.js";
import { companyPortalGrants, contacts } from "../contacts.js";

export async function portalAccountBlocks(
  ctx: PluginContext,
  contact: CrmContactRecord,
  selection: { id: string; revision: string },
) {
  const matched = await subscriberId(ctx, contact.email);
  const linked = Boolean(contact.portalUserId);
  const grants = companyPortalGrants(contact);
  return [
    blocks.header("Client portal"),
    blocks.context(
      linked
        ? matched === contact.portalUserId
          ? "Subscriber account linked."
          : "The linked subscriber account no longer matches this email."
        : matched
          ? "A subscriber account matches this contact’s email."
          : "Invite a subscriber with this contact’s email before linking portal access.",
    ),
    ...(linked || matched
      ? [
          blocks.actions([
            linked
              ? elements.button("portal-unlink", "Revoke portal access", { value: selection })
              : elements.button("portal-link", "Grant portal access", {
                  value: selection,
                  confirm: {
                    title: "Grant client portal access?",
                    text: "This subscriber will be able to view this contact’s issued billing documents.",
                    confirm: "Grant access",
                    deny: "Cancel",
                  },
                }),
          ]),
        ]
      : []),
    ...(linked && (matched === contact.portalUserId || grants.length)
      ? [
          buttonRow("portal-company-picker", "Manage company portal access", {
            value: { id: selection.id },
          }),
        ]
      : []),
  ];
}

export async function changePortalAccount(
  ctx: PluginContext,
  action: "portal-link" | "portal-unlink" | "portal-company-link" | "portal-company-unlink",
  value: unknown,
) {
  const parsed = safeParseCrm(billingEditSelection, value);
  if (!parsed.success) {
    return;
  }
  const { id, revision } = parsed.data;
  const collection = contacts(ctx);
  const stored = await collection.getVersioned(id);
  const stale = {
    id,
    type: "error",
    message: "This contact changed. Review it and try again.",
  } as const;
  if (stored?.revision !== revision) {
    return stale;
  }
  const contact = CrmContactRecordSchema.parse(stored.value);
  if (action === "portal-company-link" || action === "portal-company-unlink") {
    const assignment = safeParseCrm(crmCompanyAssignment, value);
    if (!assignment.success || !assignment.data.companyId) {
      return;
    }
    const { companyId } = assignment.data;
    const grant = action === "portal-company-link";
    if (
      grant &&
      (!contact.portalUserId ||
        contact.portalUserId !== (await subscriberId(ctx, contact.email)) ||
        !(await ctx.storage.companies?.exists(companyId)))
    ) {
      return {
        id,
        type: "error",
        message: "Link the subscriber to an available company from this screen.",
      } as const;
    }
    const current = companyPortalGrants(contact);
    const grants = grant
      ? [...new Set([...current, companyId])]
      : current.filter((id) => id !== companyId);
    const saved = await collection.compareAndSet(id, revision, {
      ...contact,
      portalCompanyIds: grants.length ? grants : undefined,
      updatedAt: new Date().toISOString(),
    });
    return saved.applied
      ? ({
          id,
          type: "success",
          message: grant ? "Company portal access granted." : "Company portal access revoked.",
        } as const)
      : stale;
  }
  const linking = action === "portal-link";
  const userId = linking ? await subscriberId(ctx, contact.email) : undefined;
  if (linking && (!userId || (contact.portalUserId && contact.portalUserId !== userId))) {
    return {
      id,
      type: "error",
      message: "The subscriber account is unavailable for linking.",
    } as const;
  }
  const updatedAt = new Date().toISOString();
  const saved = await collection.compareAndSet(id, revision, {
    ...contact,
    portalUserId: userId,
    portalCompanyIds:
      userId && userId === contact.portalUserId ? contact.portalCompanyIds : undefined,
    updatedAt,
  });
  return saved.applied
    ? ({
        id,
        type: "success",
        message: linking ? "Portal access granted." : "Portal access revoked.",
      } as const)
    : stale;
}
