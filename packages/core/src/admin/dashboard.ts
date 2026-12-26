import { blocks, elements } from "@emdash-cms/blocks/server";
import { AdminFormSubmissionSchema } from "../../../shared/src/schemas.ts";
import type { CoreConfig, CoreModuleId } from "../../../shared/src/index.ts";
import { CoreConfigSchema } from "../../../shared/src/index.ts";
import { pluginRoute } from "emdash/plugin";
import type { PluginContext } from "emdash/plugin";

import { pageviewsToday } from "../modules/analytics.js";
import { loadCoreConfig, saveCoreConfig } from "../modules/config.js";
import { restartRelatedBackfill } from "../modules/related-posts.js";
import { setupGuide } from "./setup-guide.js";

const MODULE_IDS = ["analytics", "related-posts"] as const satisfies ReadonlyArray<CoreModuleId>;

const MODULE_LABELS: Record<(typeof MODULE_IDS)[number], string> = {
  analytics: "Cookie-free pageviews",
  "related-posts": "Related posts and editor link suggestions",
};

async function moduleFormResponse(ctx: PluginContext, config: CoreConfig, siteOrigin: string) {
  const pageviews = config.modules.analytics ? await pageviewsToday(ctx) : null;
  return {
    blocks: [
      ...(pageviews
        ? [
            blocks.header("Pageviews today (UTC)"),
            blocks.context(`${pageviews.total} total pageviews`),
            ...pageviews.paths.map(({ path, views }) => blocks.context(`${path} · ${views}`)),
          ]
        : []),
      ...setupGuide(siteOrigin),
      blocks.header("Core settings"),
      blocks.form({
        blockId: "jetpack-modules",
        fields: MODULE_IDS.map((id) =>
          elements.toggle(`module:${id}`, MODULE_LABELS[id], {
            initialValue: config.modules[id] ?? false,
          }),
        ),
        submit: { label: "Save modules", actionId: "save-modules" },
      }),
    ],
  };
}

export const adminRoute = pluginRoute({
  methods: ["POST"],
  request: { body: "json" },
  handler: async (routeCtx, ctx) => {
    const input = AdminFormSubmissionSchema.safeParse(routeCtx.input).data;
    const siteOrigin = new URL(routeCtx.request.url).origin;

    if (input?.action_id === "save-modules") {
      const current = await loadCoreConfig(ctx);
      const modules = { ...current.modules };
      for (const id of MODULE_IDS) {
        const key = `module:${id}`;
        if (key in input.values) {
          modules[id] = Boolean(input.values[key]);
        }
      }
      const next = CoreConfigSchema.parse({ ...current, modules });
      if (!current.modules["related-posts"] && next.modules["related-posts"]) {
        await restartRelatedBackfill(ctx);
      }
      await saveCoreConfig(ctx, next);
      return {
        ...(await moduleFormResponse(ctx, next, siteOrigin)),
        toast: { message: "Jetpack settings saved", type: "success" as const },
      };
    }

    const config = await loadCoreConfig(ctx);
    return moduleFormResponse(ctx, config, siteOrigin);
  },
});
