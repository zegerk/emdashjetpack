import { JETPACK_PLUGIN_ID, jetpackPluginBasePath } from "./plugin-paths.js";

export interface JetpackRelatedItem {
  id: string;
  slug: string;
  title: string;
  score: number;
  url: string;
}

/** Server-side fetch of Core related-posts route (taxonomy-ranked). */
export async function fetchJetpackRelatedPosts(
  siteOrigin: string,
  contentId: string,
  collection = "posts",
): Promise<Array<JetpackRelatedItem>> {
  try {
    const endpoint = new URL(`${jetpackPluginBasePath(JETPACK_PLUGIN_ID)}/related`, siteOrigin);
    endpoint.searchParams.set("collection", collection);
    endpoint.searchParams.set("id", contentId);
    const response = await fetch(endpoint, {
      headers: { Accept: "application/json" },
    });
    if (!response.ok) {
      return [];
    }
    const payload: unknown = await response.json();
    if (
      !payload ||
      typeof payload !== "object" ||
      !("success" in payload) ||
      payload.success !== true ||
      !("data" in payload)
    ) {
      return [];
    }
    const data = payload.data;
    if (!data || typeof data !== "object" || !("items" in data) || !Array.isArray(data.items)) {
      return [];
    }
    const items: Array<unknown> = data.items;
    return items.filter(
      (item): item is JetpackRelatedItem =>
        typeof item === "object" &&
        item !== null &&
        "url" in item &&
        typeof item.url === "string" &&
        "title" in item &&
        typeof item.title === "string" &&
        "id" in item &&
        typeof item.id === "string" &&
        "slug" in item &&
        typeof item.slug === "string" &&
        "score" in item &&
        typeof item.score === "number",
    );
  } catch {
    return [];
  }
}
