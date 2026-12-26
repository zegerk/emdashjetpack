import type { InferOutput } from "valibot";
import {
  array,
  boolean,
  literal,
  number,
  object,
  optional,
  picklist,
  safeParse,
  string,
  union,
} from "valibot";
import type {} from "emdash/locals";

import {
  JETPACK_CRM_PLUGIN_ID,
  jetpackPluginBasePath,
  jetpackRuntimePluginId,
  pluginPublicBasePath,
} from "./index.js";

export const JETPACK_CRM_ADMIN_API = `${jetpackPluginBasePath(JETPACK_CRM_PLUGIN_ID)}/admin`;
export const CLIENT_PORTAL_RETURN = "jetpack-crm-return";
export const CLIENT_PORTAL_BASE = import.meta.env.BASE_URL.replace(/\/$/, "");
export const CLIENT_PORTAL_PATH = `${CLIENT_PORTAL_BASE}/jetpack/client`;
export const COMPANY_PORTAL_PATH = `${CLIENT_PORTAL_PATH}?scope=company`;
export const invoicePaymentNames = {
  paystack: "Paystack",
  flutterwave: "Flutterwave",
  stripe: "Stripe",
};

export const isPortalDocumentId = (id: string | null | undefined): id is string =>
  typeof id === "string" && /^[a-f0-9]{32}$/.test(id);

export function portalDocumentPath(id: string) {
  return `${CLIENT_PORTAL_PATH}?document=${id}`;
}

export function companyPortalPath(id: string) {
  return `${CLIENT_PORTAL_PATH}?company=${id}`;
}

const portalResult = union([
  object({
    view: literal("list"),
    items: array(
      object({
        id: string(),
        kind: picklist(["quote", "invoice"]),
        title: string(),
        reference: string(),
        status: string(),
        total: string(),
      }),
    ),
    cursor: optional(string()),
    companyName: optional(string()),
    hasCompanies: optional(boolean()),
  }),
  object({
    view: literal("companies"),
    items: array(
      object({
        id: string(),
        name: string(),
      }),
    ),
    next: optional(number()),
  }),
  object({
    view: literal("detail"),
    document: object({
      id: string(),
      kind: picklist(["quote", "invoice"]),
      title: string(),
      reference: string(),
      status: string(),
      total: string(),
      companyId: optional(string()),
      hasAttachments: optional(boolean()),
      issuedOn: optional(string()),
      dueOn: string(),
      issuer: string(),
      issuerDetails: string(),
      recipient: string(),
      recipientAddress: string(),
      terms: string(),
      lines: array(
        object({
          description: string(),
          quantity: string(),
          price: string(),
          total: string(),
        }),
      ),
      subtotal: string(),
      discount: optional(string()),
      shipping: optional(string()),
      tax: string(),
      balance: optional(string()),
      transactions: array(
        object({
          kind: picklist(["payment", "refund", "credit"]),
          date: string(),
          amount: string(),
        }),
      ),
      response: optional(
        object({
          revision: string(),
          canAccept: boolean(),
        }),
      ),
      payment: optional(
        object({
          revision: string(),
          pending: boolean(),
          providers: optional(array(picklist(["paystack", "flutterwave", "stripe"]))),
        }),
      ),
    }),
  }),
  object({
    view: literal("checkout"),
    url: string(),
  }),
  object({
    view: picklist([
      "unlinked",
      "invalid",
      "missing",
      "updated",
      "conflict",
      "unavailable",
      "payment-pending",
      "not-payable",
    ]),
  }),
]);

type PortalResult = InferOutput<typeof portalResult>;
export type ClientDocument = Extract<PortalResult, { view: "detail" }>["document"];

type PortalInput =
  | { operation: "list"; cursor?: string; companyId?: string }
  | { operation: "companies"; offset?: number }
  | { operation: "detail"; id: string }
  | { operation: "pay"; id: string; revision: string; provider?: string; checkOnly?: boolean }
  | { operation: "decide"; id: string; revision: string; decision: string };

export type CrmLocals = Pick<App.Locals, "emdash" | "user">;

export async function callCrm(
  locals: CrmLocals,
  path: string,
  input: unknown,
): Promise<{ success: boolean; data?: unknown } | undefined> {
  const { emdash, user } = locals;
  if (!emdash || !user || user.disabled) {
    return;
  }
  const id = jetpackRuntimePluginId(JETPACK_CRM_PLUGIN_ID);
  const request = new Request(`https://internal.invalid${pluginPublicBasePath(id)}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return emdash.handlePluginApiRoute(id, request.method, path, request, user);
}

async function loadCrmDocumentData(
  locals: CrmLocals,
  path: "/client-portal" | "/billing-export",
  input: PortalInput | { id: string },
): Promise<PortalResult> {
  if (!locals.user || locals.user.disabled) {
    return { view: "unlinked" };
  }
  const result = await callCrm(locals, path, input);
  const parsed = safeParse(portalResult, result?.data);
  return result?.success && parsed.success ? parsed.output : { view: "unavailable" };
}

export function loadPortal(locals: CrmLocals, input: PortalInput): Promise<PortalResult> {
  if (!locals.user?.emailVerified) {
    return Promise.resolve({ view: "unlinked" });
  }
  return loadCrmDocumentData(locals, "/client-portal", input);
}

export function loadStaffBillingDocument(locals: CrmLocals, id: string) {
  return loadCrmDocumentData(locals, "/billing-export", { id });
}

export async function readPortalForm(request: Request, origin: string) {
  if (
    request.headers.get("origin") !== origin ||
    !request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")
  ) {
    return;
  }
  const bytes = await readBoundedBody(request, 2048);
  if (bytes) {
    return new URLSearchParams(new TextDecoder().decode(bytes));
  }
}

export async function readBoundedBody(request: Request, limit: number) {
  const reader = request.body?.getReader();
  if (!reader) {
    return;
  }
  const bytes = new Uint8Array(limit);
  let offset = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      if (offset + chunk.value.byteLength > limit) {
        await reader.cancel();
        return;
      }
      bytes.set(chunk.value, offset);
      offset += chunk.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return bytes.subarray(0, offset);
}
