import {
  AiConfigSchema,
  DEFAULT_GEMINI_TRANSLATION_MODEL,
  DEFAULT_OPENAI_TRANSLATION_MODEL,
  DEFAULT_WORKERS_AI_TRANSLATION_MODEL,
  STORAGE_KEYS,
} from "../../../shared/src/index.ts";
import type { AiConfig } from "../../../shared/src/index.ts";
import type { PluginContext } from "emdash/plugin";

const modelReplacements = new Map([
  ["gemini-2.0-flash", DEFAULT_GEMINI_TRANSLATION_MODEL],
  ["gpt-4o-mini", DEFAULT_OPENAI_TRANSLATION_MODEL],
  ["@cf/meta/llama-3.1-8b-instruct", DEFAULT_WORKERS_AI_TRANSLATION_MODEL],
]);

export async function loadAiConfig(ctx: PluginContext): Promise<AiConfig> {
  const key = STORAGE_KEYS.aiConfig();
  const raw = (await ctx.settings.get<unknown>(key)) ?? (await ctx.kv.get<unknown>(key));
  const parsed = AiConfigSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    return AiConfigSchema.parse({});
  }
  const config = parsed.data;
  return {
    ...config,
    googleModel: modelReplacements.get(config.googleModel) ?? config.googleModel,
    cloudflareWorkersAiModel:
      modelReplacements.get(config.cloudflareWorkersAiModel) ?? config.cloudflareWorkersAiModel,
    cloudflareAiGatewayModel:
      modelReplacements.get(config.cloudflareAiGatewayModel) ?? config.cloudflareAiGatewayModel,
  };
}

export async function saveAiConfig(ctx: PluginContext, config: AiConfig): Promise<void> {
  await ctx.settings.set(STORAGE_KEYS.aiConfig(), config);
}
