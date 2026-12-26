import { BLOCK_RESPONSE_LIMITS } from "@emdash-cms/blocks/server";
import type { PluginContext } from "emdash/plugin";

import type { BillingDocument } from "../../shared/src/crm-billing.js";
import { documentReference } from "./billing.js";

const portalTag = "{{portal_url}}";
const encoder = new TextEncoder();

export type AttachmentAlertAction = "shared" | "replaced" | "removed";
type AttachmentAction = AttachmentAlertAction | "uploaded";

export async function billingEmail(
  ctx: PluginContext,
  doc: BillingDocument,
  id: string,
  portalUrl: string,
  action?: AttachmentAction,
  staff?: { email: string; filename: string },
) {
  const template = staff ? "staffAttachment" : action ? "clientAttachment" : doc.kind;
  const [subjectTemplate, bodyTemplate] = await Promise.all([
    ctx.settings.get<string>(`${template}EmailSubject`),
    ctx.settings.get<string>(`${template}EmailBody`),
  ]);
  const fields = new Map([
    ["bill_to_name", doc.recipient.name],
    ["business_name", doc.issuer],
    ["document_reference", documentReference(doc, id)],
    ["document_type", doc.kind],
    ["attachment_action", action],
    ["attachment_filename", staff?.filename],
    ["client_email", staff?.email],
    ["document_title", staff && doc.title],
  ]);
  const render = (source: string) =>
    source.replaceAll(/\{\{([a-z_]+)\}\}/g, (tag, field: string) => fields.get(field) ?? tag);
  const defaultSubject = action
    ? `CRM attachment ${action}`
    : `${doc.kind === "quote" ? "A quote" : "An invoice"} is available in your client portal`;
  const defaultBody = staff
    ? `${staff.email} ${action} ${staff.filename} on ${doc.title}.`
    : action
      ? `An attachment on your ${doc.kind} was ${action}. Sign in to review the document.`
      : `Sign in to your client portal to view the ${doc.kind}.`;
  const defaultText = `${defaultBody}\n\n${portalUrl}`;
  const fallback = action && { subject: defaultSubject, text: defaultText };
  const subject =
    render(subjectTemplate ?? "")
      .replaceAll(/[\p{Cc}\u2028\u2029]+/gu, " ")
      .trim() || defaultSubject;
  const body = bodyTemplate?.trim();

  // Keep previews within Block Kit's text limit and ASCII SMTP subject lines within 998 bytes.
  if (encoder.encode(subject).byteLength > 989) {
    return fallback;
  }
  let text = defaultText;
  if (body) {
    if (body.length > BLOCK_RESPONSE_LIMITS.maxStringBytes) {
      return fallback;
    }

    let hasPortalLink = false;
    const lines = body.split(/\r\n?|\n/).map((line) => {
      if (line.trim() === portalTag) {
        if (hasPortalLink) {
          return "";
        }
        hasPortalLink = true;
        return portalUrl;
      }
      return render(
        line.replaceAll(portalTag, staff ? "the staff attachment page" : "the client portal"),
      );
    });
    text = lines.join("\n").trim();
    if (!hasPortalLink) {
      text += `\n\n${portalUrl}`;
    }
  }
  return encoder.encode(text).byteLength <= BLOCK_RESPONSE_LIMITS.maxStringBytes
    ? { subject, text }
    : fallback;
}
