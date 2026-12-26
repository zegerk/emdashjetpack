import { z } from "../../shared/src/validated-storage.ts";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { createPluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import type { PluginRuntimeTestHost } from "@emdash-cms/plugin-test";

import { STORAGE_KEYS } from "../../shared/src/index.ts";

let host: PluginRuntimeTestHost | undefined;

afterEach(async () => {
  await host?.dispose();
  host = undefined;
});

describe("DashCommerce verification", () => {
  it("marks an active DashCommerce subscription as active", async () => {
    host = await createPluginRuntimeTestHost();
    await host.actions.plugin.activate();

    const token = "sub-token-example-123456789012345678901234567890";
    const stateUrl = `https://plugin.test/_emdash/api/plugins/dashcommerce/subscriptions/state?token=${encodeURIComponent(token)}`;
    await host.http.respond(
      stateUrl,
      new Response(
        JSON.stringify({
          subscription: {
            id: "sub_123",
            status: "active",
            currency: "usd",
            unitAmount: 1000,
            interval: "month",
            intervalCount: 1,
            currentPeriodEnd: 1_700_000_000,
            cancelAtPeriodEnd: false,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const result = await host.actions.routes.request("verify", {
      method: "GET",
      url: `https://plugin.test/_emdash/api/plugins/emdashjetpack-memberships/verify?token=${encodeURIComponent(token)}`,
    });
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({
      success: true,
      data: {
        ok: true,
        active: true,
        subscription: { id: "sub_123", status: "active" },
      },
    });
  });

  it("reports an active member session from session-check", async () => {
    host = await createPluginRuntimeTestHost();
    await host.actions.plugin.activate();

    const token = "sub-token-example-123456789012345678901234567890";
    const stateUrl = `https://plugin.test/_emdash/api/plugins/dashcommerce/subscriptions/state?token=${encodeURIComponent(token)}`;
    await host.http.respond(
      stateUrl,
      new Response(JSON.stringify({ id: "sub_456", status: "active" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const session = await host.actions.routes.request("session", {
      method: "POST",
      body: { token },
    });
    expect(session.status).toBe(200);
    const sessionBody = z
      .object({
        success: z.boolean(),
        data: z.object({ sessionToken: z.string() }),
      })
      .parse(await session.json());
    expect(sessionBody.success).toBe(true);

    const check = await host.actions.routes.request("session-check", {
      method: "GET",
      url: `https://plugin.test/_emdash/api/plugins/emdashjetpack-memberships/session-check?sessionToken=${encodeURIComponent(sessionBody.data.sessionToken)}`,
    });
    expect(check.status).toBe(200);
    expect(await check.json()).toMatchObject({
      success: true,
      data: { ok: true, active: true, subscriptionId: "sub_456", status: "active" },
    });
  });

  it("applies the configured session lifetime and gates existing sessions by accepted status", async () => {
    const runtime = await createPluginRuntimeTestHost();
    host = runtime;
    await runtime.actions.plugin.activate();
    const save = (values: Record<string, string | number>) =>
      runtime.admin.submit("/memberships", "save-memberships", values);
    expect(
      (await save({ "session-ttl": 300, "dashcommerce:activeStatuses": "trialing" })).toast?.type,
    ).toBe("success");
    expect((await save({ "dashcommerce:pluginId": "invalid/provider" })).toast?.type).toBe("error");

    const token = "fixture-subscription-token";
    await runtime.http.respond(
      `https://plugin.test/_emdash/api/plugins/dashcommerce/subscriptions/state?token=${token}`,
      Response.json({ subscription: { id: "fixture", status: "trialing" } }),
    );
    const before = Date.now();
    const response = await runtime.actions.routes.request("session", { body: { token } });
    const { data } = await response.json();
    expect(data.ok).toBe(true);
    expect(Date.parse(data.expiresAt)).toBeGreaterThanOrEqual(before + 300_000);
    expect(Date.parse(data.expiresAt)).toBeLessThanOrEqual(Date.now() + 300_000);

    await save({ "dashcommerce:activeStatuses": "active" });
    const check = await runtime.actions.routes.request("session-check", {
      method: "GET",
      url: `https://plugin.test/_emdash/api/plugins/emdashjetpack-memberships/session-check?sessionToken=${data.sessionToken}`,
    });
    expect(await check.json()).toMatchObject({ data: { active: false, reason: "inactive" } });
  });
});

it("fails closed for inactive, expired, and malformed sessions or an unavailable provider", async () => {
  const runtime = await createPluginRuntimeTestHost();
  host = runtime;
  await runtime.actions.plugin.activate();
  const token = "fixture-subscription-token";
  const stateUrl = `https://plugin.test/_emdash/api/plugins/dashcommerce/subscriptions/state?token=${token}`;
  const check = async (sessionToken: string) => {
    const response = await runtime.actions.routes.request("session-check", {
      method: "GET",
      url: `https://plugin.test/_emdash/api/plugins/emdashjetpack-memberships/session-check?sessionToken=${sessionToken}`,
    });
    const payload: unknown = await response.json();
    return payload;
  };
  for (const [key, status, expiresAt, outcome] of [
    ["cancelled", "cancelled", "2099-01-01T00:00:00.000Z", { active: false, reason: "inactive" }],
    ["expired", "active", "2000-01-01T00:00:00.000Z", { active: false, reason: "expired" }],
    ["malformed", "active", "invalid", { ok: false, error: "invalid_session" }],
  ] as const) {
    await runtime.fixtures.plugin.kv(STORAGE_KEYS.membershipSession(key), {
      subscriptionId: "test",
      status,
      expiresAt,
    });
    await expect(check(key)).resolves.toMatchObject({ data: outcome });
  }
  expect(await runtime.inspect.kv.get(STORAGE_KEYS.membershipSession("expired"))).toBeNull();

  const exchange = async () => {
    const response = await runtime.actions.routes.request("session", {
      method: "POST",
      body: { token },
    });
    const payload: unknown = await response.json();
    return payload;
  };
  await runtime.http.respond(
    stateUrl,
    Response.json({ subscription: { id: "fixture", status: "cancelled" } }),
  );
  await expect(exchange()).resolves.toMatchObject({
    data: { ok: false, error: "subscription_inactive" },
  });
  await runtime.http.respond(stateUrl, new Response(null, { status: 503 }));
  await expect(exchange()).resolves.toMatchObject({
    data: { ok: false, error: "dashcommerce_state_failed" },
  });
  expect(await runtime.inspect.kv.list()).toHaveLength(2);
});
