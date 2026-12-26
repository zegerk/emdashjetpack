import { afterEach, describe, expect, it } from "vite-plus/test";

import { createPluginTestHost } from "@emdash-cms/plugin-test";
import type { PluginTestHost } from "@emdash-cms/plugin-test";

let host: PluginTestHost | undefined;

afterEach(async () => {
  await host?.dispose();
  host = undefined;
});

describe("crm health route", () => {
  it("returns ok through the sandbox host", async () => {
    host = await createPluginTestHost();
    const result = await host.invokeRoute("health");
    expect(result).toEqual({ ok: true, pluginId: "emdashjetpack-crm" });
  });
});

describe("leads route", () => {
  it("creates a contact from a valid lead submission", async () => {
    host = await createPluginTestHost();
    const result = await host.invokeRoute("leads", {
      email: "alex@example.com",
      name: "Alex",
      source: "test",
    });
    expect(result).toMatchObject({ ok: true, created: true });
    expect(result).toMatchObject({ contactId: expect.any(String) });
  });
});
