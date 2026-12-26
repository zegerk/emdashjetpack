import type { ContentEditorActionResponse } from "@emdash-cms/blocks/server";
import type { SandboxedPlugin } from "emdash/plugin";
import { pluginRoute } from "emdash/plugin";

import { adminRoute } from "./admin/dashboard.js";
import { loadAiConfig } from "./modules/config.js";
import { createTranslatedDraft, readTranslatableFields } from "./modules/translate.js";

function actionError(message: string): ContentEditorActionResponse {
  return { toast: { type: "error", message } };
}

const plugin: SandboxedPlugin = {
  routes: {
    admin: adminRoute,
    "editor-translate": pluginRoute({
      methods: ["POST"],
      request: { body: "json" },
      handler: async (routeCtx, ctx) => {
        const config = await loadAiConfig(ctx);
        if (!config.enabled) {
          return actionError("Enable translation in Editorial AI settings.");
        }
        const entry = routeCtx.ui?.entry;
        if (!entry) {
          return actionError("Open a content entry to translate it.");
        }
        if (!config.translationCollections.includes(entry.collection)) {
          return actionError("Translation is off for this collection.");
        }

        const input = routeCtx.input;
        const targetLocale =
          input &&
          typeof input === "object" &&
          "targetLocale" in input &&
          typeof input.targetLocale === "string" &&
          input.targetLocale.trim()
            ? input.targetLocale.trim()
            : config.defaultLocale;

        if (targetLocale.length > 35 || !/^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/i.test(targetLocale)) {
          return actionError("Choose a valid target locale in Editorial AI settings.");
        }

        const content = ctx.content;
        const source = await content?.get(entry.collection, entry.id);
        if (!content || !source) {
          return actionError("The source entry is unavailable.");
        }
        if (source.locale?.toLowerCase() === targetLocale.toLowerCase()) {
          return actionError("Choose a target locale different from the source language.");
        }
        const fields = readTranslatableFields(source);
        if (!fields) {
          return actionError("Add a title to the source entry before translating it.");
        }

        try {
          const group = await content.getTranslations?.(entry.collection, entry.id);
          if (
            group?.translations.some(
              ({ locale }) => locale?.toLowerCase() === targetLocale.toLowerCase(),
            )
          ) {
            return actionError("A linked translation already exists for the target locale.");
          }
          const result = await createTranslatedDraft(ctx, config, {
            collection: entry.collection,
            entryId: entry.id,
            targetLocale,
            ...fields,
          });
          if (!result.ok) {
            return actionError(
              result.message ?? "The provider did not return a complete translation.",
            );
          }
          return {
            toast: { type: "success", message: "Translated draft created." },
            navigate: { kind: "content", collection: entry.collection, id: result.entryId },
          } satisfies ContentEditorActionResponse;
        } catch {
          return actionError(
            "Could not create a draft. Check that the target locale is configured and has no linked translation.",
          );
        }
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
