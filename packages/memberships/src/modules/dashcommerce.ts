import { DashcommercePublicSubscriptionSchema } from "../../../shared/src/index.ts";
import type {
  DashcommercePublicSubscription,
  MembershipsConfig,
} from "../../../shared/src/index.ts";
import type { PluginContext } from "emdash/plugin";

export function dashcommerceStateUrl(siteOrigin: string, pluginId: string, token: string): string {
  const url = new URL(`/_emdash/api/plugins/${pluginId}/subscriptions/state`, siteOrigin);
  url.searchParams.set("token", token);
  return url.href;
}

export async function fetchDashcommerceSubscription(
  ctx: PluginContext,
  siteOrigin: string,
  token: string,
  config: MembershipsConfig,
): Promise<
  | { ok: true; subscription: DashcommercePublicSubscription }
  | { ok: false; error: string; status?: number }
> {
  if (!ctx.http) {
    return { ok: false, error: "network_unavailable" };
  }
  const pluginId = config.dashcommerce.pluginId;
  let response: Response;
  try {
    response = await ctx.http.fetch(dashcommerceStateUrl(siteOrigin, pluginId, token), {
      headers: { Accept: "application/json" },
      redirect: "error",
    });
  } catch {
    return { ok: false, error: "dashcommerce_unavailable" };
  }
  if (!response.ok) {
    return { ok: false, error: "dashcommerce_state_failed", status: response.status };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, error: "invalid_json" };
  }
  // DashCommerce Core returns the subscription in a named field. Keep flat responses
  // working for existing compatible providers.
  const record =
    body && typeof body === "object" && "subscription" in body ? body.subscription : body;
  const parsed = DashcommercePublicSubscriptionSchema.safeParse(record);
  if (!parsed.success) {
    return { ok: false, error: "unexpected_state_shape" };
  }
  return { ok: true, subscription: parsed.data };
}

export function subscriptionIsActive(
  subscription: DashcommercePublicSubscription,
  config: MembershipsConfig,
): boolean {
  return config.dashcommerce.activeStatuses.includes(subscription.status);
}
