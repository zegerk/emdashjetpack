import { blocks, elements } from "@emdash-cms/blocks/server";
import type { NewsletterConfig } from "../../../shared/src/schemas.ts";
import {
  AdminFormSubmissionSchema,
  NewsletterConfigSchema,
  NewsletterSignupPageSchema,
} from "../../../shared/src/schemas.ts";
import { pluginRoute } from "emdash/plugin";
import type { PluginContext } from "emdash/plugin";

import { loadNewsletterConfig, saveNewsletterConfig } from "../modules/config.js";
import { recentDigestJobs } from "../modules/digest.js";
import { subscribers } from "../modules/subscription-links.js";
import { signupFormSnippet } from "./signup-form.js";

async function dashboardResponse(ctx: PluginContext, config: NewsletterConfig) {
  const collection = subscribers(ctx);
  const [confirmed, pending, unsubscribed, digests] = await Promise.all([
    collection.count({ status: "confirmed" }),
    collection.count({ status: "pending" }),
    collection.count({ status: "unsubscribed" }),
    recentDigestJobs(ctx),
  ]);
  const total = confirmed + pending + unsubscribed;

  return {
    blocks: [
      blocks.header("Newsletter"),
      blocks.context(
        `Subscribers: ${total}. Confirmed: ${confirmed} · Pending: ${pending} · Unsubscribed: ${unsubscribed}.`,
      ),
      blocks.header("Signup form"),
      blocks.context(
        "Copy the entire snippet into a public page template on this site. Save that page’s path below so signup, confirmation, and unsubscribe can return to the form.",
      ),
      blocks.code({ code: signupFormSnippet(ctx) }),
      blocks.form({
        blockId: "newsletter-signup",
        fields: [
          elements.textInput("signup-page", "Signup page path", {
            initialValue: config.signupPage,
            placeholder: "/newsletter",
          }),
        ],
        submit: { label: "Save signup page", actionId: "save-signup-page" },
      }),
      blocks.context(
        `Each publish digest queues up to ${config.digest.maxRecipients} confirmed subscribers on the "${config.digest.listId}" list for: ${config.digest.collections.join(", ")}.`,
      ),
      blocks.header("Recent digest deliveries"),
      ...(digests.length === 0 ? [blocks.context("No digest jobs yet.")] : []),
      ...digests.map((job) =>
        blocks.context(
          `${job.title.slice(0, 120)} · Pending: ${job.pending.length + Number(Boolean(job.inFlight))} · Delivered: ${job.sent} · Failed: ${job.failed} · Uncertain: ${job.uncertain} · Skipped: ${job.skipped}${job.omittedByLimit ? ` · Over recipient limit: ${job.omittedByLimit}` : ""}`,
        ),
      ),
      blocks.form({
        blockId: "newsletter-settings",
        fields: [
          elements.toggle("digest:enabled", "Queue digest email on publish", {
            initialValue: config.digest.enabled,
          }),
          elements.numberInput("digest:max-recipients", "Maximum recipients per digest", {
            initialValue: config.digest.maxRecipients,
            min: 1,
            max: 100,
          }),
        ],
        submit: { label: "Save newsletter settings", actionId: "save-newsletter" },
      }),
    ],
  };
}

export const adminRoute = pluginRoute({
  methods: ["POST"],
  request: { body: "json" },
  handler: async (routeCtx, ctx) => {
    const input = AdminFormSubmissionSchema.safeParse(routeCtx.input).data;

    if (input?.action_id === "save-signup-page") {
      const current = await loadNewsletterConfig(ctx);
      const path = NewsletterSignupPageSchema.safeParse(input.values["signup-page"]);
      if (!path.success) {
        return {
          ...(await dashboardResponse(ctx, current)),
          toast: {
            message: "Enter a public page path on this site, such as /newsletter.",
            type: "error" as const,
          },
        };
      }
      const next = { ...current, signupPage: path.data };
      await saveNewsletterConfig(ctx, next);
      return {
        ...(await dashboardResponse(ctx, next)),
        toast: { message: "Signup page saved", type: "success" as const },
      };
    }

    if (input?.action_id === "save-newsletter") {
      const current = await loadNewsletterConfig(ctx);
      const enabledKey = "digest:enabled";
      const enabled =
        enabledKey in input.values ? Boolean(input.values[enabledKey]) : current.digest.enabled;
      const next = NewsletterConfigSchema.safeParse({
        ...current,
        digest: {
          ...current.digest,
          enabled,
          maxRecipients: input.values["digest:max-recipients"] ?? current.digest.maxRecipients,
        },
      });
      if (!next.success) {
        return {
          ...(await dashboardResponse(ctx, current)),
          toast: { message: "Enter a whole number from 1 to 100.", type: "error" as const },
        };
      }
      await saveNewsletterConfig(ctx, next.data);
      return {
        ...(await dashboardResponse(ctx, next.data)),
        toast: { message: "Newsletter settings saved", type: "success" as const },
      };
    }

    const config = await loadNewsletterConfig(ctx);
    return dashboardResponse(ctx, config);
  },
});
