import { z } from "../../shared/src/validated-storage.ts";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { createPluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import type { PluginRuntimeTestHost } from "@emdash-cms/plugin-test";

let host: PluginRuntimeTestHost | undefined;

afterEach(async () => {
  await host?.dispose();
  host = undefined;
});

describe("link catalog", () => {
  it("stores outbound URLs after publish", async () => {
    host = await createPluginRuntimeTestHost();
    await host.actions.plugin.activate();
    await host.fixtures.collection({
      slug: "posts",
      label: "Posts",
      fields: [
        { slug: "title", label: "Title", type: "string", required: true },
        { slug: "body", label: "Body", type: "text" },
      ],
    });

    const created = await host.actions.content.create("posts", {
      data: {
        title: "With link",
        body: "Read more at https://example.com/docs and https://other.test/x",
      },
    });
    if (!created.success) {
      throw new Error(created.error.message);
    }

    const entryId = created.data.item.id;
    const published = await host.actions.content.publish("posts", entryId);
    if (!published.success) {
      throw new Error(published.error.message);
    }

    await host.waitForDeferredTasks();

    const catalog = await host.transport.invokeRoute(
      "catalog",
      { collection: "posts", id: entryId },
      { method: "GET" },
    );
    expect(catalog).toEqual({
      urls: ["https://example.com/docs", "https://other.test/x"],
    });
  });

  it("backfills an existing published entry and removes its catalog on unpublish", async () => {
    host = await createPluginRuntimeTestHost();
    await host.actions.plugin.activate();
    await host.fixtures.collection({
      slug: "posts",
      label: "Posts",
      fields: [{ slug: "body", label: "Body", type: "text" }],
    });
    const published = await host.fixtures.content("posts", {
      slug: "existing-post",
      status: "published",
      publishedAt: new Date().toISOString(),
      data: { body: "See https://example.com/docs" },
    });
    const key = `lnk:entry:posts:${published.id}`;
    expect(await host.inspect.kv.get(key)).toBeNull();

    const task = (await host.inspect.scheduledTasks()).find(
      ({ name }) => name === "backfill-links",
    );
    expect(task).toBeDefined();
    await host.http.respond("https://example.com/docs", new Response(null, { status: 200 }));
    host.scheduled.setTime(new Date(Date.now() + 6 * 60_000));
    await host.scheduled.run();
    await host.waitForDeferredTasks();
    expect(await host.inspect.kv.get(key)).toMatchObject({ urls: ["https://example.com/docs"] });

    const unpublished = await host.actions.content.unpublish("posts", published.id);
    expect(unpublished.success).toBe(true);
    await host.waitForDeferredTasks();
    expect(await host.inspect.kv.get(key)).toBeNull();
  });

  it("groups a broken URL across published entries and links to the editors", async () => {
    host = await createPluginRuntimeTestHost();
    await host.actions.plugin.activate();
    await host.fixtures.collection({
      slug: "posts",
      label: "Posts",
      fields: [
        { slug: "title", label: "Title", type: "string", required: true },
        { slug: "body", label: "Body", type: "text" },
      ],
    });

    const firstUrl = "https://example.com/shared";
    const secondUrl = "https://example.com/single";
    await host.http.respond(firstUrl, new Response(null, { status: 404 }));
    await host.http.respond(secondUrl, new Response(null, { status: 410 }));
    const entryIds = [];
    for (const [title, body] of [
      ["First", firstUrl],
      ["Second", `${firstUrl} ${secondUrl}`],
    ]) {
      const created = await host.actions.content.create("posts", { data: { title, body } });
      if (!created.success) {
        throw new Error(created.error.message);
      }
      const { id } = created.data.item;
      entryIds.push(id);
      const result = await host.actions.content.publish("posts", id);
      expect(result.success).toBe(true);
    }
    await host.waitForDeferredTasks();

    const unchecked = await host.admin.loadPage("/link-monitor");
    expect(unchecked.blocks).toContainEqual(expect.objectContaining({ text: "Unchecked" }));
    await host.transport.invokeHook("cron", {
      name: "check-links",
      scheduledAt: new Date().toISOString(),
    });

    const page = await host.admin.loadPage("/link-monitor");
    const rows = page.blocks.filter((block) => block.type === "section");
    expect(rows.map(({ text }) => text)).toEqual([
      "https://example.com/shared · HTTP 404 · 2 published entries",
      "https://example.com/single · HTTP 410 · 1 published entry",
    ]);

    const details = await host.admin.act("/link-monitor", "entries", { value: { url: firstUrl } });
    const targets = details.blocks
      .flatMap((block) => (block.type === "actions" ? block.elements : []))
      .filter((element) => element.type === "link")
      .map(({ target }) => target);
    expect(targets).toEqual(
      expect.arrayContaining(entryIds.map((id) => ({ kind: "content", collection: "posts", id }))),
    );
    expect(targets).toHaveLength(2);

    const unpublished = await host.actions.content.unpublish("posts", entryIds[0]!);
    expect(unpublished.success).toBe(true);
    await host.waitForDeferredTasks();
    const updated = await host.admin.act("/link-monitor", "entries", { value: { url: firstUrl } });
    expect(updated.blocks).toContainEqual(
      expect.objectContaining({ elements: [expect.objectContaining({ label: "Second" })] }),
    );
    expect(JSON.stringify(updated.blocks)).not.toContain(entryIds[0]);
  });

  it("checks pending links on cron and exposes report", async () => {
    host = await createPluginRuntimeTestHost();
    await host.actions.plugin.activate();
    await host.fixtures.collection({
      slug: "posts",
      label: "Posts",
      fields: [
        { slug: "title", label: "Title", type: "string", required: true },
        { slug: "body", label: "Body", type: "text" },
      ],
    });

    await host.http.respond("https://example.com/docs", new Response(null, { status: 200 }));
    await host.http.respond("https://other.test/x", new Response(null, { status: 404 }));

    const created = await host.actions.content.create("posts", {
      data: {
        title: "Cron check",
        body: "See https://example.com/docs and https://other.test/x",
      },
    });
    if (!created.success) {
      throw new Error(created.error.message);
    }
    const entryId = created.data.item.id;
    const published = await host.actions.content.publish("posts", entryId);
    if (!published.success) {
      throw new Error(published.error.message);
    }
    await host.waitForDeferredTasks();

    const tasks = await host.inspect.scheduledTasks();
    expect(tasks.some((task) => task.name === "check-links")).toBe(true);

    await host.transport.invokeHook("cron", {
      name: "check-links",
      scheduledAt: new Date().toISOString(),
    });
    await host.waitForDeferredTasks();

    const report = await host.transport.invokeRoute(
      "report",
      { collection: "posts", id: entryId },
      { method: "GET" },
    );
    const { links } = z
      .object({
        links: z.array(z.object({ url: z.string(), statusCode: z.number(), ok: z.boolean() })),
      })
      .parse(report);
    expect(links).toHaveLength(2);
    const byUrl = Object.fromEntries(links.map((link) => [link.url, link]));
    expect(byUrl["https://example.com/docs"]?.ok).toBe(true);
    expect(byUrl["https://example.com/docs"]?.statusCode).toBe(200);
    expect(byUrl["https://other.test/x"]?.ok).toBe(false);
    expect(byUrl["https://other.test/x"]?.statusCode).toBe(404);
  });
});

it("paginates indexed issues and refreshes a published URL across scheduled ticks", async () => {
  const runtime = await createPluginRuntimeTestHost();
  host = runtime;
  await runtime.actions.plugin.activate();
  await runtime.fixtures.collection({
    slug: "posts",
    label: "Posts",
    fields: [
      { slug: "title", label: "Title", type: "string", required: true },
      { slug: "body", label: "Body", type: "text" },
    ],
  });
  const urls = Array.from({ length: 11 }, (_, offset) => `https://example.com/${10 + offset}`);
  const publish = async (slug: string, body: string) => {
    const created = await runtime.actions.content.create("posts", {
      slug,
      data: { title: slug, body },
    });
    if (!created.success) {
      throw new Error(created.error.message);
    }
    const { id } = created.data.item;
    const published = await runtime.actions.content.publish("posts", id);
    if (!published.success) {
      throw new Error(published.error.message);
    }
    return id;
  };
  const entryId = await publish("all-links", urls.join(" "));
  const sharedUrl = urls[0]!;
  const sharedId = await publish("shared-link", sharedUrl);
  await runtime.waitForDeferredTasks();

  const first = await runtime.admin.loadPage("/link-monitor");
  expect(first.blocks.filter(({ type }) => type === "section")).toHaveLength(10);
  expect(JSON.stringify(first.blocks)).toContain(`${sharedUrl} · 2 published entries`);
  const after = first.blocks
    .flatMap((block) => (block.type === "actions" ? block.elements : []))
    .find((element) => element.type === "button" && element.label === "Next");
  expect(after?.type).toBe("button");
  if (after?.type !== "button") {
    throw new Error("Next page button missing");
  }
  const next = await runtime.admin.act("/link-monitor", "report", { value: after.value });
  expect(next.blocks.filter(({ type }) => type === "section")).toHaveLength(1);
  expect(JSON.stringify(next.blocks)).toContain(urls.at(-1));

  const read = async (route: "report" | "catalog", id: string) => {
    const response = await runtime.actions.routes.request(route, {
      method: "GET",
      url: `https://plugin.test/_emdash/api/plugins/emdashjetpack-link-monitor-unrestricted/${route}?collection=posts&id=${id}`,
    });
    expect(response.status).toBe(200);
    const payload: unknown = await response.json();
    return payload;
  };
  const clock = Date.now();
  for (const [index, status] of [200, 404, 200].entries()) {
    for (const url of urls) {
      await runtime.http.respond(
        url,
        new Response(null, { status: url === sharedUrl ? status : 404 }),
      );
    }
    for (let batch = 0; batch < 2; batch++) {
      await runtime.transport.invokeHook("cron", {
        name: "check-links",
        scheduledAt: new Date(clock + (25 * index + batch) * 60 * 60_000).toISOString(),
      });
    }
    expect(await read("report", sharedId)).toMatchObject({
      success: true,
      data: { links: [{ url: sharedUrl, statusCode: status }] },
    });
  }

  for (const id of [entryId, sharedId]) {
    const unpublished = await runtime.actions.content.unpublish("posts", id);
    expect(unpublished.success).toBe(true);
    await runtime.waitForDeferredTasks();
    expect(await read("report", id)).toEqual({ success: true, data: { links: [] } });
    expect(await read("catalog", id)).toEqual({ success: true, data: { urls: [] } });
  }
  expect(await read("report", "missing")).toEqual({ success: true, data: { links: [] } });
  const before = runtime.http.requests().length;
  await runtime.transport.invokeHook("cron", {
    name: "check-links",
    scheduledAt: new Date(clock + 100 * 60 * 60_000).toISOString(),
  });
  expect(runtime.http.requests()).toHaveLength(before);
});

describe("internal links and SEO checklist", () => {
  it("backfills relative links, reports redirects and finds entries without incoming links", async () => {
    host = await createPluginRuntimeTestHost({
      site: { url: "https://example.com", trailingSlash: "never" },
    });
    await host.actions.plugin.activate();
    await host.fixtures.collection({
      slug: "posts",
      label: "Posts",
      urlPattern: "/posts/{slug}",
      fields: [{ slug: "body", label: "Body", type: "portableText" }],
    });
    const site = "https://example.com";
    const source = await host.fixtures.content("posts", {
      slug: "source",
      status: "published",
      publishedAt: new Date().toISOString(),
      data: {
        body: [
          {
            _type: "block",
            markDefs: [
              { _type: "link", _key: "direct", href: "./destination?from=source#details" },
              { _type: "link", _key: "moved", href: "/old" },
              { _type: "link", _key: "missing", href: "../missing#top" },
              { _type: "link", _key: "local", href: "#local" },
              { _type: "link", _key: "email", href: "mailto:editor@example.com" },
            ],
            children: [
              {
                _type: "span",
                text: "Links",
                marks: ["direct", "moved", "missing", "local", "email"],
              },
            ],
          },
        ],
      },
    });
    const destination = await host.fixtures.content("posts", {
      slug: "destination",
      status: "published",
      publishedAt: new Date().toISOString(),
      data: {},
    });
    const orphan = await host.fixtures.content("posts", {
      slug: "lonely",
      status: "published",
      publishedAt: new Date().toISOString(),
      data: {
        body: [
          {
            _type: "block",
            markDefs: [{ _key: "self", _type: "link", href: "/posts/lonely" }],
            children: [{ _type: "span", text: "Self link", marks: ["self"] }],
          },
        ],
      },
    });
    await host.http.respond(
      site + "/posts/destination?from=source",
      new Response(null, { status: 200 }),
    );
    await host.http.respond(
      site + "/old",
      new Response(null, { status: 301, headers: { Location: "/posts/destination" } }),
    );
    await host.http.respond(site + "/posts/destination", new Response(null, { status: 200 }));
    await host.http.respond(site + "/missing", new Response(null, { status: 404 }));
    await host.http.respond(site + "/posts/lonely", new Response(null, { status: 200 }));
    await host.transport.invokeHook("cron", {
      name: "check-links",
      scheduledAt: new Date().toISOString(),
    });

    expect(
      await host.transport.invokeRoute(
        "catalog",
        { collection: "posts", id: source.id },
        { method: "GET" },
      ),
    ).toEqual({
      urls: [site + "/posts/destination?from=source", site + "/old", site + "/missing"],
    });
    const report = await host.admin.loadPage("/link-monitor");
    expect(JSON.stringify(report.blocks)).toContain("Internal redirects");
    const details = await host.admin.act("/link-monitor", "entries", {
      value: { url: site + "/old" },
    });
    expect(JSON.stringify(details.blocks)).toContain(source.id);
    expect(JSON.stringify(details.blocks)).toContain(
      "Redirects to https://example.com/posts/destination",
    );

    const orphans = await host.admin.act("/link-monitor", "orphans");
    expect(JSON.stringify(orphans.blocks)).toContain(orphan.id);
    expect(JSON.stringify(orphans.blocks)).not.toContain(destination.id);

    await host.actions.content.unpublish("posts", source.id);
    await host.waitForDeferredTasks();
    const updated = await host.admin.act("/link-monitor", "orphans");
    expect(JSON.stringify(updated.blocks)).toContain(destination.id);
    expect(JSON.stringify(updated.blocks)).not.toContain(source.id);
  });

  it("rebuilds incoming links on origin changes and reactivation", async () => {
    const firstSite = "https://first.example";
    const nextSite = "https://next.example";
    host = await createPluginRuntimeTestHost({ site: { url: firstSite } });
    await host.actions.plugin.activate();
    await host.fixtures.collection({
      slug: "posts",
      label: "Posts",
      urlPattern: "/posts/{slug}",
      fields: [{ slug: "body", label: "Body", type: "portableText" }],
    });
    const source = await host.fixtures.content("posts", {
      slug: "with-link",
      status: "published",
      publishedAt: new Date().toISOString(),
      data: {
        body: [
          {
            _type: "block",
            markDefs: [{ _type: "link", _key: "target", href: "./destination" }],
            children: [{ _type: "span", text: "Open destination", marks: ["target"] }],
          },
        ],
      },
    });
    const target = await host.fixtures.content("posts", {
      slug: "destination",
      status: "published",
      publishedAt: new Date().toISOString(),
      data: {},
    });
    const backfill = () =>
      host!.transport.invokeHook("cron", {
        name: "backfill-links",
        scheduledAt: new Date().toISOString(),
      });
    const incoming = async () => JSON.stringify(await host!.inspect.storage.list("incoming_links"));
    const orphanReport = async () =>
      JSON.stringify((await host!.admin.act("/link-monitor", "orphans")).blocks);

    await backfill();
    expect(await incoming()).toContain(firstSite + "/posts/destination");
    expect(await orphanReport()).not.toContain(target.id);
    await host.fixtures.site({ url: nextSite });
    await host.restart();
    await backfill();
    const moved = await incoming();
    expect(moved).toContain(nextSite + "/posts/destination");
    expect(moved).not.toContain(firstSite);
    expect(await orphanReport()).not.toContain(target.id);

    await host.actions.plugin.deactivate();
    const unpublished = await host.actions.content.unpublish("posts", source.id);
    expect(unpublished.success).toBe(true);
    await host.waitForDeferredTasks();
    await host.actions.plugin.activate();
    await backfill();
    expect(await orphanReport()).toContain(target.id);
    expect(await orphanReport()).not.toContain(source.id);
  });

  it("starts a new scan when reactivated during a paginated backfill", async () => {
    host = await createPluginRuntimeTestHost({ site: { url: "https://example.com" } });
    await host.actions.plugin.activate();
    await host.fixtures.collection({
      slug: "posts",
      label: "Posts",
      urlPattern: "/posts/{slug}",
      fields: [{ slug: "body", label: "Body", type: "portableText" }],
    });
    const date = new Date().toISOString();
    const target = await host.fixtures.content("posts", {
      slug: "earliest",
      status: "published",
      publishedAt: date,
      data: {},
    });
    for (let index = 0; index < 5; index++) {
      await host.fixtures.content("posts", {
        slug: `source-${index}`,
        status: "published",
        publishedAt: date,
        data: {
          body: [
            {
              _type: "block",
              markDefs: [{ _type: "link", _key: "target", href: "./earliest" }],
              children: [{ _type: "span", text: "Open destination", marks: ["target"] }],
            },
          ],
        },
      });
    }
    const backfill = () =>
      host!.transport.invokeHook("cron", {
        name: "backfill-links",
        scheduledAt: new Date().toISOString(),
      });
    const incomingRows = () => host!.inspect.storage.list("incoming_links");

    await backfill();
    const interruptedRows = await incomingRows();
    expect(interruptedRows.length).toBeGreaterThan(0);
    expect(interruptedRows.length).toBeLessThan(5);
    const previousGenerations = interruptedRows.map(
      ({ data }) => z.object({ generation: z.string() }).parse(data).generation,
    );

    await host.actions.plugin.deactivate();
    await host.actions.plugin.activate();
    await backfill();
    await backfill();
    const completedRows = await incomingRows();
    expect(completedRows).toHaveLength(5);
    for (const { data } of completedRows) {
      expect(previousGenerations).not.toContain(
        z.object({ generation: z.string() }).parse(data).generation,
      );
    }
    const orphans = await host.admin.act("/link-monitor", "orphans");
    expect(JSON.stringify(orphans.blocks)).not.toContain(target.id);
  });

  it("shows saved-entry description, image and known link findings in the editor", async () => {
    host = await createPluginRuntimeTestHost({ site: { url: "https://example.com" } });
    await host.actions.plugin.activate();
    await host.fixtures.collection({
      slug: "posts",
      label: "Posts",
      supports: ["seo", "revisions"],
      fields: [
        { slug: "title", label: "Title", type: "string" },
        { slug: "excerpt", label: "Excerpt", type: "text" },
        { slug: "body", label: "Body", type: "portableText" },
      ],
    });
    const badUrl = "https://example.com/posts/broken";
    const entry = await host.fixtures.content("posts", {
      slug: "review",
      status: "published",
      publishedAt: new Date().toISOString(),
      data: {
        excerpt: "Duplicate summary",
        body: [
          { _type: "block", children: [{ _type: "span", text: badUrl }] },
          { _type: "image", src: "https://example.com/photo.jpg" },
          { _type: "image", src: "https://example.com/decorative.jpg", alt: "" },
        ],
      },
    });
    const duplicate = await host.fixtures.content("posts", {
      slug: "duplicate",
      status: "published",
      publishedAt: new Date().toISOString(),
      data: { title: "Duplicate post", excerpt: "Duplicate summary" },
    });
    const draft = await host.fixtures.content("posts", {
      slug: "draft",
      status: "draft",
      data: {
        body: [
          {
            _type: "block",
            markDefs: [{ _type: "link", _key: "relative", href: "./broken" }],
            children: [{ _type: "span", text: "Broken link in draft", marks: ["relative"] }],
          },
        ],
      },
    });
    await host.http.respond(badUrl, new Response(null, { status: 410 }));
    await host.http.respond("https://example.com/photo.jpg", new Response(null, { status: 200 }));
    await host.http.respond(
      "https://example.com/decorative.jpg",
      new Response(null, { status: 200 }),
    );
    await host.transport.invokeHook("cron", {
      name: "check-links",
      scheduledAt: new Date().toISOString(),
    });

    const review = await host.admin.loadEditorPanel("seo-checklist", "posts", entry.id);
    expect(JSON.stringify(review.blocks)).toContain(duplicate.id);
    expect(JSON.stringify(review.blocks)).toContain("block 2 in body");
    expect(JSON.stringify(review.blocks)).not.toContain("block 3 in body");
    expect(JSON.stringify(review.blocks)).toContain("HTTP 410");
    const staged = await host.actions.content.update("posts", entry.id, {
      data: { excerpt: "Updated summary ready for review", body: [] },
    });
    expect(staged.success).toBe(true);
    const stagedReview = await host.admin.loadEditorPanel("seo-checklist", "posts", entry.id);
    expect(JSON.stringify(stagedReview.blocks)).not.toContain(duplicate.id);
    expect(JSON.stringify(stagedReview.blocks)).not.toContain("HTTP 410");
    const empty = await host.admin.loadEditorPanel("seo-checklist", "posts", draft.id);
    expect(JSON.stringify(empty.blocks)).toContain("Add a description");
    expect(JSON.stringify(empty.blocks)).toContain("HTTP 410");
  });
});
