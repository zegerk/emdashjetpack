import { z } from "../../shared/src/validated-storage.js";
import type { BlockResponse } from "@emdash-cms/blocks/server";
import { createPluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import type { PluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

let host: PluginRuntimeTestHost;
const contacts = "/contacts";
const companies = "/companies";
const segments = "/segments";
const tasks = "/tasks";

beforeEach(async () => {
  host = await createPluginRuntimeTestHost();
  await host.actions.plugin.activate();
});
afterEach(async () => host.dispose());

async function lead(email: string, tags: Array<string> = []) {
  const result = await host.actions.routes.request("leads", { body: { email, tags } });
  const body = await result.json();
  expect(body.data).toMatchObject({ ok: true });
  return z.object({ data: z.object({ contactId: z.string() }) }).parse(body).data.contactId;
}

function buttonValue(response: BlockResponse, actionId: string) {
  const elements = response.blocks.flatMap((block) => {
    if (block.type === "actions") {
      return block.elements;
    }
    if (block.type === "section" && block.accessory) {
      return [block.accessory];
    }
    return [];
  });
  const button = elements.find((item) => item.type === "button" && item.action_id === actionId);
  return button?.type === "button" ? button.value : undefined;
}

it("assigns one company from the contact screen and preserves the link through new lead activity", async () => {
  expect(JSON.stringify(await host.admin.loadPage(companies))).toContain("CRM companies");
  await host.admin.submit(companies, "company-create", { name: "Northstar Systems" });
  const [company] = await host.inspect.storage.list("companies");
  const id = await lead("buyer@example.test");
  const picker = await host.admin.act(contacts, "company-picker", { value: { id } });
  const assignment = buttonValue(picker, "company-assign");
  expect(assignment).toMatchObject({ id, companyId: company?.id });
  const linked = await host.admin.act(contacts, "company-assign", { value: assignment });
  expect(linked.toast).toMatchObject({ type: "success" });
  await lead("buyer@example.test", ["returning"]);
  const stale = await host.admin.act(contacts, "company-assign", { value: assignment });
  expect(stale.toast).toMatchObject({ type: "error" });
  expect(await host.inspect.storage.get("contacts", id)).toMatchObject({
    companyId: company?.id,
    tags: ["returning"],
  });
  expect(
    JSON.stringify(await host.admin.act(companies, "company-open", { value: { id: company?.id } })),
  ).toContain("buyer@example.test");

  const companyView = await host.admin.act(companies, "company-open", {
    value: { id: company?.id },
  });
  const segmentForm = await host.admin.act(companies, "segment-new", {
    value: buttonValue(companyView, "segment-new"),
  });
  const create = segmentForm.blocks.find((block) => block.type === "form");
  expect(create?.submit.action_id).toBe(`segment-create:${company?.id}`);
  const cohort = await host.admin.submit(companies, create!.submit.action_id, {
    name: "Northstar contacts",
    companyOnly: true,
  });
  expect(JSON.stringify(cohort)).toContain("buyer@example.test");

  const changed = await host.admin.act(contacts, "company-picker", { value: { id } });
  const clear = changed.blocks
    .flatMap((block) => (block.type === "actions" ? block.elements : []))
    .find((item) => item.type === "button" && item.label === "Remove primary company");
  expect(clear?.type).toBe("button");
  await host.admin.act(contacts, "company-assign", {
    value: clear?.type === "button" ? clear.value : undefined,
  });
  expect(await host.inspect.storage.get("contacts", id)).not.toHaveProperty("companyId");
});

it("evaluates saved all/any conditions against current contacts and synced orders", async () => {
  expect(JSON.stringify(await host.admin.loadPage(segments))).toContain("CRM segments");
  const id = await lead("buyer@example.test", ["pilot"]);
  await lead("second@example.test", ["pilot"]);
  await lead("regular@example.test");
  const all = await host.admin.submit(segments, "segment-create", {
    name: "Pilot orders",
    mode: "all",
    tag: "Pilot",
    orders: "yes",
  });
  expect(JSON.stringify(all)).toContain("No contacts match this segment.");
  const [segment] = await host.inspect.storage.list("segments");
  await host.fixtures.plugin.storage("commerce_orders", "dashcommerce:order-1", { contactId: id });
  const after = await host.admin.act(segments, "segment-open", { value: { id: segment?.id } });
  expect(JSON.stringify(after)).toContain("buyer@example.test");
  expect(JSON.stringify(after)).not.toContain("second@example.test");

  const any = await host.admin.submit(segments, "segment-create", {
    name: "Pilot or regular",
    mode: "any",
    tag: "pilot",
    email: "regular@",
  });
  const result = JSON.stringify(any);
  expect(result).toContain("buyer@example.test");
  expect(result).toContain("second@example.test");
  expect(result).toContain("regular@example.test");
});

it("creates contact tasks, hides selected tasks from the agenda, and sends just one staff reminder", async () => {
  const user = await host.fixtures.user({ email: "crm-staff@example.test", role: "admin" });
  const id = await lead("buyer@example.test");
  const starts = new Date(Date.now() + 3 * 86_400_000);
  const startsIso = starts.toISOString();
  const fields = {
    title: "Follow up with buyer",
    day: startsIso.slice(0, 10),
    time: startsIso.slice(11, 16),
    assignee: user.email,
    showInAgenda: false,
    reminder: true,
  };
  const saved = await host.admin.submit(contacts, `task-create:${id}:`, fields);
  expect(saved.toast).toMatchObject({ type: "success" });
  const complete = await host.admin.submit(tasks, "task-create::", {
    ...fields,
    title: "Already done",
  });
  const completed = await host.admin.act(tasks, "task-status", {
    value: buttonValue(complete, "task-status"),
  });
  expect(JSON.stringify(completed)).toContain("Completed");
  expect(JSON.stringify(await host.admin.loadPage(tasks))).toContain("No tasks match");
  expect(
    JSON.stringify(await host.admin.submit(tasks, "task-filter::", { visibility: "all" })),
  ).toContain(fields.title);
  expect(
    JSON.stringify(await host.admin.act(contacts, "task-list", { value: { contactId: id } })),
  ).toContain(fields.title);

  await host.restart();
  host.scheduled.setTime(new Date(starts.getTime() - 86_400_000 + 2 * 60_000));
  await host.scheduled.run();
  await host.waitForDeferredTasks();
  await host.transport.invokeHook("cron", {
    name: "crm-task-reminders",
    scheduledAt: new Date(starts.getTime() - 86_400_000 + 3 * 60_000).toISOString(),
  });
  const emails = await host.inspect.email();
  expect(emails).toHaveLength(1);
  expect(emails[0]).toMatchObject({ to: "crm-staff@example.test", subject: "CRM task reminder" });
  expect(JSON.stringify(emails[0])).not.toContain("buyer@example.test");
});
