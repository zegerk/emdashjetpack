import { safeParseCrm } from "../../../shared/src/crm-validation.js";
import { elements } from "./block-kit.js";
import type { BlockResponse } from "@emdash-cms/blocks/server";
import { crmRecordId, crmRevision } from "../../../shared/src/crm-workspace.js";

export function feedback(response: BlockResponse, type: "success" | "error", message: string) {
  return { ...response, toast: { type, message } };
}

export function recordEdit(actionId: string, action: string) {
  const [prefix, id, revision, extra] = actionId.split(":");
  if (
    prefix !== action ||
    extra !== undefined ||
    !safeParseCrm(crmRecordId, id).success ||
    !safeParseCrm(crmRevision, revision).success ||
    !id ||
    !revision
  ) {
    return;
  }
  return { id, revision };
}

export function staffFilesLink(
  base: string | undefined,
  kind: "contact" | "company" | "document",
  id: string,
) {
  if (!base) {
    return [];
  }
  const url = new URL("files", base);
  url.searchParams.set(kind, id);
  return [
    elements.link(kind === "document" ? "Manage attachments" : "Files", {
      kind: "external",
      url: url.href,
    }),
  ];
}
