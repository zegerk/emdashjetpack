import { MembershipsConfigSchema, STORAGE_KEYS } from "../../../shared/src/index.ts";
import type { MembershipsConfig } from "../../../shared/src/index.ts";
import type { PluginContext } from "emdash/plugin";

export async function loadMembershipsConfig(ctx: PluginContext): Promise<MembershipsConfig> {
  const key = STORAGE_KEYS.membershipsConfig();
  const raw = (await ctx.settings.get<unknown>(key)) ?? (await ctx.kv.get<unknown>(key));
  const parsed = MembershipsConfigSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : MembershipsConfigSchema.parse({});
}

export async function saveMembershipsConfig(
  ctx: PluginContext,
  config: MembershipsConfig,
): Promise<void> {
  await ctx.settings.set(STORAGE_KEYS.membershipsConfig(), config);
}
