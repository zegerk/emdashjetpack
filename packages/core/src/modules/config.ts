import { CoreConfigSchema, STORAGE_KEYS } from "../../../shared/src/index.ts";
import type { CoreConfig } from "../../../shared/src/index.ts";
import type { PluginContext } from "emdash/plugin";

export async function loadCoreConfig(ctx: PluginContext): Promise<CoreConfig> {
  const key = STORAGE_KEYS.coreConfig();
  const raw = (await ctx.settings.get<unknown>(key)) ?? (await ctx.kv.get<unknown>(key));
  const parsed = CoreConfigSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : CoreConfigSchema.parse({});
}

export async function saveCoreConfig(ctx: PluginContext, config: CoreConfig): Promise<void> {
  await ctx.settings.set(STORAGE_KEYS.coreConfig(), config);
}
