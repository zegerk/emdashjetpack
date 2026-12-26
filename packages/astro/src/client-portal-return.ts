import type { MiddlewareHandler } from "astro";

import {
  CLIENT_PORTAL_BASE,
  CLIENT_PORTAL_PATH,
  CLIENT_PORTAL_RETURN,
  COMPANY_PORTAL_PATH,
  companyPortalPath,
  isPortalDocumentId,
  portalDocumentPath,
} from "./client-portal.js";

export const onRequest: MiddlewareHandler = ({ cookies, locals, request, url }, next) => {
  // EmDash's email link signs in at the admin root. Only return visitors who started at the portal.
  if (
    request.method !== "GET" ||
    !locals.user ||
    url.pathname.replace(/\/$/, "") !== `${CLIENT_PORTAL_BASE}/_emdash/admin`
  ) {
    return next();
  }
  const requested = cookies.get(CLIENT_PORTAL_RETURN)?.value;
  if (!requested) {
    return next();
  }
  cookies.delete(CLIENT_PORTAL_RETURN, { path: CLIENT_PORTAL_BASE || "/" });
  let location: string;
  if (requested === "list") {
    location = CLIENT_PORTAL_PATH;
  } else if (requested === "company") {
    location = COMPANY_PORTAL_PATH;
  } else if (requested.startsWith("company:")) {
    const company = requested.slice("company:".length);
    if (!isPortalDocumentId(company)) {
      return next();
    }
    location = companyPortalPath(company);
  } else if (isPortalDocumentId(requested)) {
    location = portalDocumentPath(requested);
  } else {
    return next();
  }
  return new Response(null, {
    status: 303,
    headers: {
      "Cache-Control": "private, no-store",
      Location: location,
    },
  });
};
