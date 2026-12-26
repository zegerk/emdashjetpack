export function hostnameMatchesPattern(hostname: string, pattern: string): boolean {
  const host = hostname.replace(/\.$/, "").toLowerCase();
  const normalizedPattern = pattern.replace(/\.$/, "").toLowerCase();
  if (normalizedPattern === "*") {
    return true;
  }
  if (normalizedPattern.startsWith("*.")) {
    const bare = normalizedPattern.slice(2);
    return host === bare || host.endsWith(`.${bare}`);
  }
  return host === normalizedPattern;
}

export function hostnameAllowed(hostname: string, allowedHosts: ReadonlyArray<string>): boolean {
  if (allowedHosts.length === 0) {
    return true;
  }
  return allowedHosts.some((pattern) => hostnameMatchesPattern(hostname, pattern));
}

export function urlHostAllowed(url: string, allowedHosts: ReadonlyArray<string>): boolean {
  try {
    return hostnameAllowed(new URL(url).hostname, allowedHosts);
  } catch {
    return false;
  }
}
