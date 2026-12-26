import { STORAGE_KEYS } from "../../../shared/src/index.ts";
import { NewsletterConfigSchema } from "../../../shared/src/schemas.ts";
import type { NewsletterConfig } from "../../../shared/src/schemas.ts";
import type { PluginContext } from "emdash/plugin";

export async function loadNewsletterConfig(ctx: PluginContext): Promise<NewsletterConfig> {
  const key = STORAGE_KEYS.newsletterConfig();
  const raw = (await ctx.settings.get<unknown>(key)) ?? (await ctx.kv.get<unknown>(key));
  const parsed = NewsletterConfigSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : NewsletterConfigSchema.parse({});
}

export async function saveNewsletterConfig(
  ctx: PluginContext,
  config: NewsletterConfig,
): Promise<void> {
  await ctx.settings.set(STORAGE_KEYS.newsletterConfig(), NewsletterConfigSchema.parse(config));
}
