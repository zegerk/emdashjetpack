const ABSOLUTE_URL = /https?:\/\/[^\s"'<>]+/gi;

/** Collect HTTP links from text fields and explicit destinations from rich content. */
export function extractContentLinks(
  value: unknown,
  publicUrl?: string | null,
  allowPageRelative = true,
) {
  const urls = new Set<string>();
  const links = new Set<string>();
  let hasUnresolvedPageLinks = false;

  function visit(node: unknown): void {
    if (typeof node === "string") {
      for (const [url] of node.matchAll(ABSOLUTE_URL)) {
        const candidate = url.replace(/[),.;]+$/, "");
        if (!URL.canParse(candidate)) {
          continue;
        }
        const parsed = new URL(candidate);
        if (!parsed.username && !parsed.password) {
          urls.add(candidate);
        }
      }
    } else if (Array.isArray(node)) {
      node.forEach(visit);
    } else if (node && typeof node === "object") {
      for (const [name, field] of Object.entries(node)) {
        if (name !== "href" || typeof field !== "string") {
          visit(field);
          continue;
        }

        const href = field.trim();
        if (!href || href.startsWith("#")) {
          continue;
        }
        if (!allowPageRelative && !href.startsWith("/") && !URL.canParse(href)) {
          hasUnresolvedPageLinks = true;
          continue;
        }
        if (!URL.canParse(href, publicUrl ?? undefined)) {
          continue;
        }
        const url = new URL(href, publicUrl ?? undefined);
        if (
          (url.protocol !== "http:" && url.protocol !== "https:") ||
          url.username ||
          url.password
        ) {
          continue;
        }
        if (url.hash && publicUrl && linkDestination(url.href) === linkDestination(publicUrl)) {
          continue;
        }
        url.hash = "";
        const absolute = /^(https?):\/\//i.test(href) && !href.includes("#");
        const destination = absolute ? href : url.href;
        urls.add(destination);
        links.add(destination);
      }
    }
  }

  visit(value);
  return { urls: [...urls], links: [...links], hasUnresolvedPageLinks };
}

/** Match links to public entries independently of tracking queries, fragments and trailing slashes. */
export function linkDestination(href: string): string | undefined {
  if (!URL.canParse(href)) {
    return;
  }
  const url = new URL(href);
  return url.origin + (url.pathname.replace(/\/+$/, "") || "/");
}
