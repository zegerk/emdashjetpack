import type { APIRoute } from "astro";

import { isPortalDocumentId } from "../client-portal.js";
import { loadCrmFiles, privateFileHeaders } from "../crm-files.js";

export const prerender = false;

export const GET: APIRoute = async ({ locals, params, url }) => {
  if (!isPortalDocumentId(params.id)) {
    return unavailable(404);
  }
  const contentKey = url.searchParams.get("v");
  if (contentKey !== null && !isPortalDocumentId(contentKey)) {
    return unavailable(404);
  }
  const result = await loadCrmFiles(
    locals,
    { operation: "download", id: params.id, ...(contentKey && { contentKey }) },
    "either",
  );
  if (result.view !== "download") {
    return unavailable(result.view === "unavailable" ? 503 : 404);
  }
  const filename = encodeURIComponent(result.filename).replaceAll(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  const bytes = Uint8Array.from(atob(result.content), (char) => char.charCodeAt(0));
  return new Response(bytes, {
    headers: {
      ...privateFileHeaders,
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="crm-file"; filename*=UTF-8''${filename}`,
    },
  });
};

function unavailable(status: number) {
  return new Response("File unavailable.", { status, headers: privateFileHeaders });
}
