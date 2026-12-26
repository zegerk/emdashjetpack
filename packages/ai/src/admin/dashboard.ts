import { blocks, elements } from "@emdash-cms/blocks/server";
import { AdminFormSubmissionSchema } from "../../../shared/src/schemas.ts";
import {
  AiConfigSchema,
  AiTranslationProviderSchema,
  CloudflareAiGatewayUpstreamSchema,
} from "../../../shared/src/index.ts";
import { pluginRoute } from "emdash/plugin";

import { loadAiConfig, saveAiConfig } from "../modules/config.js";
import { AI_PROVIDER_LABELS } from "../modules/translate.js";

const PROVIDER_HINT = AiTranslationProviderSchema.options.join(", ");

function dashboardResponse(config: Awaited<ReturnType<typeof loadAiConfig>>) {
  return {
    blocks: [
      blocks.header("Editorial AI"),
      blocks.context(
        config.enabled
          ? `Active provider: ${AI_PROVIDER_LABELS[config.provider]}. Keys live in encrypted plugin settings; Cloudflare/Google account IDs and models are saved below.`
          : "AI features are off until you enable them below.",
      ),
      blocks.form({
        blockId: "ai-settings",
        fields: [
          elements.toggle("enabled", "Enable editorial AI", { initialValue: config.enabled }),
          elements.textInput("provider", `Translation provider (${PROVIDER_HINT})`, {
            initialValue: config.provider,
          }),
          elements.textInput("defaultLocale", "Default locale for translations", {
            initialValue: config.defaultLocale,
          }),
          elements.textInput("cloudflareAccountId", "Cloudflare account ID", {
            initialValue: config.cloudflareAccountId,
          }),
          elements.textInput("cloudflareWorkersAiModel", "Workers AI model id", {
            initialValue: config.cloudflareWorkersAiModel,
          }),
          elements.textInput("cloudflareAiGatewayId", "AI Gateway id", {
            initialValue: config.cloudflareAiGatewayId,
          }),
          elements.textInput(
            "cloudflareAiGatewayUpstream",
            "AI Gateway upstream (openai, workers-ai, google-ai-studio)",
            { initialValue: config.cloudflareAiGatewayUpstream },
          ),
          elements.textInput("cloudflareAiGatewayModel", "AI Gateway model / route model", {
            initialValue: config.cloudflareAiGatewayModel,
          }),
          elements.textInput("googleModel", "Google Gemini model id", {
            initialValue: config.googleModel,
          }),
        ],
        submit: { label: "Save AI settings", actionId: "save-ai" },
      }),
    ],
  };
}

function parseProvider(raw: string): (typeof AiTranslationProviderSchema.options)[number] | null {
  return AiTranslationProviderSchema.safeParse(raw.trim().toLowerCase()).data ?? null;
}

export const adminRoute = pluginRoute({
  methods: ["POST"],
  request: { body: "json" },
  handler: async (routeCtx, ctx) => {
    const input = AdminFormSubmissionSchema.safeParse(routeCtx.input).data;

    if (input?.action_id === "save-ai") {
      const current = await loadAiConfig(ctx);
      const enabled = "enabled" in input.values ? Boolean(input.values.enabled) : current.enabled;
      const defaultLocale =
        typeof input.values.defaultLocale === "string" && input.values.defaultLocale.trim()
          ? input.values.defaultLocale.trim()
          : current.defaultLocale;
      const provider =
        typeof input.values.provider === "string"
          ? (parseProvider(input.values.provider) ?? current.provider)
          : current.provider;
      const cloudflareAccountId =
        typeof input.values.cloudflareAccountId === "string"
          ? input.values.cloudflareAccountId.trim()
          : current.cloudflareAccountId;
      const cloudflareWorkersAiModel =
        typeof input.values.cloudflareWorkersAiModel === "string" &&
        input.values.cloudflareWorkersAiModel.trim()
          ? input.values.cloudflareWorkersAiModel.trim()
          : current.cloudflareWorkersAiModel;
      const cloudflareAiGatewayId =
        typeof input.values.cloudflareAiGatewayId === "string"
          ? input.values.cloudflareAiGatewayId.trim()
          : current.cloudflareAiGatewayId;
      const upstreamRaw =
        typeof input.values.cloudflareAiGatewayUpstream === "string"
          ? input.values.cloudflareAiGatewayUpstream.trim()
          : "";
      const cloudflareAiGatewayUpstream = CloudflareAiGatewayUpstreamSchema.safeParse(upstreamRaw)
        .success
        ? CloudflareAiGatewayUpstreamSchema.parse(upstreamRaw)
        : current.cloudflareAiGatewayUpstream;
      const cloudflareAiGatewayModel =
        typeof input.values.cloudflareAiGatewayModel === "string" &&
        input.values.cloudflareAiGatewayModel.trim()
          ? input.values.cloudflareAiGatewayModel.trim()
          : current.cloudflareAiGatewayModel;
      const googleModel =
        typeof input.values.googleModel === "string" && input.values.googleModel.trim()
          ? input.values.googleModel.trim()
          : current.googleModel;

      const next = AiConfigSchema.parse({
        ...current,
        enabled,
        defaultLocale,
        provider,
        cloudflareAccountId,
        cloudflareWorkersAiModel,
        cloudflareAiGatewayId,
        cloudflareAiGatewayUpstream,
        cloudflareAiGatewayModel,
        googleModel,
      });
      await saveAiConfig(ctx, next);
      return dashboardResponse(next);
    }

    return dashboardResponse(await loadAiConfig(ctx));
  },
});
