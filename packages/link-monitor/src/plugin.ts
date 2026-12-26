import { createLinkMonitorPlugin } from "./create-plugin.js";
import { SCOPED_ALLOWED_HOSTS } from "./allowed-hosts.js";

export function createAllowlistedLinkMonitor(allowedHosts: ReadonlyArray<string>) {
  if (allowedHosts.length === 0) {
    throw new Error("Link Monitor requires at least one allowed hostname");
  }
  return createLinkMonitorPlugin({ mode: "allowlist", allowedHosts: [...allowedHosts] });
}

const plugin = createAllowlistedLinkMonitor(SCOPED_ALLOWED_HOSTS);

export default plugin;
