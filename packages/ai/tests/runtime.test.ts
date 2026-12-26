import { afterEach, expect, it } from "vite-plus/test";
import { createPluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import type { PluginRuntimeTestHost } from "@emdash-cms/plugin-test";

import { STORAGE_KEYS } from "../../shared/src/index.ts";

const action = "jetpack_ai_translate";
const openAi = "https://api.openai.com/v1/chat/completions";
let host: PluginRuntimeTestHost | undefined;

afterEach(async () => {
  await host?.dispose();
  host = undefined;
});

async function setup() {
  const runtime = await createPluginRuntimeTestHost({
    i18n: { defaultLocale: "en", locales: ["en", "fr"] },
  });
  host = runtime;
  await runtime.actions.plugin.activate();
  await runtime.fixtures.collection({
    slug: "posts",
    label: "Posts",
    fields: [
      { slug: "title", label: "Title", type: "string", required: true },
      { slug: "excerpt", label: "Excerpt", type: "text" },
      { slug: "body", label: "Body", type: "text" },
    ],
  });
  const source = await runtime.fixtures.content("posts", {
    locale: "en",
    status: "published",
    data: { title: "Example title", excerpt: "Example excerpt", body: "Keep this local" },
  });
  await runtime.fixtures.plugin.setting(STORAGE_KEYS.aiConfig(), {
    enabled: true,
    provider: "openai",
    defaultLocale: "fr",
  });
  return { runtime, source };
}

it("creates a linked unpublished translation through the real editor action", async () => {
  const { runtime, source } = await setup();
  await runtime.fixtures.plugin.setting("openaiApiKey", "fixture-key");
  for (let i = 0; i < 2; i++) {
    await runtime.http.respond(
      openAi,
      Response.json({ choices: [{ message: { content: "Traduit" } }] }),
    );
  }

  const result = await runtime.admin.invokeEditorAction(action, "posts", source.id);
  expect(result.toast).toMatchObject({ type: "success" });
  const items = await runtime.inspect.content.list("posts");
  const draft = items.find(({ id }) => id !== source.id);
  expect(draft).toMatchObject({
    status: "draft",
    locale: "fr",
    data: { title: "Traduit", excerpt: "Traduit" },
  });
  expect(draft?.data).not.toHaveProperty("body");
  expect(items.find(({ id }) => id === source.id)?.data).toEqual(source.data);
  expect(result.navigate).toMatchObject({ kind: "content", collection: "posts", id: draft?.id });
  const requestBodies = runtime.http.requests().map(({ body }) => new TextDecoder().decode(body));
  expect(requestBodies).toHaveLength(2);
  expect(JSON.parse(requestBodies[0]!)).toMatchObject({
    model: "gpt-6-luna",
    reasoning_effort: "none",
  });
  expect(requestBodies[0]).toContain("Example title");
  expect(requestBodies[1]).toContain("Example excerpt");
  expect(requestBodies.join(" ")).not.toContain("Keep this local");

  const duplicate = await runtime.admin.invokeEditorAction(action, "posts", source.id);
  expect(duplicate.toast).toMatchObject({
    type: "error",
    message: expect.stringContaining("already exists"),
  });
  expect(runtime.http.requests()).toHaveLength(2);
  expect(await runtime.inspect.content.list("posts")).toHaveLength(2);
});

it("leaves content unchanged for missing credentials and incomplete or failed provider output", async () => {
  const { runtime, source } = await setup();
  const run = () => runtime.admin.invokeEditorAction(action, "posts", source.id);
  expect((await run()).toast).toMatchObject({
    type: "error",
    message: expect.stringContaining("credentials"),
  });
  expect(runtime.http.requests()).toHaveLength(0);

  await runtime.fixtures.plugin.setting("openaiApiKey", "fixture-key");
  await runtime.http.respond(openAi, new Response("temporary failure", { status: 503 }));
  expect((await run()).toast?.type).toBe("error");
  await runtime.http.respond(openAi, Response.json({ choices: [] }));
  expect((await run()).toast?.type).toBe("error");
  await runtime.http.respond(openAi, new Response("invalid JSON"));
  expect((await run()).toast?.type).toBe("error");
  expect(await runtime.inspect.content.list("posts")).toHaveLength(1);
});

const openAiResult = { choices: [{ message: { content: "Traduit" } }] };
const googleResult = { candidates: [{ content: { parts: [{ text: "Traduit" }] } }] };
const workersResult = { result: { response: "Traduit" } };
const providerFixtures = [
  {
    provider: "anthropic",
    key: "anthropicApiKey",
    url: "https://api.anthropic.com/v1/messages",
    body: { content: [{ type: "text", text: "Traduit" }] },
    models: Array.from({ length: 4 }, () => "claude-haiku-4-5-20251001"),
  },
  {
    provider: "google",
    key: "googleApiKey",
    url: "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent",
    body: googleResult,
    models: Array.from({ length: 4 }, () => undefined),
  },
  {
    provider: "cloudflare_workers_ai",
    key: "cloudflareApiToken",
    url: "https://api.cloudflare.com/client/v4/accounts/account/ai/run/@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    body: workersResult,
    models: Array.from({ length: 4 }, () => undefined),
  },
  {
    provider: "cloudflare_ai_gateway",
    upstream: "openai",
    key: "openaiApiKey",
    url: "https://gateway.ai.cloudflare.com/v1/account/gateway/openai/chat/completions",
    body: openAiResult,
    models: Array.from({ length: 4 }, () => "gpt-6-luna"),
  },
  {
    provider: "cloudflare_ai_gateway",
    upstream: "workers-ai",
    key: "cloudflareApiToken",
    url: "https://gateway.ai.cloudflare.com/v1/account/gateway/workers-ai/model",
    body: workersResult,
    models: Array.from({ length: 4 }, () => undefined),
  },
  {
    provider: "cloudflare_ai_gateway",
    upstream: "google-ai-studio",
    key: "googleApiKey",
    url: "https://gateway.ai.cloudflare.com/v1/account/gateway/google-ai-studio/v1beta/models/model:generateContent",
    body: googleResult,
    models: Array.from({ length: 4 }, () => undefined),
  },
];

it.each(providerFixtures)(
  "checks the $provider $upstream adapter through the editor action",
  async ({ provider, upstream, key, url, body, models: expectedModels }) => {
    const { runtime, source } = await setup();
    await runtime.fixtures.plugin.setting(key, "fixture-key");
    await runtime.fixtures.plugin.setting("cloudflareApiToken", "fixture-token");
    await runtime.fixtures.plugin.setting(STORAGE_KEYS.aiConfig(), {
      enabled: true,
      defaultLocale: "fr",
      provider,
      googleModel: "gemini-2.0-flash",
      cloudflareAccountId: "account",
      cloudflareWorkersAiModel: "@cf/meta/llama-3.1-8b-instruct",
      cloudflareAiGatewayId: "gateway",
      cloudflareAiGatewayModel: upstream === "openai" ? "gpt-4o-mini" : "model",
      cloudflareAiGatewayUpstream: upstream,
    });
    const run = () => runtime.admin.invokeEditorAction(action, "posts", source.id);
    await runtime.http.respond(url, Response.json(body));
    await runtime.http.respond(url, Response.json({}));
    expect((await run()).toast?.type).toBe("error");
    expect(await runtime.inspect.content.list("posts")).toHaveLength(1);

    await runtime.http.respond(url, Response.json(body));
    await runtime.http.respond(url, Response.json(body));
    expect((await run()).toast?.type).toBe("success");
    expect(await runtime.inspect.content.list("posts")).toHaveLength(2);
    expect(runtime.http.requests().map((request) => request.url)).toEqual([url, url, url, url]);
    const models = runtime.http.requests().map((request) => {
      const payload: unknown = JSON.parse(new TextDecoder().decode(request.body));
      return payload && typeof payload === "object" && "model" in payload
        ? payload.model
        : undefined;
    });
    expect(models).toEqual(expectedModels);
  },
);
