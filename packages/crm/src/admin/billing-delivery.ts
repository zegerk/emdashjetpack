import {
  object as valObject,
  crmPicklist,
  crmString,
  withContactParse,
  safeParseCrm,
} from "../../../shared/src/crm-validation.js";
import { validatedStorage } from "../../../shared/src/validated-storage.js";
import { blocks, elements, contextResponse, buttonRow } from "./block-kit.js";
import type { BlockResponse } from "@emdash-cms/blocks/server";
import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";

import {
  billingDeliverySelection,
  billingRecipientEmail,
} from "../../../shared/src/crm-billing.js";
import type { BillingDocument } from "../../../shared/src/crm-billing.js";
import type { CrmAdminAction } from "../../../shared/src/crm-contacts.js";
import { crmSelection } from "../../../shared/src/crm-workspace.js";
import { generateRandomToken, sha256Hex } from "../../../shared/src/crypto.js";
import { billingTotals, documentReference, documents } from "../billing.js";
import { billingEmail } from "../billing-email.js";
import { canEmailDocument } from "../client-portal.js";
import { billingDocumentPortalUrl } from "../invoice-checkout-state.js";
import { CRM_ADMIN_ROLE } from "../tasks.js";
import { feedback } from "./records.js";

type Delivery = {
  documentId: string;
  recipient: string;
  staffId: string;
  startedAt: string;
  status: "sending" | "sent" | "uncertain" | "cancelled";
};

const deliveryStatus = {
  sending: "Pending confirmation",
  sent: "Sent",
  uncertain: "Delivery unconfirmed",
  cancelled: "Cancelled before sending",
};

export function deliveryAvailable(doc: BillingDocument) {
  return !doc.wordpress && doc.status !== "draft" && doc.status !== "void";
}

const deliverySchema = withContactParse(
  valObject({
    documentId: crmString,
    recipient: crmString,
    staffId: crmString,
    startedAt: crmString,
    status: crmPicklist(["sending", "sent", "uncertain", "cancelled"]),
  }),
);

export async function billingDeliveryAction(
  ctx: PluginContext,
  action: CrmAdminAction,
  user: SandboxedRouteContext["user"],
): Promise<BlockResponse | undefined> {
  if (action.type === "page_load") {
    return;
  }
  const open = action.type === "block_action" && action.action_id === "billing-delivery";
  const send = action.action_id.startsWith("billing-send:");
  if (!open && !send) {
    return;
  }
  if (!user || user.role < CRM_ADMIN_ROLE) {
    return contextResponse("Delivery requires a CRM administrator.");
  }

  const [, id, revision, attempt, extra] = action.action_id.split(":");
  const selection = open
    ? safeParseCrm(crmSelection, action.value)
    : safeParseCrm(billingDeliverySelection, { id, revision, attempt });
  if (!selection.success || extra !== undefined) {
    return contextResponse("Document unavailable.");
  }
  const documentId = selection.data.id;
  const collection = documents(ctx);
  const stored = await collection.getVersioned(documentId);
  const doc = stored?.value;
  if (!stored || !doc || !deliveryAvailable(doc) || !billingTotals(doc)) {
    return contextResponse("Only issued, active documents can be delivered.");
  }
  const deliveries = validatedStorage(ctx.storage.billing_deliveries, deliverySchema);
  const url = await billingDocumentPortalUrl(ctx, documentId);
  const email = url && (await billingEmail(ctx, doc, documentId, url));
  const version = email && (await sha256Hex(JSON.stringify([stored.revision, email]))).slice(0, 32);

  const view = async (): Promise<BlockResponse> => {
    const { items } = await deliveries.query({
      where: { documentId },
      orderBy: { startedAt: "desc" },
      limit: 8,
    });
    const recipient = doc.recipient.email.toLowerCase();
    const actionId = `billing-send:${documentId}:${version}:${generateRandomToken(16)}`;
    const sendControls = doc.contactId
      ? [
          blocks.fields([{ label: "Recipient email", value: recipient }]),
          buttonRow(actionId, "Send portal link", {
            confirm: {
              title: "Send portal link?",
              text: `Email the link to ${recipient}.`,
              confirm: "Send email",
              deny: "Cancel",
            },
          }),
        ]
      : [
          blocks.context("Use the linked email of a company representative."),
          blocks.form({
            blockId: actionId,
            fields: [
              elements.textInput("recipient", "Representative’s email", {
                initialValue: recipient,
              }),
            ],
            submit: { actionId, label: "Send portal link" },
          }),
        ];
    return {
      blocks: [
        buttonRow("billing-open", `Back to ${doc.kind}`, { value: { id: documentId } }),
        blocks.header("Deliver in portal"),
        blocks.fields([{ label: "Document", value: documentReference(doc, documentId) }]),
        ...(url
          ? [
              blocks.code({ code: url }),
              blocks.context("The recipient signs in with their linked account."),
            ]
          : [blocks.context("Set Client portal URL in CRM settings.")]),
        ...(email
          ? [
              blocks.header("Email preview"),
              blocks.fields([{ label: "Subject", value: email.subject }]),
              blocks.code({ code: email.text }),
              ...(ctx.email
                ? sendControls
                : [blocks.context("Configure an EmDash email provider.")]),
            ]
          : url
            ? [blocks.context("Shorten the email subject or body in CRM settings.")]
            : []),
        ...(items.length ? [blocks.header("Recent deliveries")] : []),
        ...items.map(({ data }) =>
          blocks.fields([
            { label: "Recipient", value: data.recipient },
            { label: "Status", value: deliveryStatus[data.status] },
            { label: "Attempted at (UTC)", value: data.startedAt },
          ]),
        ),
      ],
    };
  };
  if (!send) {
    return view();
  }
  const reply = async (type: "success" | "error", message: string) =>
    feedback(await view(), type, message);
  if (!attempt || !email || !ctx.email) {
    return reply("error", "Portal email delivery is unavailable.");
  }
  if (revision !== version) {
    return reply("error", "The document or email template changed. Review it before sending.");
  }
  const parsed = safeParseCrm(
    billingRecipientEmail,
    doc.contactId
      ? doc.recipient.email
      : action.type === "form_submit"
        ? action.values.recipient
        : undefined,
  );
  if (!parsed.success) {
    return reply("error", "Enter the linked portal email.");
  }
  const recipient = parsed.data;
  if (!(await canEmailDocument(ctx, doc, recipient))) {
    return reply("error", "The recipient needs linked subscriber access to this document.");
  }

  const delivery: Delivery = {
    documentId,
    recipient,
    staffId: user.id,
    startedAt: new Date().toISOString(),
    status: "sending",
  };
  const claim = await deliveries.compareAndSet(attempt, null, delivery);
  if (!claim.applied) {
    const prior = await deliveries.get(attempt);
    return prior?.documentId === documentId &&
      prior.recipient === recipient &&
      prior.status === "sent"
      ? reply("success", "This portal link was already sent.")
      : reply("error", "Check recent deliveries before retrying this attempt.");
  }

  const recordStatus = async (status: Delivery["status"]) => {
    try {
      return (await deliveries.compareAndSet(attempt, claim.revision, { ...delivery, status }))
        .applied;
    } catch {
      ctx.log.warn("Could not update CRM delivery history", { documentId, attempt });
      return false;
    }
  };
  if ((await collection.getVersioned(documentId))?.revision !== stored.revision) {
    await recordStatus("cancelled");
    return reply("error", "Review the changed document before sending.");
  }

  let status: Delivery["status"] = "sent";
  try {
    await ctx.email.send({ to: recipient, ...email });
  } catch {
    status = "uncertain";
    ctx.log.warn("CRM delivery unconfirmed", { documentId, attempt });
  }
  const recorded = await recordStatus(status);
  if (status !== "sent") {
    return reply("error", "Email delivery could not be confirmed. Check before sending again.");
  }
  return reply(
    "success",
    recorded ? "Portal link sent." : "Portal link sent. The delivery record could not be updated.",
  );
}
