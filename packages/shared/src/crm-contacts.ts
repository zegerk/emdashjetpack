import {
  array as valArray,
  object as valObject,
  optional as valOptional,
  pipe as valPipe,
  transform as valTransform,
  union as valUnion,
  crmInputMap,
  crmArrayLimit,
  crmMaxLength,
  crmLiteral,
  crmPicklist,
  crmNonempty,
  crmLimitedString,
  crmOptionalString,
  crmString,
  crmOptionalBlank,
  crmOptionalBoolean,
  crmEmail,
  crmLowercase,
  withContactParse,
  crmInteger,
  crmNormalizedEmail,
  crmRecordId,
  crmText,
  crmUnknown,
} from "./crm-validation.js";
import type { InferOutput } from "./crm-validation.js";
export const LeadSubmissionSchema = /* @__PURE__ */ withContactParse(
  valObject({
    email: valPipe(crmString, crmEmail, crmMaxLength(254)),
    name: valOptional(valPipe(crmString, crmNonempty, crmMaxLength(120))),
    source: valOptional(crmLimitedString(128), "website"),
    tags: valOptional(crmArrayLimit(crmLimitedString(48), 10), []),
    notes: valOptional(crmLimitedString(2000)),
    website_url: valOptional(crmLimitedString(512)),
  }),
);
export type LeadSubmission = InferOutput<typeof LeadSubmissionSchema>;
export const contactStages = ["lead", "qualified", "customer", "churned"] as const;
export const ContactStageSchema = /* @__PURE__ */ withContactParse(crmPicklist(contactStages));
export const crmOptionalStage = /* @__PURE__ */ crmOptionalBlank(ContactStageSchema);
export type ContactStage = InferOutput<typeof ContactStageSchema>;
export const CrmContactRecordSchema = /* @__PURE__ */ withContactParse(
  valObject({
    email: valPipe(crmString, crmEmail),
    name: crmOptionalString,
    nameManaged: crmOptionalBoolean,
    stageManaged: crmOptionalBoolean,
    companyId: crmOptionalString,
    portalUserId: crmOptionalString,
    portalCompanyIds: valOptional(valArray(crmRecordId)),
    wordpress: valOptional(valObject({ contactId: crmOptionalString, status: crmOptionalString })),
    stage: valOptional(ContactStageSchema, "lead"),
    tags: valOptional(valArray(crmString), []),
    source: crmString,
    createdAt: crmString,
    updatedAt: crmString,
    timeline: valOptional(
      valArray(
        valObject({
          at: crmString,
          type: crmPicklist(["created", "form_submit", "stage_change", "note", "newsletter_optin"]),
          summary: crmString,
        }),
      ),
      [],
    ),
  }),
);
export type CrmContactRecord = InferOutput<typeof CrmContactRecordSchema>;
const parsedTags = /* @__PURE__ */ valPipe(
  crmLimitedString(16_000),
  valTransform((input) => [
    ...new Set(
      input
        .split("|")
        .map((tag) => tag.trim())
        .filter(Boolean),
    ),
  ]),
);
const tagsSchema = /* @__PURE__ */ valPipe(parsedTags, crmArrayLimit(crmLimitedString(48), 200));
export const CrmContactFieldsSchema = /* @__PURE__ */ withContactParse(
  valObject({
    email: crmNormalizedEmail,
    name: crmText(120),
    stage: ContactStageSchema,
    tags: tagsSchema,
    note: crmText(2000),
  }),
);
export type CrmContactFields = InferOutput<typeof CrmContactFieldsSchema>;
export const CrmAdminActionSchema = /* @__PURE__ */ withContactParse(
  valUnion([
    valObject({ type: crmLiteral("page_load"), page: crmOptionalString }),
    valObject({
      type: crmLiteral("block_action"),
      action_id: crmString,
      value: valOptional(crmUnknown),
    }),
    valObject({
      type: crmLiteral("form_submit"),
      action_id: crmString,
      values: crmInputMap,
    }),
  ]),
);
export type CrmAdminAction = InferOutput<typeof CrmAdminActionSchema>;
export const CrmContactFilterSchema = /* @__PURE__ */ withContactParse(
  valObject({
    stage: crmOptionalStage,
    email: valOptional(valPipe(crmText(254), crmLowercase), ""),
    cursor: valOptional(crmLimitedString(2048)),
  }),
);
export const CrmActivitySelectionSchema = /* @__PURE__ */ withContactParse(
  valObject({
    id: crmRecordId,
    before: valOptional(crmInteger()),
  }),
);
export type CrmContactFilter = InferOutput<typeof CrmContactFilterSchema>;
