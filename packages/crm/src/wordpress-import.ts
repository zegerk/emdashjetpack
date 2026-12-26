import { CrmContactFieldsSchema } from "../../shared/src/crm-contacts.js";
import type { CrmContactRecord } from "../../shared/src/crm-contacts.js";

import type { contacts } from "./contacts.js";
import { contactByEmail, createContact, newManagedContact } from "./contacts.js";

const MAX_ROWS = 50;
const MAX_CSV_BYTES = 48 * 1024;
const MAX_REPORTED_ERRORS = 5;

function parseCsv(csv: string): Array<Array<string>> | undefined {
  const source = csv.replace(/^\uFEFF/, "");
  const rows: Array<Array<string>> = [];
  // Match one field and its delimiter at the current offset. A doubled quote escapes a quote.
  const field = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n|\r|\n|$)/y;
  let row: Array<string> = [];
  let separator: string | undefined;
  do {
    const match = field.exec(source);
    if (!match) {
      return;
    }
    row.push(match[1]?.replaceAll('""', '"') ?? match[2] ?? "");
    separator = match[3];
    if (separator !== ",") {
      if (row.length > 1 || row[0]?.trim()) {
        rows.push(row);
      }
      row = [];
    }
  } while (separator === "," || field.lastIndex < source.length);
  return rows;
}

export function readWordPressContacts(csv: unknown) {
  const errors: Array<string> = [];
  const records: Array<CrmContactRecord> = [];
  if (typeof csv !== "string" || new TextEncoder().encode(csv).length > MAX_CSV_BYTES) {
    return { errors: ["Paste a CSV batch up to 48 KiB."], records };
  }

  const rows = parseCsv(csv);
  if (!rows || rows.some((row) => row.length !== rows[0]?.length)) {
    return {
      errors: ["Check the CSV quoting and make sure each row has the same columns."],
      records,
    };
  }
  const [header, ...data] = rows;
  const columns = header?.map((field) => field.toLowerCase().trim());
  if (!columns?.includes("email") || new Set(columns).size !== columns.length) {
    return { errors: ["Use a header row with unique columns and an Email column."], records };
  }
  if (data.length === 0 || data.length > MAX_ROWS) {
    return { errors: ["Include between 1 and 50 contact rows per batch."], records };
  }

  const seen = new Set<string>();
  for (const [index, row] of data.entries()) {
    const get = (column: string) => row[columns.indexOf(column)]?.trim() ?? "";
    const status = get("status");
    const contactId = get("id") || get("contact id");
    const result = CrmContactFieldsSchema.safeParse({
      email: get("email"),
      name: get("name") || [get("first name"), get("last name")].filter(Boolean).join(" "),
      tags: get("tags"),
      stage: (get("stage") || status || "lead").toLowerCase(),
      note: "",
    });
    if (!result.success || status.length > 120 || (contactId && !/^\d{1,20}$/.test(contactId))) {
      const field = result.success
        ? "WordPress contact ID or status"
        : result.error.issues[0]?.path[0];
      errors.push(`Contact row ${index + 1} has an invalid ${String(field ?? "field")}.`);
      continue;
    }
    if (seen.has(result.data.email)) {
      errors.push(`Contact row ${index + 1} repeats an email from this batch.`);
      continue;
    }
    seen.add(result.data.email);
    records.push(
      newManagedContact(result.data, "wordpress", {
        contactId: contactId || undefined,
        status: status || undefined,
      }),
    );
  }
  if (errors.length > MAX_REPORTED_ERRORS) {
    const remaining = errors.length - MAX_REPORTED_ERRORS;
    errors.splice(MAX_REPORTED_ERRORS, remaining, `Additional invalid rows: ${remaining}.`);
  }
  return { errors, records };
}

export async function importWordPressContacts(
  collection: ReturnType<typeof contacts>,
  records: Array<CrmContactRecord>,
) {
  let created = 0;
  for (const record of records) {
    if (await contactByEmail(collection, record.email)) {
      continue;
    }
    if (await createContact(collection, record)) {
      created++;
    }
  }
  return { created, skipped: records.length - created };
}
