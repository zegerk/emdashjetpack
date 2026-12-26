import {
  CrmContactRecordSchema,
  LeadSubmissionSchema,
  generateRandomToken,
} from "../../shared/src/index.ts";
import type { SandboxedPlugin } from "emdash/plugin";
import { pluginRoute } from "emdash/plugin";

const plugin: SandboxedPlugin = {
  routes: {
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
        const collection = ctx.storage.contacts;
        if (!collection) {
          throw new Error("CRM contacts storage is unavailable.");
        }
        const note = submission.notes?.trim();
        const now = new Date().toISOString();
        const notes = note ? [{ at: now, type: "note" as const, summary: note }] : [];

        for (let attempt = 0; attempt < 12; attempt++) {
          const {
            items: [row],
          } = await collection.query({ where: { email }, limit: 1 });
          if (row) {
            const current = await collection.getVersioned(row.id);
            if (!current) {
              continue;
            }
            const contact = CrmContactRecordSchema.parse(current.value);
            const saved = await collection.compareAndSet(row.id, current.revision, {
              ...contact,
              name: submission.name ?? contact.name,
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

          const contactId = generateRandomToken(16);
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
          try {
            const saved = await collection.compareAndSet(contactId, null, record);
            if (saved.applied) {
              return { ok: true, contactId, created: true };
            }
          } catch (error) {
            // A concurrent creator can win the unique email constraint using a different ID.
            const existing = await collection.query({ where: { email }, limit: 1 });
            if (existing.items.length === 0) {
              throw error;
            }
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
