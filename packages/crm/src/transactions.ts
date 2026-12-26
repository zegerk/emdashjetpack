import {
  crmNumber,
  exactOptional as valExactOptional,
  object as valObject,
  crmPicklist,
  crmString,
  withContactParse,
} from "../../shared/src/crm-validation.js";
import type { PluginContext } from "emdash/plugin";
import { validatedStorage } from "../../shared/src/validated-storage.js";

const transactionSchema = withContactParse(
  valObject({
    reference: crmString,
    kind: crmPicklist(["payment", "refund", "credit"]),
    amount: crmNumber,
    occurredOn: crmString,
    id: crmString,
    recordedAt: crmString,
    staffId: crmString,
    description: crmString,
    sourceStatus: valExactOptional(crmString),
    contactId: crmString,
    companyId: crmString,
    wordpress: valExactOptional(
      valObject({
        source: crmString,
        id: crmString,
      }),
    ),
    currency: crmString,
    precision: crmNumber,
    recipient: crmString,
  }),
);

export function transactions(ctx: PluginContext) {
  return validatedStorage(ctx.storage.transactions, transactionSchema);
}
