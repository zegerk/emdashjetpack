/** The WordPress exporter imports Rank Math SEO values as collection fields. */
export function importedSeoDefaults(data: object) {
  const title: unknown = "seo_title" in data ? data.seo_title : undefined;
  const description: unknown = "seo_description" in data ? data.seo_description : undefined;
  return {
    defaultTitle: typeof title === "string" ? title.trim() || undefined : undefined,
    defaultDescription:
      typeof description === "string" ? description.trim() || undefined : undefined,
  };
}
