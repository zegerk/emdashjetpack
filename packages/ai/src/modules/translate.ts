import { z } from "../../../shared/src/validated-storage.ts";
import type { PluginContext } from "emdash/plugin";
import { DEFAULT_OPENAI_TRANSLATION_MODEL } from "../../../shared/src/index.ts";
import type { AiConfig, AiTranslationProvider } from "../../../shared/src/index.ts";

const openAiResponse = z.object({
  choices: z
    .array(z.object({ message: z.object({ content: z.string().optional() }).optional() }))
    .optional(),
});
const anthropicResponse = z.object({
  content: z
    .array(z.object({ type: z.string().optional(), text: z.string().optional() }))
    .optional(),
});
const geminiResponse = z.object({
  candidates: z
    .array(
      z.object({
        content: z
          .object({ parts: z.array(z.object({ text: z.string().optional() })).optional() })
          .optional(),
      }),
    )
    .optional(),
});
const workersAiResponse = z.object({
  result: z
    .object({ response: z.string().optional(), translated_text: z.string().optional() })
    .optional(),
});

interface TranslateFieldsInput {
  collection: string;
  entryId: string;
  targetLocale: string;
  title: string;
  excerpt?: string;
}

type TranslateResult = { ok: true; text: string } | { ok: false; error: string; message?: string };

export async function createTranslatedDraft(
  ctx: PluginContext,
  config: AiConfig,
  input: TranslateFieldsInput,
): Promise<
  { ok: true; entryId: string; locale: string } | { ok: false; error: string; message?: string }
> {
  const { content } = ctx;
  if (!content?.create) {
    return { ok: false, error: "content_unavailable" };
  }
  const resolved = await resolveProviderCredentials(ctx, config);
  if (!resolved.ok) {
    return resolved;
  }
  const creds = resolved.creds;

  const translatedTitle = await translateText(ctx, creds, input.title, input.targetLocale);
  if (!translatedTitle.ok) {
    return translatedTitle;
  }

  let translatedExcerpt: string | undefined;
  if (input.excerpt) {
    const excerptResult = await translateText(ctx, creds, input.excerpt, input.targetLocale);
    if (!excerptResult.ok) {
      return excerptResult;
    }
    translatedExcerpt = excerptResult.text;
  }

  const write: { title: string; excerpt?: string } = { title: translatedTitle.text };
  if (translatedExcerpt !== undefined) {
    write.excerpt = translatedExcerpt;
  }

  const created = await content.create(input.collection, write, {
    locale: input.targetLocale,
    translationOf: input.entryId,
  });

  return { ok: true, entryId: created.id, locale: input.targetLocale };
}

type ProviderCredentials =
  | { kind: "openai"; apiKey: string }
  | { kind: "anthropic"; apiKey: string }
  | { kind: "cloudflare_workers_ai"; apiToken: string; accountId: string; model: string }
  | {
      kind: "cloudflare_ai_gateway";
      apiToken: string;
      accountId: string;
      gatewayId: string;
      upstream: AiConfig["cloudflareAiGatewayUpstream"];
      model: string;
      upstreamApiKey?: string;
    }
  | { kind: "google"; apiKey: string; model: string };

async function resolveProviderCredentials(
  ctx: PluginContext,
  config: AiConfig,
): Promise<
  { ok: true; creds: ProviderCredentials } | { ok: false; error: string; message?: string }
> {
  const provider = config.provider;

  if (provider === "openai") {
    const apiKey = await readSecret(ctx, "openaiApiKey");
    if (!apiKey) {
      return missingKey("openaiApiKey", "OpenAI");
    }
    return { ok: true, creds: { kind: "openai", apiKey } };
  }

  if (provider === "anthropic") {
    const apiKey = await readSecret(ctx, "anthropicApiKey");
    if (!apiKey) {
      return missingKey("anthropicApiKey", "Anthropic");
    }
    return { ok: true, creds: { kind: "anthropic", apiKey } };
  }

  if (provider === "google") {
    const apiKey = await readSecret(ctx, "googleApiKey");
    if (!apiKey) {
      return missingKey("googleApiKey", "Google AI");
    }
    return { ok: true, creds: { kind: "google", apiKey, model: config.googleModel } };
  }

  if (provider === "cloudflare_workers_ai") {
    const apiToken = await readSecret(ctx, "cloudflareApiToken");
    if (!apiToken) {
      return missingKey("cloudflareApiToken", "Cloudflare");
    }
    const accountId = config.cloudflareAccountId.trim();
    if (!accountId) {
      return {
        ok: false,
        error: "missing_account_id",
        message: "Set Cloudflare account ID in Jetpack AI settings.",
      };
    }
    return {
      ok: true,
      creds: {
        kind: "cloudflare_workers_ai",
        apiToken,
        accountId,
        model: config.cloudflareWorkersAiModel,
      },
    };
  }

  if (provider === "cloudflare_ai_gateway") {
    const apiToken = await readSecret(ctx, "cloudflareApiToken");
    if (!apiToken) {
      return missingKey("cloudflareApiToken", "Cloudflare");
    }
    const accountId = config.cloudflareAccountId.trim();
    const gatewayId = config.cloudflareAiGatewayId.trim();
    if (!accountId || !gatewayId) {
      return {
        ok: false,
        error: "missing_gateway_config",
        message: "Set Cloudflare account ID and AI Gateway ID in Jetpack AI settings.",
      };
    }
    const upstream = config.cloudflareAiGatewayUpstream;
    let upstreamApiKey: string | undefined;
    if (upstream === "openai") {
      upstreamApiKey = await readSecret(ctx, "openaiApiKey");
      if (!upstreamApiKey) {
        return missingKey("openaiApiKey", "OpenAI (AI Gateway upstream)");
      }
    }
    if (upstream === "google-ai-studio") {
      upstreamApiKey = await readSecret(ctx, "googleApiKey");
      if (!upstreamApiKey) {
        return missingKey("googleApiKey", "Google AI (AI Gateway upstream)");
      }
    }
    return {
      ok: true,
      creds: {
        kind: "cloudflare_ai_gateway",
        apiToken,
        accountId,
        gatewayId,
        upstream,
        model: config.cloudflareAiGatewayModel,
        ...(upstreamApiKey ? { upstreamApiKey } : null),
      },
    };
  }

  return { ok: false, error: "unsupported_provider" };
}

function missingKey(setting: string, label: string): { ok: false; error: string; message: string } {
  return {
    ok: false,
    error: "missing_api_key",
    message: `Add ${label} credentials in plugin settings (${setting}).`,
  };
}

async function readSecret(ctx: PluginContext, key: string): Promise<string | undefined> {
  const value = await ctx.settings.get(key);
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

async function translateText(
  ctx: PluginContext,
  creds: ProviderCredentials,
  text: string,
  targetLocale: string,
): Promise<TranslateResult> {
  if (!text.trim()) {
    return { ok: true, text: text.trim() };
  }
  const prompt = translationPrompt(text, targetLocale);

  try {
    switch (creds.kind) {
      case "openai":
        return await translateWithOpenAi(ctx, creds.apiKey, prompt);
      case "anthropic":
        return await translateWithAnthropic(ctx, creds.apiKey, prompt);
      case "google":
        return await translateWithGoogle(ctx, creds.apiKey, creds.model, prompt);
      case "cloudflare_workers_ai":
        return await translateWithCloudflareWorkersAi(ctx, creds, prompt);
      case "cloudflare_ai_gateway":
        return await translateWithCloudflareAiGateway(ctx, creds, prompt);
      default:
        return { ok: false, error: "unsupported_provider" };
    }
  } catch {
    return {
      ok: false,
      error: "provider_unavailable",
      message: "The translation provider returned an unusable response.",
    };
  }
}

function translationPrompt(text: string, targetLocale: string): string {
  return `Translate the following into locale "${targetLocale}". Return only the translated text.\n\n${text}`;
}

async function translateWithOpenAi(
  ctx: PluginContext,
  apiKey: string,
  prompt: string,
): Promise<TranslateResult> {
  if (!ctx.http) {
    return { ok: false, error: "http_unavailable" };
  }
  const response = await ctx.http.fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    redirect: "error",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: DEFAULT_OPENAI_TRANSLATION_MODEL,
      messages: [
        {
          role: "system",
          content: "You translate text. Return only the translation with no commentary.",
        },
        { role: "user", content: prompt },
      ],
      reasoning_effort: "none",
    }),
  });

  if (!response.ok) {
    return {
      ok: false,
      error: "provider_error",
      message: `OpenAI responded with ${response.status}`,
    };
  }

  const body = openAiResponse.safeParse(await response.json()).data;
  const translated = body?.choices?.[0]?.message?.content?.trim();
  if (!translated) {
    return { ok: false, error: "empty_translation" };
  }
  return { ok: true, text: translated };
}

async function translateWithAnthropic(
  ctx: PluginContext,
  apiKey: string,
  prompt: string,
): Promise<TranslateResult> {
  if (!ctx.http) {
    return { ok: false, error: "http_unavailable" };
  }
  const response = await ctx.http.fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    redirect: "error",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "claude-haiku-4-5-20251001",
      max_tokens: 1024,
      messages: [{ role: "user", content: prompt }],
    }),
  });

  if (!response.ok) {
    return {
      ok: false,
      error: "provider_error",
      message: `Anthropic responded with ${response.status}`,
    };
  }

  const body = anthropicResponse.safeParse(await response.json()).data;
  const block = body?.content?.find((part) => part.type === "text");
  const translated = block?.text?.trim();
  if (!translated) {
    return { ok: false, error: "empty_translation" };
  }
  return { ok: true, text: translated };
}

async function translateWithGoogle(
  ctx: PluginContext,
  apiKey: string,
  model: string,
  prompt: string,
): Promise<TranslateResult> {
  if (!ctx.http) {
    return { ok: false, error: "http_unavailable" };
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const response = await ctx.http.fetch(url, {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.2 },
    }),
  });

  if (!response.ok) {
    return {
      ok: false,
      error: "provider_error",
      message: `Google AI responded with ${response.status}`,
    };
  }

  const body = geminiResponse.safeParse(await response.json()).data;
  const translated = body?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
  if (!translated) {
    return { ok: false, error: "empty_translation" };
  }
  return { ok: true, text: translated };
}

async function translateWithCloudflareWorkersAi(
  ctx: PluginContext,
  creds: Extract<ProviderCredentials, { kind: "cloudflare_workers_ai" }>,
  prompt: string,
): Promise<TranslateResult> {
  if (!ctx.http) {
    return { ok: false, error: "http_unavailable" };
  }
  const modelPath = workersAiModelPath(creds.model);
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(creds.accountId)}/ai/run/${modelPath}`;
  const response = await ctx.http.fetch(url, {
    method: "POST",
    redirect: "error",
    headers: {
      Authorization: `Bearer ${creds.apiToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messages: [{ role: "user", content: prompt }],
    }),
  });

  if (!response.ok) {
    return {
      ok: false,
      error: "provider_error",
      message: `Cloudflare Workers AI responded with ${response.status}`,
    };
  }

  const body = workersAiResponse.safeParse(await response.json()).data;
  const translated = body?.result?.response?.trim() ?? body?.result?.translated_text?.trim();
  if (!translated) {
    return { ok: false, error: "empty_translation" };
  }
  return { ok: true, text: translated };
}

async function translateWithCloudflareAiGateway(
  ctx: PluginContext,
  creds: Extract<ProviderCredentials, { kind: "cloudflare_ai_gateway" }>,
  prompt: string,
): Promise<TranslateResult> {
  if (!ctx.http) {
    return { ok: false, error: "http_unavailable" };
  }

  const base = `https://gateway.ai.cloudflare.com/v1/${encodeURIComponent(creds.accountId)}/${encodeURIComponent(creds.gatewayId)}`;

  if (creds.upstream === "openai") {
    return gatewayOpenAiFetch(ctx, base, creds, prompt);
  }

  if (creds.upstream === "workers-ai") {
    const modelPath = workersAiModelPath(creds.model);
    const url = `${base}/workers-ai/${modelPath}`;
    const response = await ctx.http.fetch(url, {
      method: "POST",
      redirect: "error",
      headers: gatewayHeaders(creds),
      body: JSON.stringify({
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!response.ok) {
      return {
        ok: false,
        error: "provider_error",
        message: `Cloudflare AI Gateway (Workers AI) responded with ${response.status}`,
      };
    }
    const body = workersAiResponse.safeParse(await response.json()).data;
    const translated = body?.result?.response?.trim();
    if (!translated) {
      return { ok: false, error: "empty_translation" };
    }
    return { ok: true, text: translated };
  }

  const modelPath = encodeURIComponent(creds.model);
  const url = `${base}/google-ai-studio/v1beta/models/${modelPath}:generateContent`;
  const response = await ctx.http.fetch(url, {
    method: "POST",
    redirect: "error",
    headers: {
      ...gatewayHeaders(creds),
      "Content-Type": "application/json",
      ...(creds.upstreamApiKey ? { "x-goog-api-key": creds.upstreamApiKey } : null),
    },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.2 },
    }),
  });

  if (!response.ok) {
    return {
      ok: false,
      error: "provider_error",
      message: `Cloudflare AI Gateway (Google) responded with ${response.status}`,
    };
  }

  const body = geminiResponse.safeParse(await response.json()).data;
  const translated = body?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
  if (!translated) {
    return { ok: false, error: "empty_translation" };
  }
  return { ok: true, text: translated };
}

async function gatewayOpenAiFetch(
  ctx: PluginContext,
  base: string,
  creds: Extract<ProviderCredentials, { kind: "cloudflare_ai_gateway" }>,
  prompt: string,
): Promise<TranslateResult> {
  if (!ctx.http) {
    return { ok: false, error: "http_unavailable" };
  }
  const response = await ctx.http.fetch(`${base}/openai/chat/completions`, {
    method: "POST",
    redirect: "error",
    headers: {
      ...gatewayHeaders(creds),
      "Content-Type": "application/json",
      Authorization: `Bearer ${creds.upstreamApiKey ?? ""}`,
    },
    body: JSON.stringify({
      model: creds.model,
      messages: [
        {
          role: "system",
          content: "You translate text. Return only the translation with no commentary.",
        },
        { role: "user", content: prompt },
      ],
      ...(creds.model === DEFAULT_OPENAI_TRANSLATION_MODEL
        ? { reasoning_effort: "none" }
        : { temperature: 0.2 }),
    }),
  });

  if (!response.ok) {
    return {
      ok: false,
      error: "provider_error",
      message: `Cloudflare AI Gateway (OpenAI) responded with ${response.status}`,
    };
  }

  const body = openAiResponse.safeParse(await response.json()).data;
  const translated = body?.choices?.[0]?.message?.content?.trim();
  if (!translated) {
    return { ok: false, error: "empty_translation" };
  }
  return { ok: true, text: translated };
}

function gatewayHeaders(
  creds: Extract<ProviderCredentials, { kind: "cloudflare_ai_gateway" }>,
): Record<string, string> {
  return {
    "cf-aig-authorization": `Bearer ${creds.apiToken}`,
  };
}

function workersAiModelPath(model: string): string {
  const segments = model.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error("Invalid Workers AI model path");
  }
  return segments.map((segment) => encodeURIComponent(segment).replace(/^%40/, "@")).join("/");
}

export function readTranslatableFields(
  record: { data?: unknown } | null | undefined,
): { title: string; excerpt?: string } | null {
  if (!record?.data || typeof record.data !== "object") {
    return null;
  }
  const data = record.data as { title?: unknown; excerpt?: unknown };
  if (typeof data.title !== "string" || !data.title.trim()) {
    return null;
  }
  const title = data.title.trim();
  const excerpt =
    typeof data.excerpt === "string" && data.excerpt.trim() ? data.excerpt.trim() : undefined;
  return excerpt ? { title, excerpt } : { title };
}

export const AI_PROVIDER_LABELS: Record<AiTranslationProvider, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  cloudflare_workers_ai: "Cloudflare Workers AI",
  cloudflare_ai_gateway: "Cloudflare AI Gateway",
  google: "Google AI (Gemini)",
};
