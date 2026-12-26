import { afterEach, describe, expect, it } from "vite-plus/test";

import { createPluginTestHost } from "@emdash-cms/plugin-test";
import type { PluginTestHost } from "@emdash-cms/plugin-test";

let host: PluginTestHost | undefined;

afterEach(async () => {
  await host?.dispose();
  host = undefined;
});

describe("health route", () => {
  it("returns ok through the sandbox host", async () => {
    host = await createPluginTestHost();
    const result = await host.invokeRoute("health");
    expect(result).toEqual({ ok: true, pluginId: "emdashjetpack" });
  });
});

describe("beacon route", () => {
  it("accepts a valid analytics payload", async () => {
    host = await createPluginTestHost();
    const result = await host.invokeRoute("beacon", {
      path: "/blog/hello",
    });
    expect(result).toEqual({ accepted: true });
  });
});
