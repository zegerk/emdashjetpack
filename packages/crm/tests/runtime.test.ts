import { z } from "../../shared/src/validated-storage.ts";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { createPluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import type { PluginRuntimeTestHost } from "@emdash-cms/plugin-test";

let host: PluginRuntimeTestHost | undefined;

afterEach(async () => {
  await host?.dispose();
  host = undefined;
});

describe("CRM storage", () => {
  it("persists a lead in declared plugin storage", async () => {
    host = await createPluginRuntimeTestHost();
    await host.actions.plugin.activate();

    const result = await host.actions.routes.request("leads", {
      headers: { Origin: "https://plugin.test" },
      body: {
        email: "lead@example.com",
        name: "Lead Example",
        source: "runtime-test",
        tags: ["beta"],
      },
    });
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ success: true, data: { ok: true, created: true } });

    const contacts = await host.inspect.storage.list<{ email: string; stage: string }>("contacts");
    expect(contacts).toHaveLength(1);
    expect(contacts[0]?.data.email).toBe("lead@example.com");
    expect(contacts[0]?.data.stage).toBe("lead");

    const again = await host.actions.routes.request("leads", {
      headers: { Origin: "https://plugin.test" },
      body: {
        email: "lead@example.com",
        source: "runtime-test",
        tags: ["newsletter"],
      },
    });
    expect(await again.json()).toMatchObject({
      success: true,
      data: { ok: true, created: false, contactId: contacts[0]?.id },
    });
  });
  it("merges concurrent lead updates without replacing the existing contact", async () => {
    const runtime = await createPluginRuntimeTestHost();
    host = runtime;
    await runtime.actions.plugin.activate();
    const leadResult = z.object({
      success: z.boolean(),
      data: z.object({ ok: z.boolean(), contactId: z.string() }),
    });
    const submit = async (email: string, tag: string) => {
      const response = await runtime.actions.routes.request("leads", {
        headers: { Origin: "https://plugin.test" },
        body: { email, tags: [tag] },
      });
      const payload: unknown = await response.json();
      return leadResult.parse(payload);
    };

    const first = await submit("lead@example.com", "initial");
    const accepted = await Promise.all([
      submit("Lead@Example.com", "second"),
      submit("lead@example.com", "third"),
      submit("lead@example.com", "fourth"),
    ]);
    for (const result of accepted) {
      expect(result).toMatchObject({
        success: true,
        data: { ok: true, contactId: first.data.contactId },
      });
    }
    const rows = await runtime.inspect.storage.list("contacts");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.data).toMatchObject({
      tags: expect.arrayContaining(["initial", "second", "third", "fourth"]),
      timeline: expect.arrayContaining([
        expect.objectContaining({ type: "created" }),
        expect.objectContaining({ type: "form_submit" }),
      ]),
    });
    expect(z.object({ timeline: z.array(z.unknown()) }).parse(rows[0]?.data).timeline).toHaveLength(
      4,
    );
  });

  it("creates only one contact when the first submissions arrive together", async () => {
    const runtime = await createPluginRuntimeTestHost();
    host = runtime;
    await runtime.actions.plugin.activate();
    const leadResult = z.object({
      data: z.object({ ok: z.boolean(), created: z.boolean(), contactId: z.string() }),
    });
    const results = await Promise.all(
      ["one", "two", "three"].map(async (tag) => {
        const response = await runtime.actions.routes.request("leads", {
          headers: { Origin: "https://plugin.test" },
          body: { email: "New@example.com", tags: [tag] },
        });
        const payload: unknown = await response.json();
        return leadResult.parse(payload);
      }),
    );
    expect(results.filter(({ data }) => data?.created)).toHaveLength(1);
    const [contact, duplicate] = await runtime.inspect.storage.list("contacts");
    expect(duplicate).toBeUndefined();
    expect(contact?.data).toMatchObject({
      email: "new@example.com",
      tags: expect.arrayContaining(["one", "two", "three"]),
      timeline: expect.arrayContaining([expect.objectContaining({ type: "created" })]),
    });
    expect(results.every(({ data }) => data?.ok && data.contactId === contact?.id)).toBe(true);
  });

  it("retains accepted notes and discards filled honeypot submissions", async () => {
    host = await createPluginRuntimeTestHost();
    await host.actions.plugin.activate();
    const submit = (body: Record<string, string>) =>
      host!.actions.routes.request("leads", {
        headers: { Origin: "https://plugin.test" },
        body,
      });
    const spam = await submit({ email: "spam@example.com", website_url: "https://example.com" });
    expect(await spam.json()).toMatchObject({ data: { ok: false, error: "spam_rejected" } });
    const invalid = await submit({ email: "invalid" });
    expect(await invalid.json()).toMatchObject({ data: { ok: false, error: "invalid_payload" } });
    expect(await host.inspect.storage.list("contacts")).toHaveLength(0);
    const lead = await submit({ email: "lead@example.com", notes: "Follow up about the beta" });
    expect(await lead.json()).toMatchObject({ data: { ok: true } });
    expect((await host.inspect.storage.list("contacts"))[0]?.data).toMatchObject({
      timeline: expect.arrayContaining([
        { type: "note", summary: "Follow up about the beta", at: expect.any(String) },
      ]),
    });
  });
});
