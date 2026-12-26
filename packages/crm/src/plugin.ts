import { CrmContactRecordSchema, LeadSubmissionSchema } from "../../shared/src/crm-contacts.js";
import { pluginRoute } from "emdash/plugin";
import type { SandboxedPlugin } from "emdash/plugin";

import { adminRoute } from "./admin/contacts.js";
import { billingExportRoute } from "./billing-export.js";
import { clientPortalRoute } from "./client-portal.js";
import { commerceSyncRoute } from "./commerce.js";
import { contactByEmail, contacts, createContact } from "./contacts.js";
import { filesRoute } from "./files.js";
import { hostedInvoiceWebhook } from "./hosted-invoice-payment.js";
import { stripeInvoiceWebhook } from "./stripe-invoice-payment.js";
import { ensureTaskSchedule, sendTaskReminders, TASK_REMINDERS } from "./tasks.js";

const plugin: SandboxedPlugin = {
  hooks: {
    "plugin:activate": (_event, ctx) => ensureTaskSchedule(ctx),
    "plugin:deactivate": async (_event, ctx) => {
      await ctx.cron?.cancel(TASK_REMINDERS);
    },
    cron: async ({ name, scheduledAt }, ctx) => {
      if (name === TASK_REMINDERS) {
        await sendTaskReminders(ctx, scheduledAt);
      }
    },
  },
  routes: {
    admin: adminRoute,
    "billing-export": billingExportRoute,
    "client-portal": clientPortalRoute,
    "commerce-sync": commerceSyncRoute,
    files: filesRoute,
    "stripe-invoice-webhook": stripeInvoiceWebhook,
    "paystack-invoice-webhook": hostedInvoiceWebhook("paystack"),
    "flutterwave-invoice-webhook": hostedInvoiceWebhook("flutterwave"),
    leads: pluginRoute({
      public: true,
      methods: ["POST"],
      request: { body: "json", maxBytes: 8192 },
      handler: async (routeCtx, ctx) => {
        const parsed = LeadSubmissionSchema.safeParse(routeCtx.input);
        if (!parsed.success) {
          return { ok: false, error: "invalid_payload" };
        }

        const submission = parsed.data;
        if (submission.website_url) {
          return { ok: false, error: "spam_rejected" };
        }

        const email = submission.email.toLowerCase();
        const collection = contacts(ctx);
        const note = submission.notes?.trim();
        const now = new Date().toISOString();
        const notes = note ? [{ at: now, type: "note" as const, summary: note }] : [];

        for (let attempt = 0; attempt < 12; attempt++) {
          const row = await contactByEmail(collection, email);
          if (row) {
            const current = await collection.getVersioned(row.id);
            if (!current) {
              continue;
            }
            const contact = CrmContactRecordSchema.parse(current.value);
            if (contact.email !== email) {
              continue;
            }
            const saved = await collection.compareAndSet(row.id, current.revision, {
              ...contact,
              name: contact.nameManaged ? contact.name : (submission.name ?? contact.name),
              tags: [...new Set([...contact.tags, ...submission.tags])],
              updatedAt: now,
              timeline: [
                ...contact.timeline,
                { at: now, type: "form_submit", summary: `Lead form (${submission.source})` },
                ...notes,
              ],
            });
            if (saved.applied) {
              return { ok: true, contactId: row.id, created: false };
            }
            continue;
          }

          const record = CrmContactRecordSchema.parse({
            email,
            name: submission.name,
            stage: "lead",
            tags: submission.tags,
            source: submission.source,
            createdAt: now,
            updatedAt: now,
            timeline: [
              { at: now, type: "created", summary: `Lead captured (${submission.source})` },
              ...notes,
            ],
          });
          const contactId = await createContact(collection, record);
          if (contactId) {
            return { ok: true, contactId, created: true };
          }
        }
        throw new Error("Contact changed. Please retry.");
      },
    }),
    health: {
      handler: async (_routeCtx, ctx) => ({
        ok: true,
        pluginId: ctx.plugin.id,
      }),
    },
  },
};

export default plugin;
