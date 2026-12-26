import {
  check as valCheck,
  object as valObject,
  optional as valOptional,
  pipe as valPipe,
  union as valUnion,
  crmArrayLimit,
  crmMaxLength,
  crmLiteral,
  crmPicklist,
  crmNullable,
  crmNonempty,
  crmLimitedString,
  crmRegex,
  crmString,
  crmNormalizedEmail as email,
  crmInteger,
  crmText,
  safeParseCrm,
} from "./crm-validation.js";
import type { InferOutput } from "./crm-validation.js";
import { crmDate } from "./crm-workspace.js";
const identifier = valPipe(crmString, crmNonempty, crmMaxLength(128));
// Match ISO date/time with either colon-separated or compact offset.
const timestamp = valPipe(
  crmString,
  valCheck(
    (value) =>
      /^T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/.test(
        value.slice(10),
      ) && safeParseCrm(crmDate, value.slice(0, 10)).success,
  ),
);
const name = valOptional(crmNullable(crmText(240)));
const money = valObject({
  amount: crmInteger(),
  currency: crmRegex(/^[A-Z]{3}$/),
});
const billingAddress = valObject({
  firstName: name,
  lastName: name,
  company: name,
  line1: name,
  line2: name,
  city: name,
  region: name,
  postalCode: name,
  country: name,
});
export const commerceSourceSchema = crmRegex(/^[a-z0-9][a-z0-9-]{0,63}$/);
export const commerceCustomerSchema = valObject({
  id: identifier,
  email,
  firstName: name,
  lastName: name,
  updatedAt: timestamp,
});
export const commerceOrderSchema = valPipe(
  valObject({
    order: valObject({
      id: identifier,
      customerId: identifier,
      customerEmail: email,
      orderNumber: identifier,
      status: crmPicklist([
        "pending",
        "processing",
        "on-hold",
        "completed",
        "cancelled",
        "refunded",
        "partially-refunded",
        "failed",
      ]),
      paymentStatus: crmPicklist(["pending", "paid", "failed", "refunded", "partially-refunded"]),
      createdAt: timestamp,
      updatedAt: timestamp,
      paidAt: valOptional(crmNullable(timestamp)),
      billingAddress: valOptional(crmNullable(billingAddress)),
      subtotal: valOptional(money),
      discountTotal: valOptional(money),
      shippingTotal: valOptional(money),
      taxTotal: valOptional(money),
      total: money,
      paidTotal: money,
      refundedTotal: money,
    }),
    items: crmArrayLimit(
      valObject({
        id: identifier,
        name: crmLimitedString(300),
        quantity: crmInteger(1),
        unitPrice: valOptional(money),
        lineSubtotal: valOptional(money),
        taxAmount: valOptional(money),
        total: money,
      }),
      200,
    ),
    refunds: crmArrayLimit(
      valObject({
        id: identifier,
        amount: money,
        status: crmPicklist(["pending", "succeeded", "failed"]),
        createdAt: timestamp,
      }),
      100,
    ),
  }),
  valCheck(({ order, items, refunds }) => {
    const currency = order.total.currency;
    return ![
      order.paidTotal,
      order.refundedTotal,
      order.subtotal,
      order.discountTotal,
      order.shippingTotal,
      order.taxTotal,
      ...items.flatMap((item) => [item.total, item.unitPrice, item.lineSubtotal, item.taxAmount]),
      ...refunds.map((refund) => refund.amount),
    ].some((amount) => amount && amount.currency !== currency);
  }, "Mismatched commerce currencies"),
);
const cursors = valObject({
  customers: crmNullable(crmLimitedString(4096)),
  orders: crmNullable(crmLimitedString(4096)),
});
const source = valObject({ source: commerceSourceSchema });
export const commerceSyncSchema = valUnion([
  valObject({
    ...source.entries,
    operation: crmLiteral("read"),
  }),
  valObject({
    ...source.entries,
    operation: crmLiteral("apply"),
    revision: crmNullable(crmLimitedString(128)),
    next: cursors,
    customers: crmArrayLimit(commerceCustomerSchema, 10),
    orders: crmArrayLimit(commerceOrderSchema, 5),
  }),
]);
export type CommerceCustomer = InferOutput<typeof commerceCustomerSchema>;
export type CommerceOrder = InferOutput<typeof commerceOrderSchema>;
