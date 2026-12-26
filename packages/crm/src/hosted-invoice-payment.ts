import { crmInputMap, safeParseCrm } from "../../shared/src/crm-validation.js";
import { pluginResponse, pluginRoute } from "emdash/plugin";
import type { PluginContext } from "emdash/plugin";

import { sha256Hex } from "../../shared/src/crypto.js";
import { documents } from "./billing.js";
import {
  closeExpiredCheckout,
  createHostedCheckout,
  hostedKey,
  hostedReference,
  hostedWebhookConfigured,
  invoiceFromHostedReference,
  numericTransactionId,
  providerAcceptsAmount,
  verifyHostedCheckout,
} from "./hosted-checkout.js";
import type { HostedAttempt, HostedProvider } from "./hosted-checkout.js";
import { payableAmount, billingPortalUrl } from "./invoice-checkout-state.js";
import type { CheckoutResult, StoredInvoiceDocument } from "./invoice-checkout-state.js";

const unpublishedCheckoutLease = 2 * 60_000;

async function applyHostedResult(
  ctx: PluginContext,
  id: string,
  attempt: HostedAttempt,
  occurredAt?: string,
) {
  const collection = documents(ctx);
  for (let count = 0; count < 6; count++) {
    const stored = await collection.getVersioned(id);
    const doc = stored?.value;
    if (!stored || doc?.kind !== "invoice" || doc.hostedCheckout?.id !== attempt.id) {
      return;
    }
    if (
      doc.hostedCheckout.provider !== attempt.provider ||
      doc.stripeCheckout ||
      payableAmount(doc) !== attempt.amount
    ) {
      throw new Error("Invoice balance changed during hosted checkout.");
    }
    // An initializer must publish the URL by CAS before returning it. If the lease expired
    // first, clearing the unpublished attempt prevents that initializer from exposing its link.
    if (!occurredAt && !attempt.url && doc.hostedCheckout.url) {
      return;
    }
    const { hostedCheckout: _attempt, ...invoice } = doc;
    if (occurredAt) {
      const reference = hostedReference(id, attempt);
      if (invoice.entries.some((entry) => entry.reference === reference)) {
        throw new Error("Hosted payment reference already exists on this invoice.");
      }
      const now = new Date().toISOString();
      invoice.updatedAt = now;
      invoice.entries = [
        ...invoice.entries,
        {
          id: attempt.id,
          kind: "payment",
          provider: attempt.provider,
          amount: attempt.amount,
          reference,
          occurredOn: occurredAt.slice(0, 10),
          recordedAt: now,
        },
      ];
    }
    if ((await collection.compareAndSet(id, stored.revision, invoice)).applied) {
      return;
    }
  }
  throw new Error("Invoice changed during payment reconciliation.");
}

export async function hostedInvoiceCheckout(
  ctx: PluginContext,
  provider: HostedProvider,
  id: string,
  stored: StoredInvoiceDocument,
  revision: string,
  checkOnly: boolean,
  payerEmail?: string,
): Promise<CheckoutResult> {
  const doc = stored.value;
  const amount = payableAmount(doc);
  if (doc.kind !== "invoice" || !amount || !providerAcceptsAmount(provider, doc, amount)) {
    return { view: "not-payable" };
  }
  const key = await hostedKey(ctx, provider);
  if (!key) {
    return { view: doc.hostedCheckout ? "payment-pending" : "not-payable" };
  }

  const attempt = doc.hostedCheckout;
  const collection = documents(ctx);
  try {
    const keyHash = await sha256Hex(key);
    if (!attempt) {
      if (checkOnly || revision !== stored.revision) {
        return { view: "conflict" };
      }
      const portalUrl = await billingPortalUrl(ctx);
      const email = payerEmail ?? doc.recipient.email;
      if (!email || !portalUrl || !(await hostedWebhookConfigured(ctx, provider, key))) {
        return { view: "not-payable" };
      }
      const attemptId = (
        await sha256Hex(`invoice-checkout:${provider}:${id}:${revision}:${keyHash}`)
      ).slice(0, 32);
      const started: HostedAttempt = {
        provider,
        id: attemptId,
        amount,
        invoiceRevision: revision,
        keyHash,
        startedAt: Date.now(),
      };
      const reserved = await collection.compareAndSet(id, revision, {
        ...doc,
        hostedCheckout: started,
      });
      if (!reserved.applied) {
        return { view: "conflict" };
      }
      const checkout = await createHostedCheckout(ctx, key, id, doc, started, portalUrl, email);
      if (!checkout) {
        return { view: "payment-pending" };
      }
      const published = await collection.compareAndSet(id, reserved.revision, {
        ...doc,
        hostedCheckout: { ...started, ...checkout },
      });
      return published.applied ? { view: "checkout", url: checkout.url } : { view: "conflict" };
    }

    if (
      provider !== attempt.provider ||
      (!checkOnly && revision !== stored.revision && revision !== attempt.invoiceRevision)
    ) {
      return { view: "conflict" };
    }
    if (
      attempt.keyHash !== keyHash ||
      (!attempt.url && Date.now() - attempt.startedAt < unpublishedCheckoutLease)
    ) {
      return { view: "payment-pending" };
    }

    const state = await verifyHostedCheckout(ctx, key, id, doc, attempt);
    if (state.status === "paid") {
      await applyHostedResult(ctx, id, attempt, state.occurredAt);
      return { view: "updated" };
    }
    const unpaid = state.status === "open" || state.status === "missing";
    // Exposed links must be closed by the provider before the invoice can accept another attempt.
    if (unpaid && (!attempt.url || (await closeExpiredCheckout(ctx, key, attempt, state)))) {
      const verified = attempt.url ? await verifyHostedCheckout(ctx, key, id, doc, attempt) : state;
      const verifiedUnpaid =
        verified.status === "open" ||
        (verified.status === "missing" && (!attempt.url || provider === "flutterwave"));
      if (verified.status === "paid" || verifiedUnpaid) {
        await applyHostedResult(
          ctx,
          id,
          attempt,
          verified.status === "paid" ? verified.occurredAt : undefined,
        );
        return { view: "updated" };
      }
    }
    if (
      !checkOnly &&
      unpaid &&
      attempt.url &&
      (!attempt.expiresAt || Date.now() < attempt.expiresAt)
    ) {
      return { view: "checkout", url: attempt.url };
    }
  } catch {
    // Preserve the attempt when the provider has not established a final outcome.
  }
  return { view: "payment-pending" };
}

const encoder = new TextEncoder();

async function verifyHmac(secret: string, signature: string, payload: Uint8Array<ArrayBuffer>) {
  if (!/^[0-9a-f]{128}$/.test(signature)) {
    return false;
  }
  const bytes = Uint8Array.from(signature.match(/../g) ?? [], (hex) => Number.parseInt(hex, 16));
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-512" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify("HMAC", key, bytes, payload);
}

async function authorizedWebhook(
  ctx: PluginContext,
  provider: HostedProvider,
  headers: Record<string, string>,
  payload: Uint8Array<ArrayBuffer>,
) {
  if (provider === "flutterwave") {
    const secret = await ctx.settings.get<string>("flutterwaveWebhookSecret");
    const received = headers["verif-hash"];
    if (!secret || !received || received.length > 1024) {
      return false;
    }
    const [expectedHash, receivedHash] = await Promise.all([
      sha256Hex(secret),
      sha256Hex(received),
    ]);
    let difference = 0;
    for (let i = 0; i < expectedHash.length; i++) {
      difference |= expectedHash.charCodeAt(i) ^ receivedHash.charCodeAt(i);
    }
    return difference === 0;
  }

  const signed = headers["paystack-signature"];
  if (signed) {
    const secret = await ctx.settings.get<string>("paystackWebhookSecret");
    if (!secret?.startsWith("whsec_") || signed.length > 1024) {
      return false;
    }
    const fields = signed.split(",").map((field) => field.trim());
    const timestamps = fields.filter((field) => field.startsWith("t="));
    const t = timestamps[0]?.slice(2);
    if (
      timestamps.length !== 1 ||
      !t ||
      !/^\d{1,10}$/.test(t) ||
      Math.abs(Math.floor(Date.now() / 1000) - Number(t)) > 300
    ) {
      return false;
    }
    const prefix = encoder.encode(t + ".");
    const signedPayload = new Uint8Array(prefix.length + payload.length);
    signedPayload.set(prefix);
    signedPayload.set(payload, prefix.length);
    for (const field of fields) {
      const signature = /^v1=whk_[\w-]+:([0-9a-f]{128})$/.exec(field)?.[1];
      if (signature && (await verifyHmac(secret, signature, signedPayload))) {
        return true;
      }
    }
    return false;
  }

  const key = await hostedKey(ctx, "paystack");
  const legacy = headers["x-paystack-signature"];
  return Boolean(key?.startsWith("sk_") && legacy && (await verifyHmac(key, legacy, payload)));
}

export function hostedInvoiceWebhook(provider: HostedProvider) {
  return pluginRoute({
    public: true,
    methods: ["POST"],
    request: {
      body: "bytes",
      maxBytes: 65_536,
      headers:
        provider === "paystack" ? ["paystack-signature", "x-paystack-signature"] : ["verif-hash"],
    },
    response: "raw",
    handler: async ({ input, request }, ctx) => {
      const payload = new Uint8Array(input);
      if (!(await authorizedWebhook(ctx, provider, request.headers, payload))) {
        return pluginResponse({ status: 401 });
      }
      let rawEvent: unknown;
      try {
        rawEvent = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload));
      } catch {
        return pluginResponse({ status: 400 });
      }
      const event = safeParseCrm(crmInputMap, rawEvent).data;
      const data = safeParseCrm(crmInputMap, event?.data).data;
      const paystack = provider === "paystack";
      const reference = paystack ? data?.reference : data?.tx_ref;
      const id = invoiceFromHostedReference(reference);
      const paidEvent = paystack
        ? event?.event === "charge.success"
        : event?.event === "charge.completed" && data?.status === "successful";
      if (!id || !paidEvent) {
        return pluginResponse({ status: 200 });
      }
      const doc = await documents(ctx).get(id);
      const attempt = doc?.kind === "invoice" ? doc.hostedCheckout : undefined;
      if (
        !attempt ||
        doc?.kind !== "invoice" ||
        attempt.provider !== provider ||
        hostedReference(id, attempt) !== reference
      ) {
        return pluginResponse({ status: 200 });
      }
      const key = await hostedKey(ctx, provider);
      if (!key || (await sha256Hex(key)) !== attempt.keyHash) {
        return pluginResponse({ status: 503 });
      }
      try {
        const result = await verifyHostedCheckout(
          ctx,
          key,
          id,
          doc,
          attempt,
          paystack ? undefined : numericTransactionId(data?.id),
        );
        if (result.status !== "paid") {
          return pluginResponse({ status: 503 });
        }
        await applyHostedResult(ctx, id, attempt, result.occurredAt);
        return pluginResponse({ status: 200 });
      } catch {
        return pluginResponse({ status: 503 });
      }
    },
  });
}
