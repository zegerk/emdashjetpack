export const JETPACK_PLUGIN_ID = "emdashjetpack";
export const JETPACK_CRM_PLUGIN_ID = "emdashjetpack-crm";
export const JETPACK_LINK_MONITOR_PLUGIN_ID = "emdashjetpack-link-monitor";
/** @deprecated Runtime ID for existing Scoped Link Monitor installations. */
export const JETPACK_LINK_MONITOR_SCOPED_PLUGIN_ID = "emdashjetpack-link-monitor-scoped";
export const JETPACK_LINK_MONITOR_UNRESTRICTED_PLUGIN_ID =
  "emdashjetpack-link-monitor-unrestricted";
export const JETPACK_NEWSLETTER_PLUGIN_ID = "emdashjetpack-newsletter";
export const JETPACK_MEMBERSHIPS_PLUGIN_ID = "emdashjetpack-memberships";
export const JETPACK_AI_PLUGIN_ID = "emdashjetpack-ai";
export const JETPACK_SOCIAL_PLUGIN_ID = "emdashjetpack-social";

declare global {
  interface ImportMetaEnv {
    readonly PUBLIC_JETPACK_CORE_PLUGIN_ID?: string;
    readonly PUBLIC_JETPACK_CRM_PLUGIN_ID?: string;
    readonly PUBLIC_JETPACK_NEWSLETTER_PLUGIN_ID?: string;
    readonly PUBLIC_JETPACK_MEMBERSHIPS_PLUGIN_ID?: string;
  }

  interface ImportMeta {
    readonly env: ImportMetaEnv;
  }
}

const runtimeIds: Readonly<Record<string, string | undefined>> = {
  [JETPACK_PLUGIN_ID]: import.meta.env?.PUBLIC_JETPACK_CORE_PLUGIN_ID,
  [JETPACK_CRM_PLUGIN_ID]: import.meta.env?.PUBLIC_JETPACK_CRM_PLUGIN_ID,
  [JETPACK_NEWSLETTER_PLUGIN_ID]: import.meta.env?.PUBLIC_JETPACK_NEWSLETTER_PLUGIN_ID,
  [JETPACK_MEMBERSHIPS_PLUGIN_ID]: import.meta.env?.PUBLIC_JETPACK_MEMBERSHIPS_PLUGIN_ID,
};

/** Public HTTP prefix for an exact EmDash runtime plugin ID. */
export function pluginPublicBasePath(pluginId: string): string {
  return `/_emdash/api/plugins/${pluginId}`;
}

/** Use the configured runtime ID for a registry install, or the slug for a config install. */
export function jetpackRuntimePluginId(slug: string): string {
  const id = runtimeIds[slug] || slug;
  if (!/^[a-z][a-z0-9_-]*$/.test(id)) {
    throw new Error(`Invalid EmDash runtime plugin ID configured for ${slug}`);
  }
  return id;
}

export function jetpackPluginBasePath(slug: string): string {
  return pluginPublicBasePath(jetpackRuntimePluginId(slug));
}
