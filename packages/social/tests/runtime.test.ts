import { afterEach, expect, it } from "vite-plus/test";
import { createPluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import type { PluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { sha256Hex } from "../../shared/src/index.ts";
import { SYNDICATE_TASK } from "../src/modules/deliver.js";
import type { SocialDelivery } from "../src/modules/queue.js";

const accepted = "https://webhook.example.test/accepted";
const rejected = "https://webhook.example.test/retry";
let host: PluginRuntimeTestHost | undefined;

afterEach(async () => {
  await host?.dispose();
  host = undefined;
});

it("delivers a published post to two webhooks and retries only the unacknowledged destination", async () => {
  const runtime = await createPluginRuntimeTestHost();
  host = runtime;
  await runtime.actions.plugin.activate();
  await runtime.fixtures.collection({
    slug: "posts",
    label: "Posts",
    urlPattern: "/posts/{slug}",
    fields: [{ slug: "title", label: "Title", type: "string", required: true }],
  });
  const config = await runtime.admin.submit("/social", "save-social", {
    enabled: true,
    destinations: `news ${accepted}\narchive ${rejected}`,
  });
  expect(config.toast?.type).toBe("success");
  expect(JSON.stringify(config.blocks)).not.toMatch(/Bluesky|Mastodon|LinkedIn/);

  const created = await runtime.actions.content.create("posts", {
    slug: "hello-social",
    data: { title: "Hello social" },
  });
  if (!created.success) {
    throw new Error(created.error.message);
  }
  const { id } = created.data.item;
  const published = await runtime.actions.content.publish("posts", id);
  if (!published.success) {
    throw new Error(published.error.message);
  }
  await runtime.waitForDeferredTasks();
  expect(await runtime.inspect.content.publicUrl("posts", id)).toContain("/posts/hello-social");

  const getJobs = () => runtime.inspect.storage.list<SocialDelivery>("deliveries");
  expect((await getJobs()).map(({ data }) => data.status)).toEqual(["pending", "pending"]);
  await runtime.http.respond(accepted, new Response(null, { status: 204 }));
  for (let attempt = 0; attempt < 3; attempt++) {
    await runtime.http.respond(rejected, new Response(null, { status: 503 }));
  }
  const clock = Date.now();
  const run = (minutes: number) =>
    runtime.transport.invokeHook("cron", {
      name: SYNDICATE_TASK,
      scheduledAt: new Date(clock + minutes * 60_000).toISOString(),
    });
  await Promise.all([run(0), run(0)]);
  expect((await getJobs()).map(({ data }) => [data.destination, data.status])).toEqual(
    expect.arrayContaining([
      ["news", "delivered"],
      ["archive", "pending"],
    ]),
  );
  await runtime.restart();
  await run(2);
  await run(5);
  await run(10);

  const requests = runtime.http.requests();
  const successful = requests.filter(({ url }) => url === accepted);
  expect(successful).toHaveLength(1);
  expect(successful[0]?.method).toBe("POST");
  const sent = JSON.parse(new TextDecoder().decode(successful[0]?.body));
  expect(sent).toMatchObject({ destination: "news", entryId: id, title: "Hello social" });
  expect(new URL(sent.url).searchParams.get("utm_content")).toBe("news");
  expect(new URL(sent.url).searchParams.get("utm_source")).toBe("jetpack");
  expect(successful[0]?.headers["idempotency-key"]).toBe(sent.id);

  const retries = requests.filter(({ url }) => url === rejected);
  expect(retries).toHaveLength(3);
  expect(new Set(retries.map(({ headers }) => headers["idempotency-key"])).size).toBe(1);
  expect(
    (await getJobs()).map(({ data }) => [data.destination, data.status, data.attempts]),
  ).toEqual(
    expect.arrayContaining([
      ["news", "delivered", 1],
      ["archive", "failed", 3],
    ]),
  );
  const page = await runtime.admin.loadPage("/social");
  expect(JSON.stringify(page.blocks)).toContain(
    "archive · Hello social · failed · 3 attempt(s) · HTTP 503",
  );

  const [job] = await getJobs();
  await runtime.fixtures.plugin.storage("deliveries", job!.id, {
    ...job!.data,
    status: "sending",
    dueAt: 0,
  });
  await run(20);
  expect(await runtime.inspect.storage.get("deliveries", job!.id)).toMatchObject({
    status: "uncertain",
  });
  const missing = {
    ...job!.data,
    destination: "news",
    endpointHash: await sha256Hex(accepted),
    entryId: "not-published",
    status: "pending",
    attempts: 0,
    dueAt: 0,
  };
  await runtime.fixtures.plugin.storage("deliveries", "missing", missing);
  await run(21);
  expect(await runtime.inspect.storage.get("deliveries", "missing")).toMatchObject({
    status: "failed",
    attempts: 0,
    unavailableReason: "entry_unpublished",
  });

  await runtime.fixtures.collection({
    slug: "internal",
    label: "Internal",
    routable: false,
    fields: [{ slug: "title", label: "Title", type: "string" }],
  });
  const internal = await runtime.fixtures.content("internal", {
    status: "published",
    data: { title: "Internal" },
  });
  const waiting = { ...missing, collection: "internal", entryId: internal.id };
  await runtime.fixtures.plugin.storage("deliveries", "waiting", waiting);
  await run(21);
  expect(await runtime.inspect.storage.get("deliveries", "waiting")).toMatchObject({
    status: "pending",
    attempts: 0,
    dueAt: clock + 22 * 60_000,
  });
  await runtime.admin.submit("/social", "save-social", { enabled: false });
  await run(23);
  expect(await runtime.inspect.storage.get("deliveries", "waiting")).toMatchObject({
    status: "pending",
    attempts: 0,
    dueAt: clock + 22 * 60_000,
  });
  await runtime.fixtures.plugin.storage("deliveries", "expired", {
    ...waiting,
    createdAt: new Date(clock - 24 * 60 * 60_000).toISOString(),
  });
  await runtime.admin.submit("/social", "save-social", { enabled: true });
  await run(24);
  expect(await runtime.inspect.storage.get("deliveries", "expired")).toMatchObject({
    status: "failed",
    attempts: 0,
    unavailableReason: "public_url_unavailable",
  });
  await runtime.admin.submit("/social", "save-social", { enabled: true, destinations: "" });
  await run(26);
  expect(await runtime.inspect.storage.get("deliveries", "waiting")).toMatchObject({
    status: "failed",
    attempts: 0,
  });
  expect(runtime.http.requests()).toHaveLength(4);
});
