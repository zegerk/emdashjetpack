import type { APIRoute } from "astro";

import { billingPdfResponse, privatePdfHeaders } from "../billing-pdf-response.js";
import { isPortalDocumentId, loadPortal, portalDocumentPath } from "../client-portal.js";

export const prerender = false;

export const GET: APIRoute = async ({ locals, params }) => {
  const { id } = params;
  if (!isPortalDocumentId(id)) {
    return new Response("Document unavailable.", { status: 404, headers: privatePdfHeaders });
  }
  if (!locals.user) {
    return new Response(null, {
      status: 303,
      headers: { ...privatePdfHeaders, Location: portalDocumentPath(id) },
    });
  }

  const result = await loadPortal(locals, { operation: "detail", id });
  if (result.view !== "detail") {
    const status = result.view === "unavailable" ? 503 : result.view === "unlinked" ? 403 : 404;
    return new Response("Document unavailable.", { status, headers: privatePdfHeaders });
  }

  return billingPdfResponse(result.document);
};
