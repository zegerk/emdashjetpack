import {
  check as valCheck,
  object as valObject,
  optional as valOptional,
  pipe as valPipe,
  crmPicklist,
  crmRequiredText,
  crmLimitedString,
  crmRegex,
  crmBoolean,
  crmLowercase,
  crmOptionalBlank,
  crmOptionalEmail,
  crmRecordId,
  crmText as field,
} from "./crm-validation.js";
import type { InferOutput } from "./crm-validation.js";
import { crmOptionalStage } from "./crm-contacts.js";
export { crmRecordId };
export const crmRevision = crmRegex(/^[^:]{1,128}$/);
export const crmCursor = valOptional(crmLimitedString(2048));
export const crmSelection = valObject({ id: crmRecordId, cursor: crmCursor });
const label = crmRequiredText(120);
const optionalId = crmOptionalBlank(crmRecordId);
export const crmCompanyFields = valObject({
  name: label,
  email: crmOptionalEmail,
  phone: valOptional(field(50), ""),
  notes: valOptional(field(2000), ""),
});
export type CrmCompany = InferOutput<typeof crmCompanyFields> & {
  sortName: string;
  wordpress?: {
    source: string;
    id: string;
    status: string;
    address: string;
    secondaryAddress: string;
  };
};
export const crmCompanySearch = valObject({
  search: valOptional(valPipe(field(120), crmLowercase), ""),
  cursor: crmCursor,
});
export type CrmCompanySearch = InferOutput<typeof crmCompanySearch>;
export const crmCompanyPicker = valObject({
  ...crmCompanySearch.entries,
  id: crmRecordId,
});
export const crmCompanyAssignment = valObject({
  id: crmRecordId,
  revision: crmRevision,
  companyId: optionalId,
});
export const crmSegmentFields = valObject({
  name: label,
  mode: valOptional(crmPicklist(["all", "any"]), "all"),
  stage: crmOptionalStage,
  tag: valOptional(field(48), ""),
  email: valOptional(valPipe(field(254), crmLowercase), ""),
  orders: valOptional(crmPicklist(["", "yes", "no"]), ""),
  companyId: optionalId,
});
export const crmSegmentEditor = valPipe(
  crmSegmentFields,
  valCheck(
    ({ stage, tag, email, orders, companyId }) =>
      Boolean(stage || tag || email || orders || companyId),
    "Choose at least one condition.",
  ),
);
export type CrmSegment = InferOutput<typeof crmSegmentFields>;
export const crmTaskScope = valObject({
  contactId: optionalId,
  companyId: optionalId,
});
export const crmDate = valPipe(
  crmRegex(/^\d{4}-\d{2}-\d{2}$/),
  valCheck((day) => {
    const date = new Date(`${day}T00:00:00.000Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day;
  }),
);
export const crmOptionalDate = crmOptionalBlank(crmDate);
const time = crmRegex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
export const crmTaskFields = valObject({
  title: label,
  notes: valOptional(field(2000), ""),
  day: crmDate,
  time,
  endDay: crmOptionalDate,
  endTime: crmOptionalBlank(time),
  assignee: crmRequiredText(128),
  showInAgenda: valOptional(crmBoolean, true),
  reminder: valOptional(crmBoolean, false),
});
export const crmTaskEditor = valPipe(
  crmTaskFields,
  valCheck(
    ({ day, time, endDay, endTime }) =>
      (!endDay && !endTime) ||
      Boolean(endDay && endTime && `${endDay}T${endTime}` > `${day}T${time}`),
  ),
);
export const crmAgendaFilter = valObject({
  ...crmTaskScope.entries,
  status: valOptional(crmPicklist(["open", "complete", "all"]), "open"),
  visibility: valOptional(crmPicklist(["agenda", "all"]), "agenda"),
  day: crmOptionalDate,
  cursor: crmCursor,
});
export type CrmTaskScope = InferOutput<typeof crmTaskScope>;
export type CrmAgendaFilter = InferOutput<typeof crmAgendaFilter>;
export type CrmTask = CrmTaskScope & {
  title: string;
  notes: string;
  startsAt: string;
  endsAt?: string;
  assignee: string;
  showInAgenda: boolean;
  status: "open" | "complete";
  reminderState: "off" | "queued" | "sending" | "sent" | "uncertain" | "skipped";
  remindAt?: string;
  claimUntil?: number;
};
