import { once } from "node:events";
import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { createPluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import type { PluginRuntimeTestHost } from "@emdash-cms/plugin-test";

import { fetchJetpackRelatedPosts } from "../../astro/src/related-posts.ts";
import { sha256Hex, STORAGE_KEYS } from "../../shared/src/index.ts";
import { RELATED_BACKFILL_TASK } from "../src/modules/related-posts.js";

let host: PluginRuntimeTestHost | undefined;

afterEach(async () => {
  await host?.dispose();
  host = undefined;
});

describe("runtime integration", () => {
  it("indexes a published post for related posts", async () => {
    host = await createPluginRuntimeTestHost();
    await host.actions.plugin.activate();
    await host.fixtures.collection({
      slug: "posts",
      label: "Posts",
      fields: [{ slug: "title", label: "Title", type: "string", required: true }],
    });

    const created = await host.actions.content.create("posts", {
      data: { title: "Hello world" },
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

    const indexed = await host.inspect.kv.get(STORAGE_KEYS.relatedIndexEntry("posts", entryId));
    expect(indexed).toMatchObject({
      collection: "posts",
      id: entryId,
      title: "Hello world",
    });
    expect(indexed).toMatchObject({ slug: expect.any(String) });
  });

  it("ranks related posts by shared taxonomy terms", async () => {
    host = await createPluginRuntimeTestHost();
    await host.actions.plugin.activate();
    await host.fixtures.collection({
      slug: "posts",
      label: "Posts",
      fields: [{ slug: "title", label: "Title", type: "string", required: true }],
    });
    await host.fixtures.taxonomyDefinition({
      name: "tag",
      label: "Tags",
      collections: ["posts"],
    });
    await host.fixtures.taxonomy({
      name: "tag",
      slug: "news",
      label: "News",
    });

    const createEntry = async (title: string) => {
      const created = await host!.actions.content.create("posts", {
        data: { title },
        taxonomies: { tag: ["news"] },
      });
      if (!created.success) {
        throw new Error(created.error.message);
      }
      const entryId = created.data.item.id;
      const published = await host!.actions.content.publish("posts", entryId);
      if (!published.success) {
        throw new Error(published.error.message);
      }
      return entryId;
    };

    const postA = await createEntry("Post A");
    const postB = await createEntry("Post B");
    await host.waitForDeferredTasks();

    const url = `https://plugin.test/_emdash/api/plugins/emdashjetpack/related?id=${postA}`;
    const related = await host.actions.routes.request("related", { method: "GET", url });
    expect(await related.clone().json()).toMatchObject({
      success: true,
      data: {
        items: [{ id: postB, score: 1, url: await host.inspect.content.publicUrl("posts", postB) }],
      },
    });

    const runtime = host;
    const listener = createServer((request, response) => {
      const route = new URL(request.url ?? "/", "https://plugin.test");
      void runtime.actions.routes
        .request("related", { method: "GET", url: route.href })
        .then(async (result) => {
          response.writeHead(result.status, { "Content-Type": "application/json" });
          response.end(await result.text());
        })
        .catch((error: unknown) => {
          response.destroy(error instanceof Error ? error : new Error(String(error)));
        });
    });
    listener.listen(0, "127.0.0.1");
    try {
      await once(listener, "listening");
      const address = listener.address();
      if (!address || typeof address === "string") {
        throw new Error("The test HTTP server failed to bind a TCP port");
      }
      expect(
        await fetchJetpackRelatedPosts(`http://127.0.0.1:${address.port}`, postA),
      ).toMatchObject([{ id: postB, title: "Post B", score: 1 }]);
    } finally {
      const closed = once(listener, "close");
      listener.close();
      await closed;
    }

    const unpublished = await host.actions.content.unpublish("posts", postB);
    expect(unpublished.success).toBe(true);
    await host.waitForDeferredTasks();
    expect(await host.inspect.kv.get(STORAGE_KEYS.relatedIndexEntry("posts", postB))).toBeNull();
    const refreshed = await host.actions.routes.request("related", { method: "GET", url });
    expect(await refreshed.json()).toMatchObject({ success: true, data: { items: [] } });
  });

  it("backfills posts published while Related posts was switched off", async () => {
    const runtime = await createPluginRuntimeTestHost();
    host = runtime;
    await runtime.actions.plugin.activate();
    await runtime.fixtures.collection({
      slug: "posts",
      label: "Posts",
      fields: [{ slug: "title", label: "Title", type: "string", required: true }],
    });
    const runBackfill = async () => {
      const task = (await runtime.inspect.scheduledTasks()).find(
        ({ name }) => name === RELATED_BACKFILL_TASK,
      );
      expect(task).toBeDefined();
      runtime.scheduled.setTime(new Date(Date.parse(String(task!.nextRunAt)) + 1000));
      await runtime.scheduled.run();
      await runtime.waitForDeferredTasks();
    };
    const setRelated = (enabled: boolean) =>
      runtime.admin.submit("/jetpack", "save-modules", { "module:related-posts": enabled });

    await runBackfill();
    expect(await runtime.inspect.scheduledTasks()).not.toContainEqual(
      expect.objectContaining({ name: RELATED_BACKFILL_TASK }),
    );
    await setRelated(false);
    const created = await runtime.actions.content.create("posts", {
      data: { title: "Published while disabled" },
    });
    if (!created.success) {
      throw new Error(created.error.message);
    }
    const { id } = created.data.item;
    expect((await runtime.actions.content.publish("posts", id)).success).toBe(true);
    await runtime.waitForDeferredTasks();
    const key = STORAGE_KEYS.relatedIndexEntry("posts", id);
    expect(await runtime.inspect.kv.get(key)).toBeNull();

    await setRelated(true);
    await runBackfill();
    expect(await runtime.inspect.kv.get(key)).toMatchObject({
      id,
      title: "Published while disabled",
    });
  });

  it("suggests a new public destination from a saved draft without changing it", async () => {
    host = await createPluginRuntimeTestHost({ site: { url: "https://publication.example" } });
    await host.actions.plugin.activate();
    await host.fixtures.collection({
      slug: "posts",
      label: "Posts",
      urlPattern: "/posts/{slug}",
      fields: [
        { slug: "title", label: "Title", type: "string", required: true },
        { slug: "body", label: "Body", type: "portableText" },
      ],
    });
    await host.fixtures.taxonomyDefinition({ name: "tag", label: "Tags", collections: ["posts"] });
    await host.fixtures.taxonomy({ name: "tag", slug: "news", label: "News" });

    const create = async (title: string, body: Array<unknown> = []) => {
      const result = await host!.actions.content.create("posts", {
        data: { title, body },
        taxonomies: { tag: ["news"] },
      });
      if (!result.success) {
        throw new Error(result.error.message);
      }
      return result.data.item;
    };
    const linked = await create("Already linked");
    const suggested = await create("Suggested");
    await host.actions.content.publish("posts", linked.id);
    await host.actions.content.publish("posts", suggested.id);
    await host.waitForDeferredTasks();
    const draft = await create("Draft", [
      {
        _type: "block",
        markDefs: [{ _type: "link", _key: "target", href: "./already-linked" }],
        children: [{ _type: "span", text: "A link", marks: ["target"] }],
      },
    ]);
    const panel = await host.admin.loadEditorPanel("internal-link-suggestions", "posts", draft.id);
    const body = JSON.stringify(panel.blocks);
    expect(body).toContain(await host.inspect.content.publicUrl("posts", suggested.id));
    expect(body).not.toContain("/posts/already-linked");
    expect((await host.inspect.content.get("posts", draft.id))?.status).toBe("draft");
  });

  it("counts concurrent HTTP beacons without dropping accepted views", async () => {
    const runtime = await createPluginRuntimeTestHost();
    host = runtime;
    await runtime.actions.plugin.activate();
    const path = "/blog/concurrent";
    const date = new Date().toISOString().slice(0, 10);
    const responses = await Promise.all(
      Array.from({ length: 6 }, () =>
        runtime.actions.routes.request("beacon", {
          headers: { Origin: "https://plugin.test" },
          body: { path },
        }),
      ),
    );
    for (const response of responses) {
      expect(await response.json()).toEqual({ success: true, data: { accepted: true } });
    }
    const key = STORAGE_KEYS.analyticsDailyRollup(date, await sha256Hex(path));
    expect(await runtime.inspect.kv.get(key)).toMatchObject({ path, views: 6 });
  });

  it("prunes old analytics rollups and stores only the pathname", async () => {
    host = await createPluginRuntimeTestHost();
    await host.actions.plugin.activate();
    const old = STORAGE_KEYS.analyticsDailyRollup("2000-01-01", "old");
    await host.fixtures.plugin.kv(old, { path: "/old", views: 5, date: "2000-01-01" });
    const response = await host.actions.routes.request("beacon", {
      headers: { Origin: "https://plugin.test" },
      body: { path: "/article?utm_source=example#heading" },
    });
    expect(await response.json()).toEqual({ success: true, data: { accepted: true } });
    const date = new Date().toISOString().slice(0, 10);
    const current = STORAGE_KEYS.analyticsDailyRollup(date, await sha256Hex("/article"));
    await host.transport.invokeHook("cron", { name: "prune-analytics" });
    expect(await host.inspect.kv.get(old)).toBeNull();
    expect(await host.inspect.kv.get(current)).toMatchObject({ path: "/article", views: 1 });
    const page = await host.admin.loadPage("/jetpack");
    expect(page.blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "header", text: "Pageviews today (UTC)" }),
        expect.objectContaining({ type: "context", text: "1 total pageviews" }),
        expect.objectContaining({ type: "context", text: "/article · 1" }),
      ]),
    );
  });

  it("guides add-on setup from the Jetpack admin page and retains settings", async () => {
    host = await createPluginRuntimeTestHost();
    await host.actions.plugin.activate();

    const page = await host.admin.loadPage("/jetpack");
    expect(page.blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "header", text: "Jetpack Setup" }),
        expect.objectContaining({ type: "header", text: "Install add-ons from npm" }),
        expect.objectContaining({
          type: "section",
          text: expect.stringContaining("astro.config.mjs"),
          accessory: expect.objectContaining({
            label: "npm setup guide",
            target: expect.objectContaining({
              url: "https://github.com/emdashJetpack/emdashjetpack/blob/main/README.md#install-add-ons-from-npm",
            }),
          }),
        }),
        expect.objectContaining({
          type: "actions",
          elements: expect.arrayContaining([
            expect.objectContaining({
              label: "Configure the allowlisted npm install",
              target: expect.objectContaining({
                url: expect.stringContaining(
                  "link-monitor/README.md#configure-an-npm-installation",
                ),
              }),
            }),
          ]),
        }),
        expect.objectContaining({
          type: "section",
          text: expect.stringMatching(/^CRM\n\nnpm install @emdashjetpack\/crm\n/),
          accessory: expect.objectContaining({
            label: "Open CRM in Registry",
            target: expect.objectContaining({
              kind: "external",
              url: expect.stringMatching(
                /\/_emdash\/admin\/plugins\/registry\/did%3Aplc%3A[^/]+\/emdashjetpack-crm$/,
              ),
            }),
          }),
        }),
        expect.objectContaining({
          type: "section",
          text: expect.stringMatching(
            /^Newsletter\n\n[\s\S]*\n\nEmDash Registry name @[^/]+\/emdashjetpack-newsletter\.$/,
          ),
          accessory: expect.objectContaining({
            label: "Open Newsletter in Registry",
            target: {
              kind: "external",
              url: expect.stringMatching(
                /\/_emdash\/admin\/plugins\/registry\/did%3Aplc%3A[^/]+\/emdashjetpack-newsletter$/,
              ),
            },
          }),
        }),
        expect.objectContaining({ type: "form" }),
      ]),
    );
    for (const [installTarget, activation] of [
      ["crm", "LeadCaptureForm.astro"],
      ["newsletter", "save its path as Signup page path"],
      ["link-monitor@0.6", "the same allowedHosts list"],
      ["link-monitor-unrestricted@0.6", "unrestricted outbound network access"],
      ["memberships", "PaywallGate.astro"],
      ["ai", "Create translated draft"],
      ["social", "named HTTPS webhook"],
    ] as const) {
      const section = page.blocks.find(
        (block) =>
          block.type === "section" &&
          block.text.includes(`\n\nnpm install @emdashjetpack/${installTarget}\n\n`),
      );
      expect(section).toMatchObject({ type: "section", text: expect.stringContaining(activation) });
    }
  });
});
