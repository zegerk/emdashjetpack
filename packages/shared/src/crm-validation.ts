import {
  array,
  check,
  custom,
  exactOptional,
  literal,
  null_,
  number,
  object,
  optional,
  parse,
  pipe,
  safeParse,
  transform,
  undefined_,
  union,
} from "valibot";
import type { GenericSchema, InferOutput } from "valibot";

export type { GenericSchema, InferOutput };
export {
  array,
  check,
  custom,
  exactOptional,
  literal,
  null_,
  number,
  object,
  optional,
  parse,
  pipe,
  safeParse,
  transform,
  undefined_,
  union,
};
export { intersect, omit } from "valibot";

export const crmString = custom<string>((value) => typeof value === "string");
export const crmOptionalString = optional(crmString);
export const crmMaxLength = <T extends { length: number } = string>(length: number) =>
  check((value: T) => value.length <= length);
export const crmLimitedString = (max: number) => pipe(crmString, crmMaxLength(max));
export const crmArrayLimit = <T extends GenericSchema>(item: T, max: number) =>
  pipe(array(item), crmMaxLength<Array<InferOutput<T>>>(max));
export const crmLiteral = <const T extends string | boolean | number | null | undefined>(
  expected: T,
) => custom<T>((value) => value === expected);
export const crmPicklist = <const T extends ReadonlyArray<string>>(options: T) =>
  custom<T[number]>((value) => typeof value === "string" && options.includes(value));
export const crmPattern = (pattern: RegExp) => check((value: string) => pattern.test(value));
export const crmRegex = (pattern: RegExp) => pipe(crmString, crmPattern(pattern));
const crmNull = crmLiteral(null);
export const crmNullable = <T extends GenericSchema>(schema: T) => union([crmNull, schema]);
export const crmMinLength = <T extends { length: number } = string>(length: number) =>
  check((value: T) => value.length >= length);
export const crmNonempty = crmMinLength(1);
export const crmBoolean = custom<boolean>((value) => typeof value === "boolean");
export const crmOptionalBoolean = optional(crmBoolean);
export const crmUnknown = custom<unknown>(() => true);
export const crmInputMap = pipe(
  custom<object>((value) => value !== null && typeof value === "object" && !Array.isArray(value)),
  transform((value) => {
    const entries: Array<[string, unknown]> = Object.entries(value);
    return Object.fromEntries(
      entries.filter(([key]) => !["__proto__", "constructor", "prototype"].includes(key)),
    );
  }),
);
export type CrmInputMap = InferOutput<typeof crmInputMap>;
const trim = transform((value: string) => value.trim());
export const crmLowercase = transform((value: string) => value.toLowerCase());
export const crmText = (max: number) => pipe(crmString, trim, crmMaxLength(max));
export const crmRequiredText = (max: number) => pipe(crmText(max), crmNonempty);
export const crmRecordId = crmRegex(/^[a-f0-9]{32}$/);
export const crmOptionalRecordId = optional(crmRecordId);

export const crmNumber = custom<number>(
  (value) => typeof value === "number" && Number.isFinite(value),
);

export function crmInteger(minimum = 0, maximum = Number.MAX_SAFE_INTEGER) {
  return custom<number>(
    (value) =>
      typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= minimum &&
      value <= maximum,
  );
}

// Keep the existing CRM email format when changing validation engines.
export const crmEmail = crmPattern(
  /^(?!\.)(?!.*\.\.)([A-Za-z0-9_'+\-.]*)[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/,
);

export const crmNormalizedEmail = pipe(crmText(254), crmEmail, crmLowercase);
const crmBlank = crmLiteral("");
export const crmOptionalBlank = <T extends GenericSchema>(schema: T) =>
  optional(union([schema, crmBlank]), "");
export const crmOptionalEmail = crmOptionalBlank(crmNormalizedEmail);

export function safeParseCrm<T extends GenericSchema>(schema: T, input: unknown) {
  const result = safeParse(schema, input);
  return result.success
    ? { success: true as const, data: result.output }
    : { success: false as const, data: undefined, issues: result.issues };
}

// The CRM contact schemas are also exported from the shared package.
export function withContactParse<T extends GenericSchema>(schema: T) {
  return Object.assign(schema, {
    parse(input: unknown): InferOutput<T> {
      const parsed = safeParse(schema, input);
      if (!parsed.success) {
        throw new Error("Invalid CRM record");
      }
      return parsed.output;
    },
    safeParse: (input: unknown) => {
      const result = safeParseCrm(schema, input);
      return result.success
        ? result
        : {
            ...result,
            error: {
              issues: result.issues.map(({ path }) => ({
                path: path?.map(({ key }) => key) ?? [],
              })),
            },
          };
    },
  });
}
