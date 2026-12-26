import { safeParseCrm } from "../../shared/src/crm-validation.js";
import { pluginRoute } from "emdash/plugin";
import type { SandboxedRouteContext } from "emdash/plugin";

import { crmSelection } from "../../shared/src/crm-workspace.js";
import { billingDocumentView } from "./billing-document-view.js";
import { billingTotals, documents } from "./billing.js";
import { CRM_ADMIN_ROLE } from "./tasks.js";

export const STAFF_BILLING_PDF_HEADER = "x-emdashjetpack-staff-pdf";

export function staffWorkspaceBase(request: SandboxedRouteContext["request"], pluginId: string) {
  // The Astro integration indicates availability. Authorization belongs to the export route.
  if (request.headers[STAFF_BILLING_PDF_HEADER] !== "1") {
    return;
  }
  const url = new URL(request.url);
  const admin = `/_emdash/api/plugins/${pluginId}/admin`;
  const pathname = url.pathname.replace(/\/$/, "");
  if (!pathname.endsWith(admin)) {
    return;
  }
  const base = pathname.slice(0, -admin.length);
  url.pathname = `${base}/_emdash/admin/jetpack-crm/`;
  url.search = "";
  url.hash = "";
  return url.href;
}

export const billingExportRoute = pluginRoute({
  methods: ["POST"],
  permission: "plugins:manage",
  request: { body: "json", maxBytes: 1024 },
  handler: async ({ input, user }, ctx) => {
    // Direct invocations from the host do not run the HTTP route's permission check.
    if (!user || user.role < CRM_ADMIN_ROLE) {
      return { view: "unlinked" } as const;
    }
    const selection = safeParseCrm(crmSelection, input);
    if (!selection.success) {
      return { view: "missing" } as const;
    }
    const { id } = selection.data;
    const document = await documents(ctx).get(id);
    if (!document || !billingTotals(document)) {
      return { view: "missing" } as const;
    }
    return { view: "detail", document: billingDocumentView(id, document) } as const;
  },
});
