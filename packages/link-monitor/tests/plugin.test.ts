import { afterEach, describe, expect, it } from "vite-plus/test";

import { createPluginTestHost } from "@emdash-cms/plugin-test";
import type { PluginTestHost } from "@emdash-cms/plugin-test";

let host: PluginTestHost | undefined;

afterEach(async () => {
  await host?.dispose();
  host = undefined;
});

describe("health route", () => {
  it("returns scoped policy metadata", async () => {
    host = await createPluginTestHost();
    const result = await host.invokeRoute("health");
    expect(result).toMatchObject({
      ok: true,
      pluginId: "emdashjetpack-link-monitor",
      network: true,
      networkPolicy: "allowlist",
    });
  });
});
