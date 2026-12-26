import { validatedStorage, z } from "../../../shared/src/validated-storage.ts";
import type { PluginContext } from "emdash/plugin";
import { sha256Hex } from "../../../shared/src/index.ts";
import type { SocialConfig } from "../../../shared/src/index.ts";

const deliveriesSchema = z.looseObject({
  collection: z.string(),
  entryId: z.string(),
  title: z.string(),
  destination: z.string(),
  endpointHash: z.string(),
  createdAt: z.string(),
  dueAt: z.number(),
  attempts: z.number(),
  status: z.enum(["pending", "sending", "delivered", "failed", "uncertain"]),
  unavailableReason: z.enum(["entry_unpublished", "public_url_unavailable"]).optional(),
  lastHttpStatus: z.number().optional(),
});

export type SocialDelivery = z.infer<typeof deliveriesSchema>;

export function deliveries(ctx: PluginContext) {
  return validatedStorage(ctx.storage.deliveries, deliveriesSchema);
}

export async function enqueuePublishSyndication(
  ctx: PluginContext,
  config: SocialConfig,
  event: { collection: string; id: string; publication: unknown; title: string },
): Promise<void> {
  if (!config.enabled || config.destinations.length === 0) {
    return;
  }
  const createdAt = new Date().toISOString();
  for (const destination of config.destinations) {
    const id = await sha256Hex(
      JSON.stringify([event.collection, event.id, event.publication, destination.name]),
    );
    await deliveries(ctx).compareAndSet(id, null, {
      collection: event.collection,
      entryId: event.id,
      title: event.title,
      destination: destination.name,
      endpointHash: await sha256Hex(destination.url),
      createdAt,
      dueAt: 0,
      attempts: 0,
      status: "pending",
    });
  }
}
