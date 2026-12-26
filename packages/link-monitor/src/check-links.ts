import type { PluginContext } from "emdash/plugin";

import { urlHostAllowed } from "./host-allowlist.js";
import { linkStatusKey } from "./keys.js";
import type { LinkMonitorNetworkPolicy } from "./network-policy.js";

export interface LinkCheckResult {
  url: string;
  ok: boolean;
  statusCode: number;
  checkedAt: string;
  error?: string | undefined;
  redirectedTo?: string | undefined;
}

async function fetchWithMethod(
  ctx: PluginContext,
  url: string,
  method: "HEAD" | "GET",
): Promise<Response> {
  if (!ctx.http) {
    throw new Error("network_unavailable");
  }
  return ctx.http.fetch(url, {
    method,
    redirect: "follow",
  });
}

export async function checkOutboundUrl(
  ctx: PluginContext,
  url: string,
  checkedAt: string,
  policy: LinkMonitorNetworkPolicy,
): Promise<LinkCheckResult> {
  if (policy.mode === "allowlist" && !urlHostAllowed(url, policy.allowedHosts)) {
    const result: LinkCheckResult = {
      url,
      ok: false,
      statusCode: 0,
      checkedAt,
      error: "host_not_allowed",
    };
    await ctx.kv.set(linkStatusKey(url), result);
    return result;
  }
  let result: LinkCheckResult;
  try {
    let response = await fetchWithMethod(ctx, url, "HEAD");
    if (response.status === 405 || response.status === 501) {
      response = await fetchWithMethod(ctx, url, "GET");
    }
    const siteUrl = ctx.site.url;
    const internal =
      siteUrl && URL.canParse(siteUrl) && new URL(url).origin === new URL(siteUrl).origin;
    result = {
      url,
      ok: response.ok,
      statusCode: response.status,
      checkedAt,
      ...(internal && response.redirected && response.url ? { redirectedTo: response.url } : null),
    };
  } catch {
    result = { url, ok: false, statusCode: 0, checkedAt, error: "fetch_failed" };
  }
  await ctx.kv.set(linkStatusKey(url), result);
  return result;
}
