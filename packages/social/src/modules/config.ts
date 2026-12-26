import { SocialConfigSchema, STORAGE_KEYS } from "../../../shared/src/index.ts";
import type { SocialConfig } from "../../../shared/src/index.ts";
import type { PluginContext } from "emdash/plugin";

export async function loadSocialConfig(ctx: PluginContext): Promise<SocialConfig> {
  const key = STORAGE_KEYS.socialConfig();
  const raw = (await ctx.settings.get<unknown>(key)) ?? (await ctx.kv.get<unknown>(key));
  const parsed = SocialConfigSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : SocialConfigSchema.parse({});
}

export async function saveSocialConfig(ctx: PluginContext, config: SocialConfig): Promise<void> {
  await ctx.settings.set(STORAGE_KEYS.socialConfig(), config);
}
