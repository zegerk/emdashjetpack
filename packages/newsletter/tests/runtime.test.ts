import { afterEach, describe, expect, it } from "vite-plus/test";

import { createPluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import type { PluginRuntimeTestHost } from "@emdash-cms/plugin-test";

import { STORAGE_KEYS } from "../../shared/src/index.ts";
import { DIGEST_TASK } from "../src/modules/digest.js";

let host: PluginRuntimeTestHost | undefined;

afterEach(async () => {
  await host?.dispose();
  host = undefined;
});

async function subscribe(host: PluginRuntimeTestHost, email: string) {
  const response = await host.actions.routes.request("subscribe", {
    headers: { Origin: "https://plugin.test" },
    body: { email, listId: "default" },
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ success: true, data: { ok: true, status: "pending" } });

  const messages = await host.inspect.email();
  const url = String(messages.at(-1)?.text).match(/https:\/\/[^\s]+/)?.[0];
  if (!url) {
    throw new Error("Confirmation email did not contain a link");
  }
  return url;
}

function submitAction(host: PluginRuntimeTestHost, action: string, token: string) {
  return host.actions.routes.request("subscription-action", {
    headers: { Origin: "https://plugin.test" },
    rawBody: new URLSearchParams({ action, token }),
  });
}

describe("double opt-in", () => {
  it("keeps email link visits read-only and confirms only the current token on POST", async () => {
    host = await createPluginRuntimeTestHost();
    await host.actions.plugin.activate();

    const first = new URL(await subscribe(host, "reader@example.com"));
    const latest = new URL(await subscribe(host, "reader@example.com"));
    const visit = await host.actions.routes.request("confirm", { method: "GET", url: latest.href });
    expect(visit.status).toBe(303);
    expect(visit.headers.get("Location")).toMatch(/^\/jetpack\/newsletter\?action=confirm/);

    const pending = await host.inspect.storage.list<{ status: string; unsubscribeToken: string }>(
      "subscribers",
    );
    expect(pending).toHaveLength(1);
    expect(pending[0]?.data.status).toBe("pending");

    const superseded = await submitAction(host, "confirm", first.searchParams.get("token")!);
    expect(superseded.headers.get("Location")).toBe("/jetpack/newsletter?result=invalid");
    const confirmed = await submitAction(host, "confirm", latest.searchParams.get("token")!);
    expect(confirmed.status).toBe(303);
    expect(confirmed.headers.get("Location")).toBe("/jetpack/newsletter?result=confirmed");
    expect(await host.inspect.storage.get("subscribers", pending[0]!.id)).toMatchObject({
      status: "confirmed",
    });

    const requestSubscription = async (listId: string) => {
      const response = await host!.actions.routes.request("subscribe", {
        headers: { Origin: "https://plugin.test" },
        body: { email: "Reader@example.com", listId },
      });
      expect(response.status).toBe(200);
      const payload: unknown = await response.json();
      return payload;
    };
    await expect(requestSubscription("default")).resolves.toMatchObject({
      data: { ok: true, status: "confirmed" },
    });
    await expect(requestSubscription("another")).resolves.toMatchObject({
      data: { ok: false, error: "list_mismatch" },
    });
    expect(await host.inspect.email()).toHaveLength(2);

    const unsubscribeToken = pending[0]!.data.unsubscribeToken;
    await host.actions.routes.request("unsubscribe", {
      method: "GET",
      url: `https://plugin.test/_emdash/api/plugins/emdashjetpack-newsletter/unsubscribe?token=${unsubscribeToken}`,
    });
    expect(await host.inspect.storage.get("subscribers", pending[0]!.id)).toMatchObject({
      status: "confirmed",
    });
    const unsubscribed = await submitAction(host, "unsubscribe", unsubscribeToken);
    expect(unsubscribed.headers.get("Location")).toBe("/jetpack/newsletter?result=unsubscribed");
    expect(await host.inspect.storage.get("subscribers", pending[0]!.id)).toMatchObject({
      status: "unsubscribed",
    });
    await expect(requestSubscription("another")).resolves.toMatchObject({
      data: { ok: false, error: "list_mismatch" },
    });
    const resubscription = new URL(await subscribe(host, "Reader@example.com"));
    expect(await host.inspect.storage.get("subscribers", pending[0]!.id)).toMatchObject({
      listId: "default",
      status: "pending",
    });
    expect(
      (await submitAction(host, "unsubscribe", unsubscribeToken)).headers.get("Location"),
    ).toBe("/jetpack/newsletter?result=invalid");
    expect(
      (await submitAction(host, "confirm", resubscription.searchParams.get("token")!)).headers.get(
        "Location",
      ),
    ).toBe("/jetpack/newsletter?result=confirmed");
  });

  it("renders the newsletter admin dashboard", async () => {
    host = await createPluginRuntimeTestHost();
    await host.actions.plugin.activate();

    await host.transport.invokeRoute("subscribe", {
      email: "admin-test@example.com",
      listId: "default",
    });

    const page = await host.admin.loadPage("/newsletter");
    expect(page.blocks.some((block) => block.type === "header")).toBe(true);
    const context = page.blocks
      .filter((block) => block.type === "context")
      .map((block) => String((block as { text?: string }).text ?? ""));
    expect(context.join(" ")).toMatch(/Pending/);
  });

  it("accepts standalone form signup and keeps action links read-only until submitted", async () => {
    host = await createPluginRuntimeTestHost();
    await host.actions.plugin.activate();
    const postForm = (email: string, website_url = "") =>
      host!.actions.routes.request("subscribe-form", {
        headers: { Origin: "https://plugin.test" },
        rawBody: new URLSearchParams({ email, website_url }),
      });
    expect((await postForm("reader@example.com")).status).toBe(503);

    const signupPage = "/newsletter/";
    const save = (value: string) =>
      host!.admin.submit("/newsletter", "save-signup-page", { "signup-page": value });
    const saved = await save(signupPage);
    expect(saved.toast?.type).toBe("success");
    const snippet = saved.blocks.find((block) => block.type === "code")?.code;
    expect(snippet).toContain(
      'action="/_emdash/api/plugins/emdashjetpack-newsletter/subscribe-form"',
    );
    expect(snippet).toContain(
      'action="/_emdash/api/plugins/emdashjetpack-newsletter/subscription-action"',
    );
    for (const path of [
      "//other.example",
      "/x/../_emdash/admin",
      "/newsletter?next=//other.example",
    ]) {
      expect((await save(path)).toast?.type).toBe("error");
    }

    const fragment = `${signupPage}#jetpack-newsletter?`;
    expect((await postForm("invalid")).headers.get("Location")).toBe(
      `${fragment}result=invalid-email`,
    );
    expect((await postForm("spam@example.com", "filled")).headers.get("Location")).toBe(
      `${fragment}result=signup-received`,
    );
    expect(await host.inspect.email()).toHaveLength(0);
    const signup = await postForm("Reader@example.com");
    expect(signup.status).toBe(303);
    expect(signup.headers.get("Location")).toBe(`${fragment}result=signup-received`);
    const [mail] = await host.inspect.email();
    const url = new URL(String(mail?.text).match(/https:\/\/[^\s]+/)![0]);
    const confirmToken = url.searchParams.get("token")!;
    const [pending] = await host.inspect.storage.list<{ status: string; unsubscribeToken: string }>(
      "subscribers",
    );
    expect(pending?.data.status).toBe("pending");

    const visit = await host.actions.routes.request("confirm", { method: "GET", url: url.href });
    expect(visit.headers.get("Location")).toBe(`${fragment}action=confirm&token=${confirmToken}`);
    expect(await host.inspect.storage.get("subscribers", pending!.id)).toMatchObject({
      status: "pending",
    });
    expect((await submitAction(host, "confirm", confirmToken)).headers.get("Location")).toBe(
      `${fragment}result=confirmed`,
    );
    expect((await postForm("reader@example.com")).headers.get("Location")).toBe(
      `${fragment}result=signup-received`,
    );
    expect(await host.inspect.email()).toHaveLength(1);

    const unsubscribeToken = pending!.data.unsubscribeToken;
    const unsubscribe = await host.actions.routes.request("unsubscribe", {
      method: "GET",
      url: new URL(`./unsubscribe?token=${unsubscribeToken}`, url).href,
    });
    expect(unsubscribe.headers.get("Location")).toBe(
      `${fragment}action=unsubscribe&token=${unsubscribeToken}`,
    );
    expect(await host.inspect.storage.get("subscribers", pending!.id)).toMatchObject({
      status: "confirmed",
    });
    expect(
      (await submitAction(host, "unsubscribe", unsubscribeToken)).headers.get("Location"),
    ).toBe(`${fragment}result=unsubscribed`);
    expect(await host.inspect.storage.get("subscribers", pending!.id)).toMatchObject({
      status: "unsubscribed",
    });
  });

  it("queues a publish digest, then sends it once through the scheduled task", async () => {
    host = await createPluginRuntimeTestHost();
    await host.actions.plugin.activate();
    await host.fixtures.collection({
      slug: "posts",
      label: "Posts",
      fields: [{ slug: "title", label: "Title", type: "string", required: true }],
    });

    const settings = await host.admin.submit("/newsletter", "save-newsletter", {
      "digest:enabled": true,
      "digest:max-recipients": 1,
    });
    expect(settings.toast?.type).toBe("success");

    const url = new URL(await subscribe(host, "digest@example.com"));
    const confirmed = await submitAction(host, "confirm", url.searchParams.get("token")!);
    expect(confirmed.headers.get("Location")).toBe("/jetpack/newsletter?result=confirmed");
    await host.fixtures.plugin.storage("subscribers", "zz-over-limit", {
      email: "overflow@example.com",
      listId: "default",
      status: "confirmed",
      unsubscribeToken: "a".repeat(48),
      createdAt: "2099-01-01T00:00:00.000Z",
      updatedAt: "2099-01-01T00:00:00.000Z",
    });

    const created = await host.actions.content.create("posts", {
      data: { title: "Digest me" },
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

    expect(await host.inspect.email()).toHaveLength(1);
    const jobs = await host.inspect.storage.list("digest_jobs");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.data).toMatchObject({ status: "queued", sent: 0, omittedByLimit: 1 });
    expect(await host.inspect.scheduledTasks()).toContainEqual(
      expect.objectContaining({ name: DIGEST_TASK }),
    );
    await host.restart();
    host.scheduled.setTime(new Date(Date.now() + 2 * 60_000));
    await host.scheduled.run();
    await host.waitForDeferredTasks();

    const run = () =>
      host!.transport.invokeHook("cron", {
        name: DIGEST_TASK,
        scheduledAt: new Date().toISOString(),
      });
    await run();
    await run();
    const [completed] = await host.inspect.storage.list("digest_jobs");
    expect(completed?.data).toMatchObject({ status: "completed", sent: 1, pending: [] });
    expect(await host.inspect.email()).toHaveLength(2);
    const page = await host.admin.loadPage("/newsletter");
    expect(JSON.stringify(page.blocks)).toContain(
      "Pending: 0 · Delivered: 1 · Failed: 0 · Uncertain: 0",
    );
    expect(JSON.stringify(page.blocks)).toContain("Over recipient limit: 1");

    const messages = await host.inspect.email();
    const digest = messages.find((message) => String(message.subject).includes("Digest me"));
    expect(String(digest?.text)).toMatch(/Unsubscribe: https:\/\//);
  });
});

it("recovers a digest after a restart without resending an uncertain attempt or emailing ineligible recipients", async () => {
  const runtime = await createPluginRuntimeTestHost();
  host = runtime;
  await runtime.actions.plugin.activate();
  await runtime.fixtures.collection({
    slug: "posts",
    label: "Posts",
    urlPattern: "/posts/{slug}",
    fields: [{ slug: "title", label: "Title", type: "string", required: true }],
  });
  const entry = await runtime.fixtures.content("posts", {
    slug: "published",
    status: "published",
    data: { title: "Published digest" },
  });
  const hidden = await runtime.fixtures.content("posts", {
    slug: "draft",
    status: "draft",
    data: { title: "Unpublished digest" },
  });
  const start = new Date().toISOString();
  await runtime.fixtures.plugin.setting(STORAGE_KEYS.newsletterConfig(), {
    digest: { enabled: true },
  });
  for (const [id, status] of [
    ["cancelled", "unsubscribed"],
    ["eligible", "confirmed"],
    ["restricted", "confirmed"],
  ]) {
    await runtime.fixtures.plugin.storage("subscribers", id!, {
      email: `${id}@example.com`,
      ...(id === "restricted" && { locale: "nl" }),
      listId: "default",
      unsubscribeToken: "fixture",
      status,
      createdAt: start,
      updatedAt: start,
    });
  }
  const job = {
    collection: "posts",
    entryId: entry.id,
    title: "Published digest",
    listId: "default",
    createdAt: start,
    status: "queued",
    claimedUntil: Date.now() - 1000,
    pending: [
      { id: "cancelled", attempts: 0 },
      { id: "eligible", attempts: 0 },
      { id: "restricted", attempts: 0 },
    ],
    inFlight: { id: "interrupted", attempts: 1 },
    sent: 1,
    failed: 0,
    skipped: 0,
    uncertain: 0,
  };
  await runtime.fixtures.plugin.storage("digest_jobs", "recovering", job);
  await runtime.fixtures.plugin.storage("digest_jobs", "unpublished", {
    ...job,
    entryId: hidden.id,
    title: "Unpublished digest",
    inFlight: null,
    sent: 0,
  });
  await runtime.restart();
  for (let run = 0; run < 3; run++) {
    await runtime.transport.invokeHook("cron", { name: DIGEST_TASK, scheduledAt: start });
  }
  expect(await runtime.inspect.email()).toEqual([
    expect.objectContaining({ to: "eligible@example.com" }),
  ]);
  expect(await runtime.inspect.storage.get("digest_jobs", "recovering")).toMatchObject({
    status: "completed",
    sent: 2,
    skipped: 2,
    uncertain: 1,
    inFlight: null,
  });
  expect(await runtime.inspect.storage.get("digest_jobs", "unpublished")).toMatchObject({
    status: "completed",
    sent: 0,
    skipped: 3,
    uncertain: 0,
    inFlight: null,
  });
  const page = await runtime.admin.loadPage("/newsletter");
  expect(JSON.stringify(page.blocks)).toContain(
    "Delivered: 2 · Failed: 0 · Uncertain: 1 · Skipped: 2",
  );
});

it("filters confirmed readers by the published entry's locale before applying the cap", async () => {
  const runtime = await createPluginRuntimeTestHost({
    i18n: { defaultLocale: "en", locales: ["en", "fr"] },
  });
  host = runtime;
  await runtime.actions.plugin.activate();
  await runtime.fixtures.collection({
    slug: "posts",
    label: "Posts",
    fields: [{ slug: "title", label: "Title", type: "string", required: true }],
  });
  await runtime.fixtures.plugin.setting(STORAGE_KEYS.newsletterConfig(), {
    signupPage: "/news",
    digest: { enabled: true, maxRecipients: 2 },
  });
  const headers = { Origin: "https://plugin.test" };
  for (const locale of ["en", "FR", "fr-CA"]) {
    const email = locale.toLowerCase() + "@example.com";
    if (locale === "FR") {
      await runtime.actions.routes.request("subscribe-form", {
        headers,
        rawBody: new URLSearchParams({ email, locale }),
      });
    } else {
      await runtime.actions.routes.request("subscribe", { headers, body: { email, locale } });
    }
    const mail = (await runtime.inspect.email()).at(-1);
    const token = String(mail?.text).match(/token=([a-f0-9]+)/)?.[1];
    if (!token) {
      throw new Error("Missing confirmation token");
    }
    await submitAction(runtime, "confirm", token);
  }
  await runtime.actions.routes.request("subscribe", {
    headers,
    body: { email: "fr@example.com", locale: "en" },
  });
  await runtime.fixtures.plugin.storage("subscribers", "legacy", {
    email: "legacy@example.com",
    listId: "default",
    status: "confirmed",
    unsubscribeToken: "a".repeat(48),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const draft = await runtime.fixtures.content("posts", {
    locale: "fr",
    slug: "bonjour",
    status: "draft",
    data: { title: "Bonjour" },
  });
  const published = await runtime.actions.content.publish("posts", draft.id);
  if (!published.success) {
    throw new Error(published.error.message);
  }
  await runtime.waitForDeferredTasks();
  const [job] = await runtime.inspect.storage.list("digest_jobs");
  expect(job?.data).toMatchObject({ locale: "fr", omittedByLimit: 0 });
  await runtime.transport.invokeHook("cron", {
    name: DIGEST_TASK,
    scheduledAt: new Date().toISOString(),
  });
  const messages = (await runtime.inspect.email()).slice(3);
  expect(messages.map((mail) => mail.to)).toEqual(["fr@example.com", "legacy@example.com"]);
});
