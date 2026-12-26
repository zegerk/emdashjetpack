import {
  array as valArray,
  object as valObject,
  optional as valOptional,
  pipe as valPipe,
  transform as valTransform,
  union as valUnion,
  crmLiteral,
  crmPicklist,
  crmPattern,
  crmNullable,
  crmRequiredText,
  crmOptionalString,
  crmRegex,
  crmString,
  crmBoolean,
  crmOptionalBoolean,
  crmInteger,
  crmOptionalEmail,
  crmOptionalRecordId,
  crmText as field,
  crmUnknown,
} from "./crm-validation.js";
import type { InferOutput } from "./crm-validation.js";
import {
  crmCursor,
  crmDate,
  crmOptionalDate,
  crmRecordId,
  crmRevision,
  crmTaskScope,
} from "./crm-workspace.js";
export const billingKinds = crmPicklist(["quote", "invoice"]);
export const billingListFilter = valObject({
  ...crmTaskScope.entries,
  kind: valOptional(billingKinds, "quote"),
  cursor: crmCursor,
});
export const billingHeaderFields = valObject({
  title: crmRequiredText(120),
  issuer: crmRequiredText(120),
  issuerDetails: valOptional(field(600), ""),
  recipientAddress: valOptional(field(600), ""),
  dueOn: crmOptionalDate,
  terms: valOptional(field(1800), ""),
});
export { crmNormalizedEmail as billingRecipientEmail } from "./crm-validation.js";
export const billingCurrencyCode = valPipe(
  field(3),
  valTransform((value) => value.toUpperCase()),
  crmPattern(/^[A-Z]{3}$/),
);
export const billingDraftFields = valObject({
  ...billingHeaderFields.entries,
  currency: billingCurrencyCode,
  contactEmail: crmOptionalEmail,
});
export const billingLineFields = valObject({
  description: crmRequiredText(200),
  quantity: crmRequiredText(18),
  price: crmRequiredText(24),
  tax: valOptional(field(8), ""),
});
export const billingEntryFields = valObject({
  kind: crmPicklist(["payment", "refund", "credit"]),
  amount: crmRequiredText(24),
  reference: crmRequiredText(100),
  occurredOn: crmDate,
});
export const standaloneTransactionFields = valObject({
  ...billingEntryFields.entries,
  currency: billingCurrencyCode,
  description: valOptional(field(600), ""),
});
export const standaloneTransactionFilter = valObject({
  ...crmTaskScope.entries,
  cursor: crmCursor,
});
export const billingEditSelection = valObject({ id: crmRecordId, revision: crmRevision });
export const billingDeliverySelection = valObject({
  ...billingEditSelection.entries,
  attempt: crmRecordId,
});
export const billingRemoveSelection = valObject({
  ...billingEditSelection.entries,
  itemId: crmRecordId,
});
const invoicePaymentProvider = crmPicklist(["paystack", "flutterwave", "stripe"]);
export type InvoicePaymentProvider = InferOutput<typeof invoicePaymentProvider>;
export const clientPortalRequest = valUnion([
  valObject({
    operation: crmLiteral("list"),
    cursor: crmCursor,
    companyId: crmOptionalRecordId,
  }),
  valObject({
    operation: crmLiteral("companies"),
    offset: valOptional(crmInteger()),
  }),
  valObject({ operation: crmLiteral("detail"), id: crmRecordId }),
  valObject({
    ...billingEditSelection.entries,
    operation: crmLiteral("pay"),
    provider: valOptional(invoicePaymentProvider),
    checkOnly: crmOptionalBoolean,
  }),
  valObject({
    ...billingEditSelection.entries,
    operation: crmLiteral("decide"),
    decision: crmPicklist(["accepted", "declined"]),
  }),
]);
export type BillingKind = InferOutput<typeof billingKinds>;
export type BillingListFilter = InferOutput<typeof billingListFilter>;
export type BillingHeaderFields = InferOutput<typeof billingHeaderFields>;
export type BillingLine = {
  id: string;
  description: string;
  quantityMillis: number;
  unitPrice: number;
  taxBps: number;
  recordedAmounts?: {
    subtotal: number;
    tax: number;
    total: number;
  };
};
export type BillingEntry = Omit<InferOutput<typeof billingEntryFields>, "amount"> & {
  id: string;
  amount: number;
  recordedAt: string;
  staffId?: string;
  description?: string;
  sourceStatus?: string;
  provider?: InvoicePaymentProvider;
  paymentId?: string;
};
export type StandaloneTransaction = Omit<BillingEntry, "provider" | "paymentId"> &
  InferOutput<typeof crmTaskScope> & {
    staffId: string;
    wordpress?: {
      source: string;
      id: string;
    };
    currency: string;
    precision: number;
    description: string;
    recipient: string;
  };
type WordPressDocument = {
  source: string;
  id: string;
  reference: string;
  status: string;
  totals: {
    subtotal: number;
    tax: number;
    total: number;
    discount: number;
    shipping: number;
  };
};
type DocumentBase = BillingHeaderFields &
  InferOutput<typeof crmTaskScope> & {
    recipient: {
      name: string;
      email: string;
    };
    currency: string;
    precision: number;
    lines: Array<BillingLine>;
    updatedAt: string;
    issuedAt?: string;
    issuedBy?: string;
    wordpress?: WordPressDocument;
  };
export type BillingQuote = DocumentBase & {
  kind: "quote";
  status: "draft" | "issued" | "accepted" | "declined";
  decidedAt?: string;
  decidedBy?: string;
};
export type BillingInvoice = DocumentBase & {
  kind: "invoice";
  status: "draft" | "issued" | "void";
  entries: Array<BillingEntry>;
  hostedCheckout?: {
    provider: Exclude<InvoicePaymentProvider, "stripe">;
    id: string;
    invoiceRevision: string;
    amount: number;
    keyHash: string;
    startedAt: number;
    url?: string;
    expiresAt?: number;
    timeout?: number;
  };
  stripeCheckout?: {
    id: string;
    invoiceRevision: string;
    amount: number;
    payerEmail?: string;
    portalUrl: string;
    expiresAt: number;
    keyHash: string;
    live: boolean;
    sessionId?: string;
  };
  quoteId?: string;
  commerce?: {
    source: string;
    orderId: string;
    orderNumber: string;
    customerId: string;
    sourceUpdatedAt: string;
    totals: {
      subtotal: number;
      discount: number;
      shipping: number;
      tax: number;
      total: number;
    };
  };
};
export type BillingDocument = BillingQuote | BillingInvoice;
export const stripeSessionId = crmRegex(/^cs_[a-zA-Z0-9_]{1,120}$/);
const paymentIntent = crmRegex(/^pi_[a-zA-Z0-9_]{1,90}$/);
export const stripeSession = valObject({
  id: stripeSessionId,
  mode: crmLiteral("payment"),
  status: crmPicklist(["open", "complete", "expired"]),
  payment_status: crmPicklist(["paid", "unpaid", "no_payment_required"]),
  amount_total: crmInteger(1),
  currency: crmString,
  expires_at: crmInteger(1),
  livemode: crmBoolean,
  client_reference_id: crmString,
  metadata: valObject({ jetpack_crm_invoice: crmString, jetpack_crm_attempt: crmString }),
  payment_intent: crmNullable(paymentIntent),
  url: valOptional(crmNullable(crmString)),
});
export type StripeSession = InferOutput<typeof stripeSession>;
export const stripePage = valObject({
  has_more: crmBoolean,
  data: valArray(
    valObject({
      id: stripeSessionId,
      metadata: crmNullable(valObject({ jetpack_crm_attempt: crmOptionalString })),
    }),
  ),
});
export const stripeEvent = valObject({
  type: crmString,
  created: crmInteger(0, 4_102_444_800),
  data: valObject({ object: crmUnknown }),
});
