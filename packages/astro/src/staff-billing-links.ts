import type { MiddlewareHandler } from "astro";

import { CLIENT_PORTAL_BASE, JETPACK_CRM_ADMIN_API } from "./client-portal.js";

export const onRequest: MiddlewareHandler = ({ request, url }, next) => {
  if (
    request.method !== "POST" ||
    url.pathname.replace(/\/$/, "") !== `${CLIENT_PORTAL_BASE}${JETPACK_CRM_ADMIN_API}`
  ) {
    return next();
  }

  // Run before EmDash captures the plugin request. Keep the original POST body readable.
  const headers = new Headers(request.headers);
  headers.set("x-emdashjetpack-staff-pdf", "1");
  return next(new Request(request.clone(), { headers }));
};
