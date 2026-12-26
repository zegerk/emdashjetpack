import { EmDashWorker } from "@emdash-cms/cloudflare/worker";

export { EmDashRoom, EmDashRoomSite, PluginBridge } from "@emdash-cms/cloudflare/worker";

export default class JetpackWorker extends EmDashWorker {
  override fetch(request: Request) {
    if (this.env.JETPACK_PROJECT_SITE) {
      let path: string;
      try {
        path = decodeURIComponent(new URL(request.url).pathname);
      } catch {
        return new Response("Bad request", { status: 400 });
      }
      const demo = path === "/jetpack" || path.startsWith("/jetpack/");
      const cms = path === "/_emdash" || path.startsWith("/_emdash/");
      if (demo || (cms && !this.env.JETPACK_CMS_ENABLED)) {
        return new Response("Not found", { status: 404 });
      }
    }
    return super.fetch(request);
  }

  override async scheduled(controller: ScheduledController) {
    await super.scheduled(controller);
    const env = this.env;
    if (env.JETPACK_DASHCOMMERCE_PLUGIN_ID) {
      const { syncDashCommerce } = await import("@emdashjetpack/astro/dashcommerce-sync");
      await syncDashCommerce(env.JETPACK_DASHCOMMERCE_PLUGIN_ID);
    }
  }
}
