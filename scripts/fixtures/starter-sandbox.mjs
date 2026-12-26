import {
  PluginBridge as CloudflarePluginBridge,
  createSandboxRunner as createCloudflareRunner,
} from "@emdash-cms/cloudflare/sandbox";

import { fixtureToken } from "./membership-token.mjs";

const fixtureOrigin = "https://1.1.1.1";
const providerPath = "/_emdash/api/plugins/dashcommerce/subscriptions/state";
const socialDestination = "https://1.0.0.1/receive";

async function fixtureResponse(url, response) {
  return {
    status: response.status,
    statusText: response.statusText,
    headers: [...response.headers.entries()],
    finalUrl: url,
    redirected: false,
    body: new Uint8Array(await response.arrayBuffer()),
  };
}

async function receiveSocial(url, init) {
  const request = new Request(url, init);
  const payload = await request.json();
  const link = new URL(payload.url);
  const accepted =
    payload.destination === "news" &&
    payload.title === "npm social delivery" &&
    request.headers.get("Idempotency-Key") === payload.id &&
    link.pathname === "/posts/npm-social-delivery" &&
    link.searchParams.get("utm_content") === "news";
  return new Response(null, { status: accepted ? 204 : 422 });
}

// The disposable starter uses a separate bridge entrypoint. A callback stored
// in the runner's isolate is unavailable when the RPC runs in another isolate.
export class PluginBridge extends CloudflarePluginBridge {
  async httpFetch(input, init) {
    const url = new URL(input);
    if (
      this.ctx.props.pluginId === "emdashjetpack-memberships" &&
      url.origin === fixtureOrigin &&
      url.pathname === providerPath &&
      (init?.method ?? "GET") === "GET"
    ) {
      const response =
        url.searchParams.get("token") === fixtureToken
          ? Response.json({ subscription: { id: "smoke-subscription", status: "active" } })
          : new Response(null, { status: 404 });
      return fixtureResponse(input, response);
    }
    if (
      this.ctx.props.pluginId === "emdashjetpack-social" &&
      url.href === socialDestination &&
      init?.method === "POST"
    ) {
      return fixtureResponse(input, await receiveSocial(input, init));
    }
    return super.httpFetch(input, init);
  }
}

export function createSandboxRunner(options) {
  const normal = createCloudflareRunner(options);
  const membership = createCloudflareRunner({
    ...options,
    siteInfo: { ...options.siteInfo, url: fixtureOrigin },
  });

  return new Proxy(normal, {
    get(target, property) {
      if (property === "load") {
        return (manifest, code) =>
          (manifest.id === "emdashjetpack-memberships" ? membership : normal).load(manifest, code);
      }
      if (property === "terminateAll") {
        return async () => Promise.all([normal.terminateAll(), membership.terminateAll()]);
      }
      const value = target[property];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
