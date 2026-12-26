import { createPluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { expect, it } from "vite-plus/test";

import { STORAGE_KEYS } from "../../shared/src/index.ts";
import { DIGEST_TASK, recordDigestFailure } from "../src/modules/digest.js";

it("queues a retry only while the recipient has attempts remaining", () => {
  const job: { pending: Array<{ id: string; attempts: number }>; failed: number } = {
    pending: [{ id: "six", attempts: 2 }],
    failed: 0,
  };
  recordDigestFailure(job, { id: "two", attempts: 1 });
  expect(job.pending).toEqual([
    { id: "six", attempts: 2 },
    { id: "two", attempts: 1 },
  ]);
  expect(job.pending.shift()).toEqual({ id: "six", attempts: 2 });
  recordDigestFailure(job, { id: "six", attempts: 3 });
  expect(job).toEqual({ pending: [{ id: "two", attempts: 1 }], failed: 1 });
});

it("bounds a digest batch and prevents concurrent runs from sending duplicates", async () => {
  const host = await createPluginRuntimeTestHost();
  try {
    await host.actions.plugin.activate();
    await host.fixtures.plugin.setting(STORAGE_KEYS.newsletterConfig(), {
      digest: { enabled: true },
    });
    await host.fixtures.collection({
      slug: "posts",
      label: "Posts",
      fields: [{ slug: "title", label: "Title", type: "string", required: true }],
    });
    const entry = await host.fixtures.content("posts", {
      slug: "digest-post",
      status: "published",
      data: { title: "A post" },
    });
    const recipients = ["one", "two", "three", "four", "five", "six"];
    const timestamp = new Date().toISOString();
    for (const id of recipients) {
      await host.fixtures.plugin.storage("subscribers", id, {
        email: `${id}@example.com`,
        listId: "default",
        status: "confirmed",
        unsubscribeToken: "fixture",
        createdAt: timestamp,
        updatedAt: timestamp,
      });
    }
    await host.fixtures.plugin.storage("digest_jobs", "job", {
      collection: "posts",
      entryId: entry.id,
      title: "A post",
      listId: "default",
      createdAt: timestamp,
      status: "queued",
      claimedUntil: 0,
      pending: recipients.map((id) => ({ id, attempts: 0 })),
      inFlight: null,
      sent: 0,
      failed: 0,
      skipped: 0,
      uncertain: 0,
    });
    const run = () =>
      host.transport.invokeHook("cron", { name: DIGEST_TASK, scheduledAt: timestamp });
    await Promise.all([run(), run()]);
    expect(await host.inspect.email()).toHaveLength(5);
    expect(await host.inspect.storage.get("digest_jobs", "job")).toMatchObject({
      status: "queued",
      claimedUntil: 0,
      sent: 5,
      pending: [{ id: "six", attempts: 0 }],
      inFlight: null,
    });
    await run();
    await run();
    expect(await host.inspect.email()).toHaveLength(6);
    expect(await host.inspect.storage.get("digest_jobs", "job")).toMatchObject({
      status: "completed",
      sent: 6,
      pending: [],
      failed: 0,
    });
  } finally {
    await host.dispose();
  }
});
