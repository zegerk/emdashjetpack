import {
  crmLiteral,
  crmNumber,
  exactOptional as valExactOptional,
  object as valObject,
  optional as valOptional,
  union as valUnion,
  crmPicklist,
  crmString,
  withContactParse,
  crmNormalizedEmail,
  safeParseCrm,
} from "../../shared/src/crm-validation.js";
import { CrmContactRecordSchema } from "../../shared/src/crm-contacts.js";
import { crmFileOwnerSchema, fileRequest } from "../../shared/src/crm-file-request.js";
import { validatedStorage } from "../../shared/src/validated-storage.js";
import { pluginRoute } from "emdash/plugin";
import type { PluginContext } from "emdash/plugin";

import { CRM_FILE_JSON_BYTES, CRM_FILE_MAX_BYTES } from "../../astro/src/crm-file-types.js";
import type { CrmFile, CrmFileResult } from "../../astro/src/crm-file-types.js";
import { generateRandomToken } from "../../shared/src/crypto.js";
import { notifyDocumentClients } from "./attachment-notifications.js";
import { billingEmail } from "./billing-email.js";
import {
  PORTAL_SUBSCRIBER_ROLE,
  companyName,
  portalAccess,
  portalDocumentScope,
  visibleStatuses,
} from "./client-portal.js";
import { documents } from "./billing.js";
import { contacts } from "./contacts.js";
import { billingPortalUrl } from "./invoice-checkout-state.js";
import { CRM_ADMIN_ROLE } from "./tasks.js";

// Keep each encoded record under EmDash's 1 MiB storage limit, including its JSON envelope.
const PART_SIZE = 768 * 1024;
type FileMetadata = CrmFile & { parts: number; uploaderId?: string; uploaderEmail?: string };
type FileRow = FileMetadata | { owner?: undefined; removed: true };

function partIds(id: string, parts: number) {
  return Array.from({ length: parts }, (_, index) => `${id}:${index}`);
}

const crmFileOwner = crmFileOwnerSchema;
const fileRowSchema = withContactParse(
  valUnion([
    valObject({
      owner: crmFileOwner,
      filename: crmString,
      title: crmString,
      description: crmString,
      createdAt: crmString,
      visibility: crmPicklist(["private", "shared"]),
      contentKey: valOptional(crmString),
      parts: crmNumber,
      uploaderId: valExactOptional(crmString),
      uploaderEmail: valExactOptional(crmString),
    }),
    valObject({
      owner: valExactOptional(crmLiteral(undefined)),
      removed: crmLiteral(true),
    }),
  ]),
);

export function crmFiles(ctx: PluginContext) {
  return validatedStorage(ctx.storage.files, fileRowSchema);
}

const fileContentSchema = withContactParse(valObject({ content: crmString }));

function fileContents(ctx: PluginContext) {
  return validatedStorage(ctx.storage.file_contents, fileContentSchema);
}

function writeFileParts(ctx: PluginContext, keys: Array<string>, content: string) {
  return fileContents(ctx).putMany(
    keys.map((id, index) => ({
      id,
      data: { content: content.slice(index * PART_SIZE, (index + 1) * PART_SIZE) },
    })),
  );
}

export function checkFileContent(name: string, content: string) {
  const filename = name.replaceAll(/[\\/\p{Cc}\p{Cf}\p{Cs}]/gu, "_");
  const padding = content.endsWith("==") ? 2 : content.endsWith("=") ? 1 : 0;
  if (
    filename &&
    !/^\.+$/.test(filename) &&
    content.length % 4 === 0 &&
    (content.length / 4) * 3 - padding <= CRM_FILE_MAX_BYTES
  ) {
    return filename;
  }
}

export async function storeCrmFile(
  ctx: PluginContext,
  file: Omit<FileMetadata, "parts">,
  content: string,
  importId?: string,
) {
  const key = importId ?? generateRandomToken(16);
  const metadata = crmFiles(ctx);
  if (importId && (await metadata.exists(key))) {
    return false;
  }
  const contents = fileContents(ctx);
  const keys = partIds(key, Math.ceil(content.length / PART_SIZE));
  // Publish metadata only after every part is stored.
  try {
    await writeFileParts(ctx, keys, content);
    return (await metadata.compareAndSet(key, null, { ...file, parts: keys.length })).applied;
  } catch (error) {
    if (importId) {
      throw error;
    } // A retry uses the same content-addressed parts.
    if (await metadata.exists(key)) {
      return true;
    }
    await contents.deleteMany(keys);
    throw error;
  }
}

export const filesRoute = pluginRoute({
  methods: ["POST"],
  permission: "plugins:manage",
  request: { body: "json", maxBytes: CRM_FILE_JSON_BYTES },
  handler: async ({ input, user }, ctx): Promise<CrmFileResult> => {
    if (!user) {
      return { view: "unlinked" };
    }
    const staff = user.role >= CRM_ADMIN_ROLE;
    const access =
      user.role === PORTAL_SUBSCRIBER_ROLE
        ? await portalAccess(ctx, user.id, user.email.trim().toLowerCase())
        : undefined;
    if (!staff && !access) {
      return { view: "unlinked" };
    }

    const parsed = safeParseCrm(fileRequest, input);
    if (!parsed.success) {
      return { view: "invalid" };
    }
    const request = parsed.data;
    const metadata = crmFiles(ctx);
    const fileSubject = async (subject: string) => {
      const [kind, recordId] = subject.split(":");
      if (!recordId) {
        return;
      }
      if (kind === "document") {
        const doc = await documents(ctx).get(recordId);
        if (doc && (staff || (access && (await portalDocumentScope(ctx, doc, access))))) {
          return {
            label: doc.title,
            doc,
            documentId: recordId,
            canShare: Boolean(
              (doc.contactId || doc.companyId) && visibleStatuses.includes(doc.status),
            ),
          };
        }
        return;
      }
      if (kind === "company") {
        if (staff || access?.companyIds.includes(recordId)) {
          return { label: await companyName(ctx, recordId) };
        }
        return;
      }
      if (!staff && access?.contactId !== recordId) {
        return;
      }
      const contact = CrmContactRecordSchema.safeParse(await contacts(ctx).get(recordId)).data;
      const name = contact?.name || contact?.email;
      return { label: typeof name === "string" ? name : undefined };
    };

    if (request.operation === "download") {
      const file = await metadata.get(request.id);
      if (!file?.owner || file.contentKey !== request.contentKey) {
        return { view: "missing" };
      }
      if (!staff && file.visibility !== "shared" && file.uploaderId !== user.id) {
        return { view: "missing" };
      }
      if (!(await fileSubject(file.owner))?.label) {
        return { view: "missing" };
      }
      const keys = partIds(file.contentKey ?? request.id, file.parts);
      const parts = await fileContents(ctx).getMany(keys);
      const chunks = keys.map((key) => parts.get(key)?.content);
      if (!chunks.length || chunks.some((chunk) => !chunk)) {
        return { view: "missing" };
      }
      return { view: "download", filename: file.filename, content: chunks.join("") };
    }
    const subject = request.owner ?? (access && (`contact:${access.contactId}` as const));
    if (!subject) {
      return { view: "missing" };
    }
    const scope = await fileSubject(subject);
    if (!scope?.label) {
      return { view: "missing" };
    }
    const document = scope.documentId;
    const uploadsEnabled = () => ctx.settings.get<boolean>("clientPortalUploads");
    const uploader = !staff && { uploaderId: user.id, uploaderEmail: user.email };
    const notify = async (action: "uploaded" | "replaced" | "removed", filename: string) => {
      if (staff || !scope.doc || !document || !ctx.email) {
        return;
      }
      try {
        const to = safeParseCrm(
          crmNormalizedEmail,
          await ctx.settings.get("clientAttachmentAlertEmail"),
        ).data;
        if (!to) {
          return;
        }
        const path = `_emdash/admin/jetpack-crm/files?document=${document}`;
        const portal = await billingPortalUrl(ctx);
        const link = portal
          ? new URL(path, portal.replace(/jetpack\/client\/?$/, "")).href
          : ctx.url(`/${path}`);
        const message = await billingEmail(ctx, scope.doc, document, link, action, {
          email: user.email,
          filename,
        });
        if (message) {
          await ctx.email.send({ to, ...message });
        }
      } catch {
        ctx.log.warn("CRM attachment alert delivery failed", { document });
      }
    };
    if (request.operation === "list") {
      if (request.uploads && !access) {
        return { view: "unlinked" };
      }
      const filter = request.uploads
        ? { uploaderId: user.id }
        : staff
          ? {}
          : { visibility: "shared" };
      const { items, cursor } = await metadata.query({
        where: { owner: subject, ...filter },
        orderBy: { createdAt: "desc" },
        limit: 20,
        ...(request.cursor && { cursor: request.cursor }),
      });
      const editable = staff || (document && request.uploads);
      const rows = await Promise.all(
        items.map(async ({ id, data }) => {
          const latest = editable ? await metadata.getVersioned(id) : undefined;
          const current = editable ? latest?.value : data;
          if (current?.owner !== subject || (request.uploads && current.uploaderId !== user.id)) {
            return;
          }
          const revision = latest?.revision;
          if (staff) {
            return { ...current, id, revision };
          }
          const { title, description, visibility, contentKey } = current;
          return { id, title, description, visibility, contentKey, revision };
        }),
      );
      const canUpload = request.uploads && (await uploadsEnabled()) === true;
      return {
        view: "list",
        label: scope.label,
        items: rows.filter((item) => item !== undefined),
        cursor,
        ...(canUpload && { canUpload: true }),
        ...(scope.canShare === false && { canShare: false }),
      };
    }

    if (request.operation !== "upload") {
      const { id, revision, operation, shared, replacement } = request;
      if (operation === "visibility" ? !staff : !document) {
        return { view: staff ? "invalid" : "unlinked" };
      }
      const file = await metadata.getVersioned(id);
      if (file?.value.owner !== subject || (!staff && file.value.uploaderId !== user.id)) {
        return { view: "missing" };
      }
      if (file.revision !== revision) {
        return { view: "conflict" };
      }
      const old = file.value;
      // Keep the row ID retired on removal so a WordPress replay cannot restore its link.
      let next: FileRow = { removed: true };
      let staged: Array<string> = [];
      if (operation === "visibility") {
        if (shared === undefined || (shared && scope.canShare === false)) {
          return { view: "invalid" };
        }
        next = { ...old, visibility: shared ? ("shared" as const) : ("private" as const) };
      } else if (operation === "replace") {
        if (!replacement) {
          return { view: "invalid" };
        }
        if (!staff && (await uploadsEnabled()) !== true) {
          return { view: "upload-disabled" };
        }
        const { content, title, description } = replacement;
        const filename = checkFileContent(replacement.filename, content);
        if (!filename) {
          return { view: "invalid" };
        }
        const contentKey = generateRandomToken(16);
        staged = partIds(contentKey, Math.ceil(content.length / PART_SIZE));
        await writeFileParts(ctx, staged, content);
        next = {
          owner: subject,
          createdAt: old.createdAt,
          contentKey,
          filename,
          title: title || filename,
          description,
          parts: staged.length,
          visibility: "private" as const,
          ...uploader,
        };
      }

      // The CAS switches the download key and revokes the former link in one write.
      const saved = await metadata.compareAndSet(id, revision, next);
      if (operation !== "visibility") {
        const retired = saved.applied ? partIds(old.contentKey ?? id, old.parts) : staged;
        if (retired.length) {
          await fileContents(ctx)
            .deleteMany(retired)
            .catch(() => {});
        }
        if (saved.applied && !staff) {
          await notify(`${operation}d`, next.owner ? next.filename : old.filename);
        }
      }
      if (saved.applied && staff && scope.doc && document) {
        const wasShared = old.visibility === "shared";
        const onlyUploader =
          !wasShared && old.uploaderId && old.uploaderEmail
            ? { id: old.uploaderId, email: old.uploaderEmail }
            : undefined;
        const sharing = operation === "visibility";
        if (sharing ? shared && !wasShared : wasShared || onlyUploader) {
          await notifyDocumentClients(
            ctx,
            scope.doc,
            document,
            sharing ? "shared" : `${operation}d`,
            sharing ? undefined : onlyUploader,
          );
        }
      }
      return { view: saved.applied ? "updated" : "conflict" };
    }
    if (!staff && (await uploadsEnabled()) !== true) {
      return { view: "upload-disabled" };
    }

    const { content, description, title } = request;
    const filename = checkFileContent(request.filename, content);
    if (!filename) {
      return { view: "invalid" };
    }
    const applied = await storeCrmFile(
      ctx,
      {
        owner: subject,
        filename,
        title: title || filename,
        description,
        createdAt: new Date().toISOString(),
        visibility: "private",
        ...uploader,
      },
      content,
    );
    if (applied) {
      await notify("uploaded", filename);
    }
    return { view: applied ? "updated" : "conflict" };
  },
});
