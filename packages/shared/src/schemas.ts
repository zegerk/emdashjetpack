import { z } from "zod";

export const CoreModuleIdSchema = z.enum([
  "analytics",
  "related-posts",
  "link-monitor",
  "editorial-polish",
]);
export type CoreModuleId = z.infer<typeof CoreModuleIdSchema>;

export const CoreConfigSchema = z.object({
  modules: z.record(CoreModuleIdSchema, z.boolean()).default({
    analytics: true,
    "related-posts": true,
    "link-monitor": false,
    "editorial-polish": true,
  }),
  analytics: z
    .object({
      retentionDays: z.number().int().min(7).max(365).default(90),
      excludePaths: z.array(z.string()).default(["/_emdash"]),
    })
    .prefault({}),
  relatedPosts: z
    .object({
      maxResults: z.number().int().min(1).max(12).default(4),
      collections: z.array(z.string()).default(["posts"]),
    })
    .prefault({}),
});
export type CoreConfig = z.infer<typeof CoreConfigSchema>;

export const AnalyticsBeaconSchema = z.object({
  path: z.string().min(1).max(512),
  referrer: z.string().max(1024).optional(),
  utmSource: z.string().max(128).optional(),
  utmMedium: z.string().max(128).optional(),
  utmCampaign: z.string().max(128).optional(),
  contentId: z.string().max(128).optional(),
});
export type AnalyticsBeacon = z.infer<typeof AnalyticsBeaconSchema>;

export const LeadSubmissionSchema = z.object({
  email: z.string().email().max(254),
  name: z.string().min(1).max(120).optional(),
  source: z.string().max(128).default("website"),
  tags: z.array(z.string().max(48)).max(10).default([]),
  notes: z.string().max(2000).optional(),
  website_url: z.string().max(512).optional(),
});
export type LeadSubmission = z.infer<typeof LeadSubmissionSchema>;

export const ContactStageSchema = z.enum(["lead", "qualified", "customer", "churned"]);
export type ContactStage = z.infer<typeof ContactStageSchema>;

export const CrmContactRecordSchema = z.object({
  email: z.string().email(),
  name: z.string().optional(),
  stage: ContactStageSchema.default("lead"),
  tags: z.array(z.string()).default([]),
  source: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  timeline: z
    .array(
      z.object({
        at: z.string(),
        type: z.enum(["created", "form_submit", "stage_change", "note", "newsletter_optin"]),
        summary: z.string(),
      }),
    )
    .default([]),
});
export type CrmContactRecord = z.infer<typeof CrmContactRecordSchema>;

export const NewsletterSubscribeSchema = z.object({
  email: z.string().email().max(254),
  listId: z.string().max(64).default("default"),
  website_url: z.string().max(0).optional(),
});
export type NewsletterSubscribe = z.infer<typeof NewsletterSubscribeSchema>;

export const SubscriberStatusSchema = z.enum(["pending", "confirmed", "unsubscribed"]);
export type SubscriberStatus = z.infer<typeof SubscriberStatusSchema>;

export const SubscriberRecordSchema = z.object({
  email: z.string().email(),
  listId: z.string(),
  status: SubscriberStatusSchema,
  confirmToken: z.string().optional(),
  unsubscribeToken: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  confirmedAt: z.string().optional(),
});
export type SubscriberRecord = z.infer<typeof SubscriberRecordSchema>;

export const NewsletterSignupPageSchema = z
  .string()
  .trim()
  .max(512)
  .refine(
    (path) =>
      path === "" ||
      (/^\/(?!\/)[\w./~-]*$/.test(path) &&
        !/^\/_emdash(?:\/|$)/i.test(path) &&
        new URL(path, "https://newsletter.invalid").pathname === path),
    "Enter a public page path on this site, such as /newsletter.",
  );

export const NewsletterConfigSchema = z.object({
  signupPage: NewsletterSignupPageSchema.default(""),
  digest: z
    .object({
      enabled: z.boolean().default(false),
      collections: z.array(z.string()).default(["posts"]),
      listId: z.string().max(64).default("default"),
      maxRecipients: z.number().int().min(1).max(100).default(50),
    })
    .prefault({}),
});
export type NewsletterConfig = z.infer<typeof NewsletterConfigSchema>;

export const RelatedIndexEntrySchema = z.object({
  collection: z.string(),
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  termIds: z.array(z.string()).default([]),
  publishedAt: z.string().optional(),
});
export type RelatedIndexEntry = z.infer<typeof RelatedIndexEntrySchema>;

export const MembershipsConfigSchema = z.object({
  dashcommerce: z
    .object({
      pluginId: z.string().min(1).max(64).default("dashcommerce"),
      activeStatuses: z
        .array(z.string().min(1).max(32))
        .default(["active", "trialing", "past_due"]),
    })
    .prefault({}),
  sessionTtlSeconds: z
    .number()
    .int()
    .min(300)
    .max(60 * 60 * 24 * 30)
    .default(60 * 60 * 24 * 7),
});
export type MembershipsConfig = z.infer<typeof MembershipsConfigSchema>;

export const MembershipVerifySchema = z.object({
  token: z.string().min(16).max(512),
});
export type MembershipVerifyInput = z.infer<typeof MembershipVerifySchema>;

export const AiTranslationProviderSchema = z.enum([
  "openai",
  "anthropic",
  "cloudflare_workers_ai",
  "cloudflare_ai_gateway",
  "google",
]);
export type AiTranslationProvider = z.infer<typeof AiTranslationProviderSchema>;

export const CloudflareAiGatewayUpstreamSchema = z.enum([
  "openai",
  "workers-ai",
  "google-ai-studio",
]);
export type CloudflareAiGatewayUpstream = z.infer<typeof CloudflareAiGatewayUpstreamSchema>;

export const DEFAULT_OPENAI_TRANSLATION_MODEL = "gpt-6-luna";
export const DEFAULT_WORKERS_AI_TRANSLATION_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
export const DEFAULT_GEMINI_TRANSLATION_MODEL = "gemini-3.6-flash";

export const AiConfigSchema = z.object({
  enabled: z.boolean().default(false),
  provider: AiTranslationProviderSchema.default("openai"),
  defaultLocale: z.string().min(2).max(16).default("en"),
  translationCollections: z.array(z.string()).default(["posts", "pages"]),
  cloudflareAccountId: z.string().max(64).default(""),
  cloudflareWorkersAiModel: z
    .string()
    .min(1)
    .max(128)
    .default(DEFAULT_WORKERS_AI_TRANSLATION_MODEL),
  cloudflareAiGatewayId: z.string().max(64).default(""),
  cloudflareAiGatewayUpstream: CloudflareAiGatewayUpstreamSchema.default("openai"),
  cloudflareAiGatewayModel: z.string().min(1).max(128).default(DEFAULT_OPENAI_TRANSLATION_MODEL),
  googleModel: z.string().min(1).max(128).default(DEFAULT_GEMINI_TRANSLATION_MODEL),
});
export type AiConfig = z.infer<typeof AiConfigSchema>;

export const SocialNetworkIdSchema = z.enum(["bluesky", "mastodon", "linkedin", "x"]);
export type SocialNetworkId = z.infer<typeof SocialNetworkIdSchema>;

export const SocialConfigSchema = z.object({
  enabled: z.boolean().default(false),
  destinations: z
    .array(
      z.object({
        name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/),
        url: z
          .string()
          .max(2048)
          .refine((input) => {
            if (!URL.canParse(input)) {
              return false;
            }
            const url = new URL(input);
            return url.protocol === "https:" && !url.username && !url.password && !url.hash;
          }),
      }),
    )
    .max(5)
    .refine((items) => new Set(items.map(({ name }) => name)).size === items.length)
    .default([]),
  utmSource: z.string().max(64).default("jetpack"),
  utmMedium: z.string().max(64).default("social"),
  utmCampaign: z.string().max(64).default("syndication"),
});
export type SocialConfig = z.infer<typeof SocialConfigSchema>;

export const DashcommercePublicSubscriptionSchema = z.object({
  id: z.string(),
  status: z.string(),
  currency: z.string().optional(),
  unitAmount: z.number().optional(),
  interval: z.string().optional(),
  intervalCount: z.number().optional(),
  currentPeriodEnd: z.number().optional(),
  cancelAtPeriodEnd: z.boolean().optional(),
  providerId: z.string().optional(),
});
export type DashcommercePublicSubscription = z.infer<typeof DashcommercePublicSubscriptionSchema>;

export const AdminFormSubmissionSchema = z.object({
  type: z.literal("form_submit"),
  action_id: z.string(),
  values: z.record(z.string(), z.json()),
});
