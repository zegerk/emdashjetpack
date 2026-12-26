import { blocks, elements } from "@emdash-cms/blocks/server";
import { AdminFormSubmissionSchema } from "../../../shared/src/schemas.ts";
import { MembershipsConfigSchema } from "../../../shared/src/index.ts";
import type { MembershipsConfig } from "../../../shared/src/index.ts";
import { pluginRoute } from "emdash/plugin";

import { loadMembershipsConfig, saveMembershipsConfig } from "../modules/config.js";

function dashboardResponse(config: MembershipsConfig) {
  const statuses = config.dashcommerce.activeStatuses.join(", ");
  return {
    blocks: [
      blocks.header("Memberships"),
      blocks.context(
        `Verifies subscription tokens via DashCommerce (${config.dashcommerce.pluginId}) public routes — install @dashcommerce/core on the same site.`,
      ),
      blocks.context(`Treats these subscription statuses as active: ${statuses}.`),
      blocks.form({
        blockId: "memberships-settings",
        fields: [
          elements.textInput("dashcommerce:pluginId", "DashCommerce plugin id", {
            initialValue: config.dashcommerce.pluginId,
          }),
          elements.textInput("dashcommerce:activeStatuses", "Accepted statuses, comma separated", {
            initialValue: statuses,
          }),
          elements.numberInput("session-ttl", "New session lifetime in seconds", {
            initialValue: config.sessionTtlSeconds,
            min: 300,
            max: 30 * 24 * 60 * 60,
          }),
        ],
        submit: { label: "Save DashCommerce settings", actionId: "save-memberships" },
      }),
    ],
  };
}

export const adminRoute = pluginRoute({
  methods: ["POST"],
  request: { body: "json" },
  handler: async (routeCtx, ctx) => {
    const input = AdminFormSubmissionSchema.safeParse(routeCtx.input).data;

    if (input?.action_id === "save-memberships") {
      const current = await loadMembershipsConfig(ctx);
      const pluginId =
        typeof input.values["dashcommerce:pluginId"] === "string"
          ? input.values["dashcommerce:pluginId"].trim()
          : current.dashcommerce.pluginId;
      const statuses = input.values["dashcommerce:activeStatuses"];
      const activeStatuses =
        typeof statuses === "string"
          ? [
              ...new Set(
                statuses
                  .split(",")
                  .map((status) => status.trim())
                  .filter(Boolean),
              ),
            ]
          : current.dashcommerce.activeStatuses;
      const next = MembershipsConfigSchema.safeParse({
        ...current,
        dashcommerce: {
          pluginId: pluginId || "dashcommerce",
          activeStatuses,
        },
        sessionTtlSeconds: input.values["session-ttl"] ?? current.sessionTtlSeconds,
      });
      if (!next.success || !/^[a-z][a-z0-9_-]*$/.test(next.data.dashcommerce.pluginId)) {
        return {
          ...dashboardResponse(current),
          toast: {
            type: "error" as const,
            message:
              "Check the plugin ID, status names, and session lifetime (300 to 2592000 seconds).",
          },
        };
      }
      await saveMembershipsConfig(ctx, next.data);
      return {
        ...dashboardResponse(next.data),
        toast: { message: "Membership settings saved", type: "success" as const },
      };
    }

    const config = await loadMembershipsConfig(ctx);
    return dashboardResponse(config);
  },
});
