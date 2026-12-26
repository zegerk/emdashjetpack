import { blocks, elements } from "@emdash-cms/blocks/server";
import { AdminFormSubmissionSchema } from "../../../shared/src/schemas.ts";
import { SocialConfigSchema } from "../../../shared/src/index.ts";
import type { SocialConfig } from "../../../shared/src/index.ts";
import { pluginRoute } from "emdash/plugin";
import type { PluginContext } from "emdash/plugin";

import { loadSocialConfig, saveSocialConfig } from "../modules/config.js";
import { deliveries } from "../modules/queue.js";

const unavailableLabels = {
  entry_unpublished: "Entry is no longer published",
  public_url_unavailable: "No public URL after 24 hours",
};

async function dashboardResponse(ctx: PluginContext, config: SocialConfig) {
  const { items } = await deliveries(ctx).query({ orderBy: { createdAt: "desc" }, limit: 10 });

  return {
    blocks: [
      blocks.header("Social syndication"),
      blocks.form({
        blockId: "social-settings",
        fields: [
          elements.toggle("enabled", "Deliver on publish", { initialValue: config.enabled }),
          elements.textInput(
            "destinations",
            "Webhook destinations, one name and HTTPS URL per line",
            {
              multiline: true,
              placeholder: "news https://example.com/webhooks/publish",
              initialValue: config.destinations.map(({ name, url }) => `${name} ${url}`).join("\n"),
            },
          ),
        ],
        submit: { label: "Save social settings", actionId: "save-social" },
      }),
      blocks.header("Recent deliveries"),
      ...(items.length === 0 ? [blocks.context("No deliveries yet.")] : []),
      ...items.map(({ data: item }) =>
        blocks.context(
          `${item.destination} · ${item.title.slice(0, 120)} · ${item.status} · ${item.attempts} attempt(s)${item.lastHttpStatus ? ` · HTTP ${item.lastHttpStatus}` : ""}${item.unavailableReason ? ` · ${unavailableLabels[item.unavailableReason]}` : ""}`,
        ),
      ),
    ],
  };
}

export const adminRoute = pluginRoute({
  methods: ["POST"],
  request: { body: "json", maxBytes: 16_384 },
  handler: async ({ input }, ctx) => {
    const action = AdminFormSubmissionSchema.safeParse(input).data;
    const current = await loadSocialConfig(ctx);
    if (action?.action_id !== "save-social") {
      return dashboardResponse(ctx, current);
    }

    const raw = action.values.destinations;
    const destinations =
      typeof raw === "string"
        ? raw
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
            .map((line) => {
              const [name, url, extra] = line.split(/\s+/);
              return { name, url: extra === undefined ? url : undefined };
            })
        : current.destinations;
    const parsed = SocialConfigSchema.safeParse({
      ...current,
      enabled: "enabled" in action.values ? Boolean(action.values.enabled) : current.enabled,
      destinations,
    });
    if (!parsed.success) {
      return {
        ...(await dashboardResponse(ctx, current)),
        toast: {
          type: "error" as const,
          message: "Enter up to five unique names and valid HTTPS URLs.",
        },
      };
    }
    await saveSocialConfig(ctx, parsed.data);
    return {
      ...(await dashboardResponse(ctx, parsed.data)),
      toast: { type: "success" as const, message: "Social settings saved." },
    };
  },
});
