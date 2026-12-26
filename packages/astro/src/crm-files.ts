import { readCrmFileResult, CRM_ADMIN_ROLE, CRM_FILE_FORM_BYTES } from "./crm-file-types.js";
import {
  CLIENT_PORTAL_BASE,
  CLIENT_PORTAL_PATH,
  callCrm,
  readBoundedBody,
} from "./client-portal.js";
import type { CrmLocals } from "./client-portal.js";
import type { CrmFileInput, CrmFileResult } from "./crm-file-types.js";

export const CRM_STAFF_FILES_PATH = `${CLIENT_PORTAL_BASE}/_emdash/admin/jetpack-crm/files`;

export function crmClientFilesPath(company?: string, uploads = false) {
  const path = `${CLIENT_PORTAL_PATH}/files`;
  const query = new URLSearchParams();
  if (company) {
    query.set("company", company);
  }
  if (uploads) {
    query.set("view", "uploads");
  }
  return query.size ? `${path}?${query}` : path;
}

export function crmDocumentAttachmentsPath(document: string, uploads = false) {
  const query = new URLSearchParams({ document });
  if (uploads) {
    query.set("view", "uploads");
  }
  return `${crmClientFilesPath()}?${query}`;
}

export const privateFileHeaders = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  Vary: "Cookie",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
};

export async function loadCrmFiles(
  locals: CrmLocals,
  input: CrmFileInput,
  audience: "client" | "staff" | "either" = "client",
): Promise<CrmFileResult> {
  // EmDash supplies the authenticated session user, and the sandbox checks each operation.
  const { user } = locals;
  if (!user || user.disabled) {
    return { view: "unlinked" };
  }
  const staff = user.role >= CRM_ADMIN_ROLE;
  if (audience === "staff" ? !staff : !user.emailVerified && !(audience === "either" && staff)) {
    return { view: "unlinked" };
  }
  const result = await callCrm(locals, "/files", input);
  if (result?.success && result.data) {
    return readCrmFileResult(result.data);
  }
  return { view: "unavailable" };
}

export async function readCrmFileForm(request: Request, origin: string) {
  const type = request.headers.get("content-type");
  if (request.headers.get("origin") !== origin || !type?.startsWith("multipart/form-data;")) {
    return;
  }
  const bytes = await readBoundedBody(request, CRM_FILE_FORM_BYTES);
  if (!bytes) {
    return;
  }
  try {
    return await new Response(new Uint8Array(bytes), {
      headers: { "Content-Type": type },
    }).formData();
  } catch {
    return;
  }
}

export async function encodeCrmFile(file: File) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const encoded: Array<string> = [];
  // Multiples of three avoid padding until the last chunk.
  const step = 8190;
  for (let offset = 0; offset < bytes.length; offset += step) {
    encoded.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + step))));
  }
  return encoded.join("");
}
