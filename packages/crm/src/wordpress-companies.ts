import {
  object as valObject,
  optional as valOptional,
  crmString,
  withContactParse,
  crmLiteral,
  crmRegex,
  crmNormalizedEmail,
  crmText,
  safeParseCrm,
} from "../../shared/src/crm-validation.js";
import type { CrmInputMap } from "../../shared/src/crm-validation.js";
import { validatedStorage } from "../../shared/src/validated-storage.js";
import type { PluginContext } from "emdash/plugin";

import { CrmContactRecordSchema } from "../../shared/src/crm-contacts.js";
import { crmCompanyFields, crmRecordId } from "../../shared/src/crm-workspace.js";
import { sha256Hex } from "../../shared/src/crypto.js";
import { companies, companyContacts, companyContactKey } from "./company-contacts.js";
import { contactByEmail, contacts } from "./contacts.js";

export const wordpressId = crmRegex(/^[1-9]\d{0,19}$/);

export class WordPressImportProblem extends Error {
  override name = "WordPressImportProblem";
}

export async function wordpressRecordId(source: string, kind: string, sourceId: string) {
  return (await sha256Hex(JSON.stringify(["wordpress", source, kind, sourceId]))).slice(0, 32);
}

const companyRecord = valObject({
  ...crmCompanyFields.entries,
  kind: crmLiteral("company"),
  id: wordpressId,
  address: valOptional(crmText(1200), ""),
  secondaryAddress: valOptional(crmText(1200), ""),
  status: valOptional(crmText(50), ""),
});
const linkRecord = valObject({
  kind: crmLiteral("company-contact"),
  id: wordpressId,
  company: wordpressId,
  contactEmail: crmNormalizedEmail,
});

const bindingSchema = withContactParse(valObject({ companyId: crmString }));

function bindings(ctx: PluginContext) {
  return validatedStorage(ctx.storage.wordpress_company_links, bindingSchema);
}

function suppliedCompany(mapping: CrmInputMap, sourceId: string) {
  if (!Object.hasOwn(mapping, sourceId)) {
    return;
  }
  const selected = safeParseCrm(crmRecordId, mapping[sourceId]);
  if (!selected.success) {
    throw new WordPressImportProblem(`Check the mapping for company ${sourceId}.`);
  }
  return selected.data;
}

function checkMapping(sourceId: string, supplied?: string, saved?: string) {
  if (supplied && saved && supplied !== saved) {
    throw new WordPressImportProblem(
      `WordPress company ${sourceId} already maps to another CRM company.`,
    );
  }
}

export async function resolveWordPressCompany(
  ctx: PluginContext,
  source: string,
  sourceId: string,
  mapping: CrmInputMap,
) {
  const key = await wordpressRecordId(source, "company", sourceId);
  const saved = await bindings(ctx).get(key);
  const supplied = suppliedCompany(mapping, sourceId);
  checkMapping(sourceId, supplied, saved?.companyId);
  const id = saved?.companyId ?? supplied;
  if (!id || !(await companies(ctx).exists(id))) {
    throw new WordPressImportProblem(
      `Import WordPress company ${sourceId} or provide its CRM company ID.`,
    );
  }
  return id;
}

export async function importCompanyRecord(
  ctx: PluginContext,
  source: string,
  input: unknown,
  mapping: CrmInputMap,
): Promise<boolean | undefined> {
  if (!input || typeof input !== "object" || !("kind" in input)) {
    return;
  }
  if (input.kind === "company-contact") {
    const parsed = safeParseCrm(linkRecord, input);
    if (!parsed.success) {
      throw new WordPressImportProblem("Invalid WordPress company relationship.");
    }
    const { company, contactEmail } = parsed.data;
    const companyId = await resolveWordPressCompany(ctx, source, company, mapping);
    const collection = contacts(ctx);
    const found = await contactByEmail(collection, contactEmail);
    const contact = CrmContactRecordSchema.safeParse(found?.data);
    if (!found || !contact.success || contact.data.email !== contactEmail) {
      throw new WordPressImportProblem(
        `Import the contact for WordPress relationship ${parsed.data.id} first.`,
      );
    }
    const association = { companyId, contactId: found.id };
    return (
      await companyContacts(ctx).compareAndSet(
        companyContactKey(found.id, companyId),
        null,
        association,
      )
    ).applied;
  }
  if (input.kind !== "company") {
    return;
  }

  const parsed = safeParseCrm(companyRecord, input);
  if (!parsed.success) {
    throw new WordPressImportProblem("Check the WordPress company name, email and field lengths.");
  }
  const { id: sourceId, kind, address, secondaryAddress, status, ...fields } = parsed.data;
  const key = await wordpressRecordId(source, kind, sourceId);
  const links = bindings(ctx);
  const supplied = suppliedCompany(mapping, sourceId);
  const store = companies(ctx);
  if (supplied && !(await store.exists(supplied))) {
    throw new WordPressImportProblem(
      `The mapped CRM company for WordPress company ${sourceId} is unavailable.`,
    );
  }
  const linked = await links.compareAndSet(key, null, { companyId: supplied ?? key });
  const target = linked.applied ? (supplied ?? key) : (await links.get(key))?.companyId;
  if (!target) {
    throw new WordPressImportProblem("The company mapping changed. Retry the import.");
  }
  checkMapping(sourceId, supplied, target);
  if (target !== key) {
    if (!(await store.exists(target))) {
      throw new WordPressImportProblem(
        `The CRM company mapped to WordPress company ${sourceId} is unavailable.`,
      );
    }
    return linked.applied;
  }
  return (
    await store.compareAndSet(key, null, {
      ...fields,
      sortName: fields.name.toLowerCase(),
      wordpress: { source, id: sourceId, status, address, secondaryAddress },
    })
  ).applied;
}
