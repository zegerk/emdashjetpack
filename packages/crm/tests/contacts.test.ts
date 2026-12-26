import { createPluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import type { PluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

let host: PluginRuntimeTestHost;
const page = "/contacts";
const contactFields = {
  email: "ops@example.com",
  name: "Casey",
  stage: "lead",
  tags: "site",
  note: "",
};

beforeEach(async () => {
  host = await createPluginRuntimeTestHost();
  await host.actions.plugin.activate();
});

afterEach(async () => {
  await host?.dispose();
});

describe("CRM admin", () => {
  it("fences contact reads and mutations with the host's admin authorization and CSRF checks", async () => {
    const body = { page, type: "form_submit", action_id: "create", values: contactFields };
    const user = {
      id: "editor",
      email: "editor@example.com",
      name: "Editor",
      role: 40,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    for (const credentials of [
      { headers: { "X-EmDash-Request": "1" } },
      { user, headers: { "X-EmDash-Request": "1" } },
      { user: { ...user, role: 50 }, headers: { "X-EmDash-Request": "0" } },
    ]) {
      const denied = await host.actions.routes.request("admin", { body, ...credentials });
      expect([401, 403]).toContain(denied.status);
      const read = await host.actions.routes.request("admin", {
        body: { page, type: "page_load" },
        ...credentials,
      });
      expect([401, 403]).toContain(read.status);
    }
    expect(await host.inspect.storage.list("contacts")).toHaveLength(0);
  });

  it("opens a captured lead, records follow-up, and rejects edits to a stale revision", async () => {
    const lead = await host.actions.routes.request("leads", {
      body: { email: "OPS@EXAMPLE.COM", name: "Web visitor", tags: ["site"] },
    });
    const {
      data: { contactId: id },
    } = await lead.json();
    const list = await host.admin.loadPage(page);
    expect(JSON.stringify(list)).toContain("Web visitor");
    const details = await host.admin.act(page, "open", { value: { id } });
    const form = details.blocks.find((block) => block.type === "form");
    expect(form?.submit.label).toBe("Save contact");
    const edit = {
      ...contactFields,
      stage: "qualified",
      tags: "site | follow-up",
      note: "Called the lead.",
    };
    const saved = await host.admin.submit(page, form!.submit.action_id, edit);
    expect(saved.toast).toMatchObject({ type: "success" });

    const stale = await host.admin.submit(page, form!.submit.action_id, {
      ...edit,
      stage: "customer",
    });
    expect(stale.toast).toMatchObject({ type: "error" });
    await host.actions.routes.request("leads", {
      body: { email: "ops@example.com", name: "New self-reported name", tags: ["returning"] },
    });

    const [stored] = await host.inspect.storage.list("contacts");
    expect(stored).toMatchObject({
      id,
      data: {
        name: "Casey",
        stage: "qualified",
        tags: ["site", "follow-up", "returning"],
        timeline: [
          { type: "created" },
          { type: "stage_change", summary: "Lead → Qualified" },
          { type: "note", summary: "Called the lead." },
          { type: "form_submit" },
        ],
      },
    });
    expect(
      JSON.stringify(
        await host.admin.submit(page, "filter", { email: "OPS@", stage: "qualified" }),
      ),
    ).toContain("Casey");
    expect(JSON.stringify(await host.admin.submit(page, "filter", { stage: "lead" }))).toContain(
      "No contacts found.",
    );
  });

  it("paginates a filtered contact list without dropping or repeating records", async () => {
    const rows = Array.from(
      { length: 18 },
      (_, i) => `team${String(i).padStart(2, "0")}@example.com,Lead`,
    );
    const imported = await host.admin.submit(page, "import", {
      csv: ["Email,Status", ...rows].join("\n"),
    });
    expect(imported.toast).toMatchObject({ type: "success" });
    const first = await host.admin.submit(page, "filter", { email: "team", stage: "lead" });
    const nav = first.blocks.flatMap((block) => (block.type === "actions" ? block.elements : []));
    const next = nav.find((element) => element.type === "button" && element.label === "Next page");
    expect(first.blocks.filter(({ type }) => type === "section")).toHaveLength(15);
    expect(next?.type).toBe("button");
    const second = await host.admin.act(page, "page", {
      value: next?.type === "button" ? next.value : undefined,
    });
    expect(second.blocks.filter(({ type }) => type === "section")).toHaveLength(3);
    expect(JSON.stringify(second)).toContain("team17@example.com");
    expect(JSON.stringify(second)).not.toContain("team14@example.com");
  });

  it("maps a WordPress export and skips re-imported rows and existing CRM contacts", async () => {
    const created = await host.admin.submit(page, "create", contactFields);
    expect(created.toast).toMatchObject({ type: "success" });
    const csv =
      '\uFEFFID,Email,First Name,Last Name,Status,Tags\r\n42,NEW@EXAMPLE.COM,"Taylor, Jr.",Sato,Customer,client|renewal\r\n43,OPS@EXAMPLE.COM,Other,Name,Customer,client';
    const imported = await host.admin.submit(page, "import", { csv });
    expect(imported.toast).toEqual({
      type: "success",
      message: "Imported: 1. Existing contacts skipped: 1.",
    });
    await host.restart();
    const retried = await host.admin.submit(page, "import", { csv });
    expect(retried.toast).toEqual({
      type: "success",
      message: "Imported: 0. Existing contacts skipped: 2.",
    });
    const stored = (await host.inspect.storage.list("contacts")).map(({ data }) => data);
    expect(stored).toHaveLength(2);
    expect(stored).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          email: "new@example.com",
          name: "Taylor, Jr. Sato",
          stage: "customer",
          tags: ["client", "renewal"],
          source: "wordpress",
          wordpress: { contactId: "42", status: "Customer" },
        }),
        expect.objectContaining({
          email: "ops@example.com",
          name: "Casey",
          stage: "lead",
          tags: ["site"],
        }),
      ]),
    );
  });

  it("rejects an invalid import batch before creating any contacts", async () => {
    const csv = "Email,Status\nvalid@example.com,Lead\ninvalid@example.com,Custom status";
    const rejected = await host.admin.submit(page, "import", { csv });
    expect(JSON.stringify(rejected)).toContain("Contact row 2 has an invalid stage.");
    expect(await host.inspect.storage.list("contacts")).toHaveLength(0);
  });
});
