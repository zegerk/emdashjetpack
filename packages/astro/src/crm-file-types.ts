import type { InferOutput } from "valibot";
import {
  array,
  boolean,
  literal,
  object,
  optional,
  picklist,
  safeParse,
  string,
  union,
} from "valibot";
export const CRM_ADMIN_ROLE = 50;
export const CRM_FILE_MAX_BYTES = 1024 * 1024;
export const CRM_FILE_FORM_BYTES = CRM_FILE_MAX_BYTES + 8192;
export const CRM_FILE_JSON_BYTES = Math.ceil(CRM_FILE_MAX_BYTES / 3) * 4 + 8192;

export type CrmFileOwner = `${"contact" | "company" | "document"}:${string}`;

export type CrmFile = {
  owner: CrmFileOwner;
  filename: string;
  title: string;
  description: string;
  createdAt: string;
  visibility: "private" | "shared";
  contentKey?: string | undefined;
};

type FileUpload = { filename: string; title: string; description: string; content: string };
type FileEdit = { owner: CrmFileOwner; id: string; revision: string };

export type CrmFileInput =
  | { operation: "list"; owner?: CrmFileOwner; cursor?: string; uploads?: boolean }
  | { operation: "download"; id: string; contentKey?: string }
  | ({ operation: "visibility"; shared: boolean } & FileEdit)
  | ({ operation: "remove" } & FileEdit)
  | ({ operation: "replace"; replacement: FileUpload } & FileEdit)
  | ({ operation: "upload"; owner?: CrmFileOwner } & FileUpload);

const fileResult = union([
  object({
    view: literal("list"),
    label: string(),
    items: array(
      object({
        title: string(),
        description: string(),
        visibility: picklist(["private", "shared"]),
        contentKey: optional(string()),
        id: string(),
        revision: optional(string()),
        uploaderEmail: optional(string()),
      }),
    ),
    canUpload: optional(boolean()),
    canShare: optional(boolean()),
    cursor: optional(string()),
  }),
  object({
    view: literal("download"),
    filename: string(),
    content: string(),
  }),
  object({
    view: picklist([
      "unlinked",
      "invalid",
      "missing",
      "updated",
      "conflict",
      "unavailable",
      "upload-disabled",
    ]),
  }),
]);

export type CrmFileResult = InferOutput<typeof fileResult>;

export function readCrmFileResult(data: unknown): CrmFileResult {
  const parsed = safeParse(fileResult, data);
  return parsed.success ? parsed.output : { view: "unavailable" };
}
