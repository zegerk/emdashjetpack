/// <reference types="astro/client" />

declare namespace Cloudflare {
  interface Env {
    JETPACK_PROJECT_SITE?: boolean;
    JETPACK_CMS_ENABLED?: boolean;
    JETPACK_DASHCOMMERCE_PLUGIN_ID?: string;
  }
}
