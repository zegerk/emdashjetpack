import {
  custom as valCustom,
  object as valObject,
  optional as valOptional,
  pipe as valPipe,
  union as valUnion,
  crmLiteral,
  crmPicklist,
  crmPattern,
  crmString,
  crmOptionalBoolean,
  crmOptionalRecordId,
  crmMinLength,
  crmText as text,
} from "./crm-validation.js";
import { crmCursor, crmRecordId as id, crmRevision } from "./crm-workspace.js";
const owner = valCustom<`${"contact" | "company" | "document"}:${string}`>(
  (value) => typeof value === "string" && /^(contact|company|document):[a-f0-9]{32}$/.test(value),
);
export { owner as crmFileOwnerSchema };
export const crmFileInput = {
  filename: text(255),
  title: text(120),
  description: text(600),
  content: valPipe(crmString, crmMinLength(4), crmPattern(/^[a-zA-Z0-9+/]+={0,2}$/)),
};
export const fileRequest = valUnion([
  valObject({
    operation: crmLiteral("list"),
    owner: valOptional(owner),
    cursor: crmCursor,
    uploads: crmOptionalBoolean,
  }),
  valObject({ operation: crmLiteral("download"), id, contentKey: crmOptionalRecordId }),
  valObject({
    operation: crmPicklist(["visibility", "remove", "replace"]),
    owner,
    id,
    revision: crmRevision,
    shared: crmOptionalBoolean,
    replacement: valOptional(valObject(crmFileInput)),
  }),
  valObject({
    operation: crmLiteral("upload"),
    owner: valOptional(owner),
    ...crmFileInput,
  }),
]);
