import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  globSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { fixtureToken } from "./fixtures/membership-token.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  options: {
    npm: { type: "boolean" },
    "registry-core": { type: "string" },
    "registry-newsletter": { type: "string" },
  },
});
const testNpmPackages = values.npm;
const registryCoreVersion = values["registry-core"];
const registryNewsletterVersion = values["registry-newsletter"];
assert.ok(!testNpmPackages || !registryNewsletterVersion, "Choose one Newsletter install source");
const coreSlug = "emdashjetpack";
const newsletterSlug = "emdashjetpack-newsletter";
let coreId = coreSlug;
const coreRoute = (subpath) => `/_emdash/api/plugins/${coreId}/${subpath}`;
const scratch = mkdtempSync(join(tmpdir(), "jetpack-starter-smoke-"));
const archive = join(scratch, "starter.tar.gz");
const site = join(scratch, "emdashjetpack-starter");
const leadEmail = "lead@example.test";
const subscriberEmail = "reader@example.test";
// Use Newsletter's registry runtime ID locally to exercise a bundle without publishing it.
const newsletterId = testNpmPackages ? newsletterSlug : "r_qnzx2cp7bzsf7ywt";
const newsletterPath = `/_emdash/api/plugins/${newsletterId}`;
const starterAddons = ["crm", "newsletter", "memberships", "ai", "social"];
const npmAddons = [...starterAddons, "link-monitor", "link-monitor-unrestricted"];
const scopedHosts = ["docs.jetpack-smoke.test"];
let server;
let log = "";

async function availablePort() {
  // Stay below the usual ephemeral port ranges so outbound connections during
  // Astro startup cannot take the port after the probe releases it.
  for (let attempt = 0; attempt < 10; attempt++) {
    const port = randomInt(20_000, 30_000);
    const probe = createServer();
    probe.listen(port, "127.0.0.1");
    try {
      await once(probe, "listening");
    } catch (error) {
      if (error.code === "EADDRINUSE") {
        continue;
      }
      throw error;
    }
    await new Promise((resolve, reject) => {
      probe.close((error) => (error ? reject(error) : resolve()));
    });
    return port;
  }
  throw new Error("Could not find a local port for the starter smoke test");
}

async function waitFor(condition, description, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (server?.exitCode !== null || server.signalCode) {
      throw new Error("Starter server exited");
    }
    const result = await condition();
    if (result) {
      return result;
    }
    await delay(250);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function request(origin, path, options = {}) {
  const url = new URL(path, origin);
  assert.equal(url.origin, origin);
  const headers = new Headers(options.headers);
  // The local dev server can close idle sockets while Wrangler reads the database.
  headers.set("Connection", "close");
  try {
    return await fetch(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(60_000),
      ...options,
      headers,
    });
  } catch (error) {
    throw new Error(`${options.method ?? "GET"} ${url.pathname} failed`, { cause: error });
  }
}

async function postJson(origin, path, data, { headers, status = 200 } = {}) {
  const response = await request(origin, path, {
    method: "POST",
    headers: { origin, "Content-Type": "application/json", ...headers },
    body: JSON.stringify(data),
  });
  const body = await response.json();
  assert.equal(
    response.status,
    status,
    `${path} returned HTTP ${response.status} (${body.error?.code ?? "unknown"})`,
  );
  assert.equal(body.success, true, `${path} skipped the EmDash success envelope`);
  return body.data;
}

async function installFromRegistry(origin, headers, slug, version) {
  const base = "/_emdash/api/admin/plugins";
  const candidate = { did: "did:plc:ldzgvxqlbij5imfwfhbsxyou", slug, version };
  const verified = await postJson(origin, base + "/registry/verify", candidate, { headers });
  const installed = await postJson(
    origin,
    base + "/registry/install",
    {
      ...candidate,
      acknowledgedDeclaredAccess: verified.capabilities,
      acknowledgedMcpTools: verified.mcpTools,
      acknowledgedPublicRoutes: verified.publicRoutes,
      acknowledgedProfileCid: verified.verification.profileCid,
      acknowledgedReleaseCid: verified.verification.releaseCid,
    },
    { headers, status: 201 },
  );
  assert.equal(installed.version, version);
  assert.equal(installed.verification.releaseCid, verified.verification.releaseCid);
  assert.match(installed.pluginId, /^r_[a-z2-7]{16}$/);
  const list = await request(origin, base, { headers });
  const { data } = await list.json();
  assert.deepEqual(
    data.items
      .filter((item) => item.id === installed.pluginId)
      .map(({ source, status }) => ({ source, status })),
    [{ source: "registry", status: "active" }],
  );
  console.log(`Installed ${slug} ${version} from the public registry at ${installed.pluginId}`);
  return installed.pluginId;
}

async function verifyRelatedPosts(origin, headers) {
  const posts = "/_emdash/api/content/posts";
  const { term } = await postJson(
    origin,
    "/_emdash/api/taxonomies/tag/terms",
    { label: "Jetpack ranking fixture" },
    { headers, status: 201 },
  );

  async function publish(slug, title, publishedAt, term) {
    const { item } = await postJson(
      origin,
      posts,
      { slug, data: { title }, ...(term ? { taxonomies: { tag: [term.slug] } } : null) },
      { headers, status: 201 },
    );
    await postJson(origin, `${posts}/${item.id}/publish`, { publishedAt }, { headers });
    return item;
  }

  const ranked = await publish(
    "ranked-fixture",
    "Taxonomy-ranked fixture",
    "2020-01-01T00:00:00.000Z",
    term,
  );
  await publish("recent-fixture", "More recent fallback fixture", "2021-01-01T00:00:00.000Z");
  const source = await publish(
    "source-fixture",
    "Related posts source",
    "2022-01-01T00:00:00.000Z",
    term,
  );
  const route = `${coreRoute("related")}?collection=posts&id=${source.id}`;
  async function readRelated() {
    const result = await request(origin, route);
    assert.equal(result.status, 200);
    return (await result.json()).data.items;
  }
  await waitFor(
    async () => {
      const items = await readRelated();
      return items[0]?.slug === "ranked-fixture";
    },
    "taxonomy-ranked content",
    10_000,
  );

  const suggestions = await postJson(
    origin,
    `${posts}/${source.id}/plugin-extensions/${coreId}/panel/internal-link-suggestions`,
    { type: "panel_load" },
    { headers },
  );
  assert.ok(
    suggestions.blocks.some(
      (block) => block.type === "section" && block.text.includes("/posts/ranked-fixture"),
    ),
    "The saved editor did not suggest the published post with a shared tag",
  );

  const page = await request(origin, "/posts/source-fixture");
  assert.equal(page.status, 200);
  const rankedPage = await page.text();
  assert.match(rankedPage, /class="jetpack-related__title"[^>]*><a[^>]*>Taxonomy-ranked fixture/);
  assert.doesNotMatch(rankedPage, /id="continue-reading-fallback"/);

  await postJson(origin, `${posts}/${ranked.id}/unpublish`, {}, { headers });
  await waitFor(
    async () => (await readRelated()).length === 0,
    "unpublished related content removal",
  );
  const fallback = await request(origin, "/posts/source-fixture");
  assert.equal(fallback.status, 200);
  const fallbackPage = await fallback.text();
  assert.match(fallbackPage, /id="continue-reading-fallback"/);
  assert.match(fallbackPage, /More recent fallback fixture/);
  assert.doesNotMatch(fallbackPage, /Taxonomy-ranked fixture/);
}

async function verifyMigratedSeo(origin, headers) {
  const settingsPath = "/_emdash/api/settings";
  const settings = await postJson(
    origin,
    settingsPath,
    { url: origin + "/blog", seo: { titleSeparator: " · " } },
    { headers },
  );
  for (const collection of ["posts", "pages"]) {
    // The live exporter writes regular fields with this shape.
    await postJson(
      origin,
      "/_emdash/api/import/wordpress/prepare",
      {
        postTypes: [
          {
            name: collection === "posts" ? "post" : "page",
            collection,
            fields: [
              { slug: "seo_title", label: "SEO Title", type: "string", required: false },
              { slug: "seo_description", label: "SEO Description", type: "text", required: false },
            ],
          },
        ],
      },
      { headers },
    );
    const slug = "migrated-entry";
    const fallback = collection === "posts";
    const created = await postJson(
      origin,
      `/_emdash/api/content/${collection}`,
      {
        slug,
        data: {
          title: "WordPress article",
          seo_title: "Rank Math title",
          seo_description: "Rank Math description",
        },
        ...(fallback
          ? null
          : { seo: { title: "Native SEO title", description: "Native SEO description" } }),
      },
      { headers, status: 201 },
    );
    await postJson(
      origin,
      `/_emdash/api/content/${collection}/${created.item.id}/publish`,
      {},
      { headers },
    );
    assert.equal(created.item.slug, slug);
    const destination = `/${collection}/${slug}`;
    if (fallback) {
      const oldPath = "/2022/12/migrated-entry";
      await postJson(
        origin,
        "/_emdash/api/redirects",
        { source: oldPath, destination, type: 301 },
        { headers, status: 201 },
      );
      const redirected = await request(origin, oldPath);
      assert.equal(redirected.status, 301);
      assert.equal(new URL(redirected.headers.get("Location"), origin).pathname, destination);
    }
    const entry = await request(origin, destination);
    assert.equal(entry.status, 200);
    const html = await entry.text();
    const title = fallback ? "Rank Math title" : "Native SEO title";
    const description = fallback ? "Rank Math description" : "Native SEO description";
    assert.ok(html.includes(`<title>${title} · ${settings.title}</title>`));
    assert.ok(html.includes(`name="description" content="${description}"`));
    assert.ok(html.includes(`rel="canonical" href="${origin}${destination}"`));
  }
  await postJson(
    origin,
    settingsPath,
    { url: origin, seo: { titleSeparator: " | " } },
    { headers },
  );
}

function runLocalSql(sql) {
  const databases = globSync([".cloudflare/state/**/*.sqlite", ".wrangler/state/**/*.sqlite"], {
    cwd: site,
  });
  for (const path of databases) {
    const database = new DatabaseSync(join(site, path));
    try {
      const options = database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'options'")
        .get();
      if (options) {
        return database
          .prepare(sql)
          .all()
          .map((row) => ({ ...row }));
      }
    } finally {
      database.close();
    }
  }
  throw new Error("The local EmDash D1 database was not found");
}

function localState() {
  const [state] = runLocalSql(
    `
    SELECT
      (SELECT json_extract(value, '$.views') FROM options
        WHERE name LIKE '%:ana:rollup:%' AND json_extract(value, '$.path') = '/jetpack') AS views,
      (SELECT json_extract(data, '$.stage') FROM _plugin_storage
        WHERE collection = 'contacts' AND json_extract(data, '$.email') = '${leadEmail}') AS stage,
      (SELECT json_extract(data, '$.name') FROM _plugin_storage
        WHERE collection = 'contacts' AND json_extract(data, '$.email') = '${leadEmail}') AS leadName,
      (SELECT json_extract(data, '$.source') FROM _plugin_storage
        WHERE collection = 'contacts' AND json_extract(data, '$.email') = '${leadEmail}') AS leadSource,
      (SELECT json_extract(data, '$.tags[0]') FROM _plugin_storage
        WHERE collection = 'contacts' AND json_extract(data, '$.email') = '${leadEmail}') AS leadTag,
      (SELECT json_extract(data, '$.timeline[1].summary') FROM _plugin_storage
        WHERE collection = 'contacts' AND json_extract(data, '$.email') = '${leadEmail}') AS leadNote,
      (SELECT count(*) FROM _plugin_storage WHERE collection = 'contacts') AS contactCount,
      (SELECT json_extract(data, '$.status') FROM _plugin_storage
        WHERE collection = 'subscribers' AND json_extract(data, '$.email') = '${subscriberEmail}') AS subscription;
  `,
  );
  return state;
}

async function verifyStandaloneNewsletter(origin, adminHeaders, leadState) {
  const signupPage = "/newsletter-smoke";
  const response = await postJson(
    origin,
    `${newsletterPath}/admin`,
    {
      type: "form_submit",
      action_id: "save-signup-page",
      block_id: "newsletter-signup",
      values: { "signup-page": signupPage },
    },
    { headers: adminHeaders },
  );
  assert.equal(response.toast?.type, "success");
  const snippet = response.blocks.find(({ type }) => type === "code")?.code;
  assert.ok(snippet?.includes(`action="${newsletterPath}/subscribe-form"`));
  writeFileSync(
    join(site, "public", `${signupPage}.html`),
    `<!doctype html><html lang="en"><meta charset="utf-8"><title>Newsletter</title><main>${snippet}</main></html>`,
  );
  const form = await request(origin, signupPage);
  assert.equal(form.status, 200, `Signup page redirected to ${form.headers.get("Location")}`);
  assert.match(await form.text(), /Email address/);
  const legacy = await request(origin, "/jetpack/newsletter");
  assert.equal(legacy.status, 404, "The Astro Newsletter action page is still installed");

  const browserSession = process.env.JETPACK_SMOKE_BROWSER_SESSION;
  const browser = (...args) =>
    execFileSync("agent-browser", ["--session", browserSession, ...args], {
      stdio: ["ignore", "pipe", "inherit"],
      encoding: "utf8",
      timeout: 45_000,
    });
  const fragment = "#jetpack-newsletter?";
  const postForm = (route, fields) =>
    request(origin, `${newsletterPath}/${route}`, {
      method: "POST",
      headers: { origin },
      body: new URLSearchParams(fields),
    });

  async function submitEmailAction(action, link, before, after, label, message) {
    const visit = await request(origin, link);
    assert.equal(visit.status, 303);
    assert.equal(visit.headers.get("Cache-Control"), "private, no-store");
    const landing = new URL(visit.headers.get("Location"), origin);
    assert.equal(landing.pathname, signupPage);
    assert.equal(landing.search, "");
    const params = new URLSearchParams(landing.hash.slice(fragment.length));
    assert.equal(params.get("action"), action);
    assert.equal(params.get("token"), link.searchParams.get("token"));
    assert.deepEqual(localState(), { ...leadState, subscription: before });
    if (browserSession) {
      browser("open", link.href);
      browser("wait", "--text", label);
      assert.match(browser("snapshot", "-s", "main"), new RegExp(label));
      assert.deepEqual(localState(), { ...leadState, subscription: before });
      browser("find", "role", "button", "click", "--name", label);
      browser("wait", "--text", message);
    } else {
      const complete = await postForm("subscription-action", params);
      assert.equal(complete.status, 303);
      assert.equal(complete.headers.get("Location"), `${signupPage}${fragment}result=${after}`);
    }
    assert.deepEqual(localState(), { ...leadState, subscription: after });
  }

  try {
    if (browserSession) {
      browser("open", new URL(signupPage, origin).href);
      browser("set", "viewport", "1280", "800");
      assert.match(browser("snapshot", "-s", "main"), /Email address/);
      browser("find", "label", "Email address (required)", "fill", subscriberEmail);
      browser("find", "role", "button", "click", "--name", "Subscribe");
      browser("wait", "--text", "check your inbox for a confirmation email");
    } else {
      const signup = await postForm("subscribe-form", { email: subscriberEmail });
      assert.equal(signup.status, 303);
      assert.equal(
        signup.headers.get("Location"),
        `${signupPage}${fragment}result=signup-received`,
      );
    }
    const confirmLink = await waitFor(() => {
      for (const [match] of log.matchAll(/https?:\/\/[^\s"'\\<>]+/g)) {
        if (!URL.canParse(match)) {
          continue;
        }
        const url = new URL(match);
        if (
          url.origin === origin &&
          url.pathname === `${newsletterPath}/confirm` &&
          url.searchParams.get("token")
        ) {
          return url;
        }
      }
    }, "the local confirmation email");

    await submitEmailAction(
      "confirm",
      confirmLink,
      "pending",
      "confirmed",
      "Confirm subscription",
      "Your subscription is confirmed.",
    );
    const [{ token }] = runLocalSql(`SELECT json_extract(data, '$.unsubscribeToken') AS token
      FROM _plugin_storage WHERE collection = 'subscribers'
      AND json_extract(data, '$.email') = '${subscriberEmail}'`);
    const unsubscribeLink = new URL(`${newsletterPath}/unsubscribe`, origin);
    unsubscribeLink.searchParams.set("token", token);
    await submitEmailAction(
      "unsubscribe",
      unsubscribeLink,
      "confirmed",
      "unsubscribed",
      "Unsubscribe",
      "You have been unsubscribed.",
    );
    if (browserSession) {
      console.log("Agent-browser verified Newsletter signup, confirmation, and unsubscribe.");
    }
  } finally {
    if (browserSession) {
      browser("close");
    }
  }
}

async function verifyMembership(origin) {
  const protectedPath = "/jetpack";
  const endpoint = new URL("/jetpack/membership", origin);
  endpoint.searchParams.set("token", fixtureToken);
  endpoint.searchParams.set("redirect", protectedPath);
  const membership = await request(origin, endpoint);
  assert.equal(membership.status, 303);
  assert.equal(membership.headers.get("Location"), protectedPath);
  assert.equal(membership.headers.get("Cache-Control"), "private, no-store");
  const memberCookie = membership.headers
    .getSetCookie()
    .find((line) => line.startsWith("jetpack_member="));
  if (!memberCookie) {
    const probe = await request(origin, "/_emdash/api/plugins/emdashjetpack-memberships/session", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ token: fixtureToken }),
    });
    const envelope = await probe.json();
    assert.fail(
      `Membership exchange did not set a cookie (session status ${probe.status}, provider result ${envelope.data?.error ?? envelope.error?.code ?? "ok"})`,
    );
  }
  assert.match(memberCookie, /; HttpOnly(?:;|$)/i);
  assert.match(memberCookie, /; SameSite=Lax(?:;|$)/i);
  assert.match(memberCookie, /; Path=\/(?:;|$)/i);
  assert.doesNotMatch(memberCookie, /; Secure(?:;|$)/i);
  const maxAge = Number(memberCookie.match(/; Max-Age=(\d+)(?:;|$)/i)?.[1]);
  assert.ok(maxAge >= 604_790 && maxAge <= 604_800, "Cookie lifetime differs from the session TTL");

  const [cookie] = memberCookie.split(";", 1);
  const member = await request(origin, protectedPath, { headers: { Cookie: cookie } });
  assert.equal(member.status, 200);
  assert.equal(member.headers.get("Cache-Control"), "private, no-store");
  assert.match(await member.text(), /You are viewing member-only copy/);

  const [, token] = cookie.split("=");
  assert.match(token, /^[a-f0-9]{48}$/);
  runLocalSql(`UPDATE options SET value = json_set(value, '$.expiresAt', '2000-01-01T00:00:00.000Z')
    WHERE name = 'plugin:emdashjetpack-memberships:mbr:session:${token}'`);
  const expired = await request(origin, protectedPath, { headers: { Cookie: cookie } });
  assert.equal(expired.status, 200);
  assert.equal(expired.headers.get("Cache-Control"), "private, no-store");
  const page = await expired.text();
  assert.match(page, /Members only/);
  assert.doesNotMatch(page, /You are viewing member-only copy/);

  const browserSession = process.env.JETPACK_SMOKE_BROWSER_SESSION;
  if (browserSession) {
    const browser = (...args) =>
      execFileSync("agent-browser", ["--session", browserSession, ...args], {
        stdio: ["ignore", "pipe", "inherit"],
        encoding: "utf8",
        timeout: 45_000,
      });
    try {
      browser("open", new URL(protectedPath, origin).href);
      browser("set", "viewport", "1280", "800");
      browser("wait", "--text", "Members only");
      assert.match(browser("snapshot", "-s", "#main"), /Members only/);
      browser("open", endpoint.href);
      browser("wait", "--url", new URL(protectedPath, origin).href);
      browser("wait", "--text", "You are viewing member-only copy");
      assert.match(browser("snapshot", "-s", "#main"), /You are viewing member-only copy/);
      console.log("Agent-browser verified anonymous and active membership views at 1280 × 800.");
    } finally {
      browser("close");
    }
  }
}

async function stopServer() {
  if (!server || server.exitCode !== null || server.signalCode) {
    return;
  }
  const closed = once(server, "close");
  server.kill("SIGTERM");
  const timer = setTimeout(() => server.kill("SIGKILL"), 5000);
  try {
    await closed;
  } finally {
    clearTimeout(timer);
  }
}

async function verifyNpmAddons(origin, headers) {
  const response = await request(origin, "/_emdash/api/admin/plugins", { headers });
  assert.equal(response.status, 200);
  const { data } = await response.json();
  for (const addon of npmAddons) {
    const id = `emdashjetpack-${addon}`;
    const { version } = JSON.parse(readFileSync(join(root, "packages", addon, "package.json")));
    const item = data.items.find((candidate) => candidate.id === id);
    assert.deepEqual(
      { version: item?.version, status: item?.status, source: item?.source },
      { version, status: "active", source: "config" },
      `Unexpected installed plugin state for ${id}`,
    );
  }

  const plugins = "/_emdash/api/plugins";
  const allowlisted = `${plugins}/emdashjetpack-link-monitor`;
  for (const [path, networkPolicy] of [
    [`${plugins}/emdashjetpack-link-monitor-unrestricted/health`, "unrestricted"],
    [`${allowlisted}/health`, "allowlist"],
  ]) {
    const check = await request(origin, path, { headers });
    assert.equal(check.status, 200);
    const { data: health } = await check.json();
    assert.equal(health.networkPolicy, networkPolicy);
    assert.equal(health.network, true);
  }

  const allowed = `https://${scopedHosts[0]}/page`;
  const blocked = "https://example.com/outside-the-configured-allowlist";
  const posts = "/_emdash/api/content/posts";
  const { item } = await postJson(
    origin,
    posts,
    {
      slug: "npm-scoped-links",
      data: {
        title: `Scoped links ${allowed} ${blocked}`,
      },
    },
    { headers, status: 201 },
  );
  await postJson(origin, `${posts}/${item.id}/publish`, {}, { headers });
  const report = await waitFor(async () => {
    const result = await request(origin, `${allowlisted}/report?collection=posts&id=${item.id}`);
    assert.equal(result.status, 200);
    const { data: report } = await result.json();
    return report.links.length ? report.links : null;
  }, "scoped links to be indexed");
  const allowedLink = report.find(({ url }) => url === allowed);
  assert.ok(allowedLink, "The scoped report did not index the configured host");
  assert.notEqual(allowedLink.error, "host_not_allowed");
  assert.equal(report.find(({ url }) => url === blocked)?.error, "host_not_allowed");
}

async function verifyNpmSocial(origin, headers) {
  const social = "/_emdash/api/plugins/emdashjetpack-social/admin";
  const settings = await postJson(
    origin,
    social,
    {
      type: "form_submit",
      action_id: "save-social",
      values: {
        enabled: true,
        destinations: "news https://1.0.0.1/receive",
      },
    },
    { headers },
  );
  assert.equal(settings.toast.type, "success");

  const posts = "/_emdash/api/content/posts";
  const { item } = await postJson(
    origin,
    posts,
    { slug: "npm-social-delivery", data: { title: "npm social delivery" } },
    { headers, status: 201 },
  );
  await postJson(origin, `${posts}/${item.id}/publish`, {}, { headers });
  const dashboard = () =>
    postJson(origin, social, { type: "page_load", page: "/social" }, { headers });
  await waitFor(async () => {
    const { blocks } = await dashboard();
    return JSON.stringify(blocks).includes("news · npm social delivery ·");
  }, "the queued Social webhook");

  // Make the normal cron task due without waiting for the next minute.
  runLocalSql(`
    UPDATE _emdash_cron_tasks SET next_run_at = '${new Date().toISOString()}'
    WHERE plugin_id = 'emdashjetpack-social' AND task_name = 'social-syndicate' AND status = 'idle'
  `);
  const scheduled = await request(origin, "/_emdash/api/dev/scheduled-tasks", { method: "POST" });
  assert.equal(scheduled.status, 204);
  try {
    await waitFor(async () => {
      const { blocks } = await dashboard();
      return JSON.stringify(blocks).includes(
        "news · npm social delivery · delivered · 1 attempt(s) · HTTP 204",
      );
    }, "the acknowledged Social webhook");
  } catch (error) {
    const queue = runLocalSql(`SELECT json_extract(data, '$.status') AS status,
      json_extract(data, '$.lastHttpStatus') AS http_status,
      json_extract(data, '$.unavailableReason') AS reason
      FROM _plugin_storage WHERE collection = 'deliveries'`);
    const tasks = runLocalSql(`SELECT status, next_run_at, last_run_at FROM _emdash_cron_tasks
      WHERE plugin_id = 'emdashjetpack-social' AND task_name = 'social-syndicate'`);
    throw new Error(
      `Social queue: ${JSON.stringify(queue)}. Scheduled task: ${JSON.stringify(tasks)}`,
      { cause: error },
    );
  }
}

try {
  execFileSync(process.execPath, [join(root, "scripts/pack-starter.mjs"), archive], {
    cwd: root,
    stdio: "inherit",
  });
  execFileSync("tar", ["-xzf", archive, "-C", scratch], { stdio: "inherit" });
  if (testNpmPackages) {
    const manifestPath = join(site, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    for (const folder of ["core", "astro", ...npmAddons]) {
      const basename = folder === "core" ? "emdashjetpack" : `emdashjetpack-${folder}`;
      const pkg = JSON.parse(readFileSync(join(root, "packages", folder, "package.json"), "utf8"));
      const filename = `${basename}-${pkg.version}.tgz`;
      execFileSync("pnpm", ["--filter", pkg.name, "pack", "--pack-destination", site], {
        cwd: root,
        stdio: "inherit",
      });
      manifest.dependencies[pkg.name] = `file:./${filename}`;
    }
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  execFileSync(
    "pnpm",
    ["install", testNpmPackages ? "--no-frozen-lockfile" : "--frozen-lockfile"],
    {
      cwd: site,
      stdio: "inherit",
    },
  );

  // Wire the provider and webhook fixtures only in the disposable copy.
  const configPath = join(site, "astro.config.mjs");
  let config = readFileSync(configPath, "utf8")
    .replace('import jetpackNewsletterPages from "@emdashjetpack/astro/integration";\n', "")
    .replace("    jetpackNewsletterPages(),\n", "")
    .replace("  vite: {\n", "  vite: {\n    server: { strictPort: true },\n");
  if (registryNewsletterVersion) {
    assert.ok(
      config.includes('import jetpackNewsletter from "@emdashjetpack/newsletter";') &&
        config.includes("        jetpackNewsletter,"),
    );
    config = config
      .replace('import jetpackNewsletter from "@emdashjetpack/newsletter";\n', "")
      .replace("        jetpackNewsletter,\n", "");
  } else {
    config = config.replace(
      "        jetpackNewsletter,",
      `        { ...jetpackNewsletter, id: "${newsletterId}" },`,
    );
  }
  if (testNpmPackages) {
    writeFileSync(
      join(site, "src/link-monitor-hosts.mjs"),
      `export default ${JSON.stringify(scopedHosts)};\n`,
    );
    writeFileSync(
      join(site, "src/link-monitor-entry.mjs"),
      'import { createAllowlistedLinkMonitor } from "@emdashjetpack/link-monitor/sandbox";\n' +
        'import allowedHosts from "./link-monitor-hosts.mjs";\n' +
        "export default createAllowlistedLinkMonitor(allowedHosts);\n",
    );
    execFileSync(
      "pnpm",
      [
        "--filter",
        "@emdashjetpack/link-monitor",
        "exec",
        "esbuild",
        join(site, "src/link-monitor-entry.mjs"),
        "--bundle",
        "--platform=neutral",
        "--format=esm",
        `--outfile=${join(site, ".emdash/link-monitor.mjs")}`,
      ],
      { cwd: root, stdio: "inherit" },
    );
    config =
      'import jetpackLinkMonitorUnrestricted from "@emdashjetpack/link-monitor-unrestricted";\n' +
      'import jetpackLinkMonitor from "@emdashjetpack/link-monitor";\n' +
      'import allowedHosts from "./src/link-monitor-hosts.mjs";\n' +
      config.replace(
        "        jetpackSocial,",
        "        jetpackSocial,\n" +
          "        jetpackLinkMonitorUnrestricted,\n" +
          '        { ...jetpackLinkMonitor, entrypoint: "./.emdash/link-monitor.mjs", allowedHosts },',
      );
  }
  if (registryCoreVersion) {
    assert.ok(
      config.includes('import jetpack from "emdashjetpack";') &&
        config.includes("        jetpack,"),
    );
    config = config
      .replace('import jetpack from "emdashjetpack";\n', "")
      .replace("        jetpack,\n", "");
  }
  const runner = 'sandboxRunner: "@emdash-cms/cloudflare/sandbox"';
  assert.ok(config.includes(runner), "Starter is missing its Cloudflare sandbox runner");
  for (const file of ["starter-sandbox.mjs", "membership-token.mjs"]) {
    copyFileSync(join(root, "scripts", "fixtures", file), join(site, "src", file));
  }
  const workerPath = join(site, "src/worker.ts");
  const worker = readFileSync(workerPath, "utf8");
  const bridgeExport =
    'export { EmDashRoom, EmDashRoomSite, PluginBridge } from "@emdash-cms/cloudflare/worker";';
  assert.ok(
    worker.includes(bridgeExport),
    "Starter is missing the Cloudflare plugin bridge export",
  );
  writeFileSync(
    workerPath,
    worker.replace(
      bridgeExport,
      'export { EmDashRoom, EmDashRoomSite } from "@emdash-cms/cloudflare/worker";\n' +
        'export { PluginBridge } from "./starter-sandbox.mjs";',
    ),
  );
  writeFileSync(configPath, config.replace(runner, 'sandboxRunner: "/src/starter-sandbox.mjs"'));

  const dependencies = [
    "emdashjetpack",
    ...(testNpmPackages ? npmAddons : starterAddons).map((addon) => `@emdashjetpack/${addon}`),
    "@emdashjetpack/astro/integration-membership",
  ];
  const resolved = JSON.parse(
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        "console.log(JSON.stringify(process.argv.slice(1).map((name) => import.meta.resolve(name))))",
        ...dependencies,
      ],
      { cwd: site, encoding: "utf8" },
    ),
  );
  const localDirectory = realpathSync(site);
  for (const [index, url] of resolved.entries()) {
    assert.ok(
      realpathSync(fileURLToPath(url)).startsWith(`${localDirectory}/`),
      `${dependencies[index]} resolved outside the generated site`,
    );
  }
  const astroManifest = createRequire(join(site, "package.json")).resolve("astro/package.json");
  const astro = JSON.parse(readFileSync(astroManifest, "utf8")).bin.astro;
  const port = await availablePort();
  const origin = `http://127.0.0.1:${port}`;
  async function startServer() {
    server = spawn(
      process.execPath,
      [
        join(dirname(astroManifest), astro),
        "dev",
        "--ignore-lock",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
      ],
      {
        cwd: site,
        env: {
          ...process.env,
          PUBLIC_JETPACK_CORE_PLUGIN_ID: coreId,
          PUBLIC_JETPACK_NEWSLETTER_PLUGIN_ID: newsletterId,
          ASTRO_DEV_BACKGROUND: "0",
          ASTRO_TELEMETRY_DISABLED: "1",
          WRANGLER_SEND_METRICS: "false",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    for (const stream of [server.stdout, server.stderr]) {
      stream.setEncoding("utf8").on("data", (chunk) => {
        log = (log + chunk).slice(-40_000);
      });
    }

    await waitFor(
      async () => {
        try {
          const response = await request(origin, "/_emdash/api/health", {
            signal: AbortSignal.timeout(5000),
          });
          return response.ok;
        } catch (error) {
          if (error.cause instanceof TypeError || error.cause?.name === "TimeoutError") {
            return false;
          }
          throw error;
        }
      },
      "the EmDash health route",
      150_000,
    );
  }
  await startServer();

  const setup = await request(origin, "/_emdash/api/setup/dev-bypass?content=0", {
    method: "POST",
    headers: { origin },
  });
  assert.equal(setup.status, 200, "Isolated local starter setup failed");
  const cookie = setup.headers
    .getSetCookie()
    .map((line) => line.split(";", 1)[0])
    .join("; ");
  assert.ok(cookie, "Dev setup did not establish an admin session");
  const adminHeaders = { Cookie: cookie, "X-EmDash-Request": "1" };
  if (registryCoreVersion) {
    coreId = await installFromRegistry(origin, adminHeaders, coreSlug, registryCoreVersion);
  }
  if (registryNewsletterVersion) {
    assert.equal(
      await installFromRegistry(origin, adminHeaders, newsletterSlug, registryNewsletterVersion),
      newsletterId,
    );
  }
  // The runtime reads the canonical site URL on startup, and dev setup just created it.
  await stopServer();
  await startServer();
  const demo = await request(origin, "/jetpack");
  assert.equal(demo.status, 200);
  assert.equal(demo.headers.get("Cache-Control"), "private, no-store");
  const page = await demo.text();
  assert.match(page, /Members only/);
  assert.doesNotMatch(page, /You are viewing member-only copy/);
  const exchange = await request(origin, "/jetpack/membership?redirect=/jetpack");
  assert.equal(exchange.status, 303);
  assert.equal(exchange.headers.get("Location"), "/jetpack");
  assert.equal(exchange.headers.get("Cache-Control"), "private, no-store");
  assert.ok(
    page.includes(coreRoute("beacon")),
    "The Astro beacon did not use the installed Core route",
  );
  assert.match(page, /action="\/_emdash\/api\/plugins\/emdashjetpack-crm\/leads"/);
  assert.ok(page.includes(`action="${newsletterPath}/subscribe"`));

  assert.deepEqual(await postJson(origin, coreRoute("beacon"), { path: "/jetpack" }), {
    accepted: true,
  });
  const lead = await postJson(origin, "/_emdash/api/plugins/emdashjetpack-crm/leads", {
    email: leadEmail,
    name: "Starter Smoke",
    source: "jetpack-demo",
    tags: ["demo"],
    notes: "Follow up",
  });
  const leadState = {
    views: 1,
    stage: "lead",
    leadName: "Starter Smoke",
    leadSource: "jetpack-demo",
    leadTag: "demo",
    leadNote: "Follow up",
    contactCount: 1,
  };
  assert.deepEqual(
    await postJson(origin, "/_emdash/api/plugins/emdashjetpack-crm/leads", {
      email: "spam@example.test",
      website_url: "filled",
    }),
    { ok: false, error: "spam_rejected" },
  );
  const invalid = await postJson(origin, "/_emdash/api/plugins/emdashjetpack-crm/leads", {
    email: "invalid",
  });
  assert.equal(invalid.error, "invalid_payload");
  assert.equal(lead.ok, true);
  assert.equal(lead.created, true);
  await verifyStandaloneNewsletter(origin, adminHeaders, leadState);
  assert.deepEqual(
    await postJson(origin, `${newsletterPath}/subscribe`, {
      email: subscriberEmail,
      listId: "alternate",
    }),
    { ok: false, error: "list_mismatch" },
  );
  const guide = await postJson(
    origin,
    coreRoute("admin"),
    { type: "page_load", page: "/jetpack" },
    {
      headers: adminHeaders,
    },
  );
  const candidateCore = JSON.parse(readFileSync(join(root, "packages/core/package.json"), "utf8"));
  if (!registryCoreVersion || registryCoreVersion === candidateCore.version) {
    assert.ok(
      guide.blocks.some((block) => block.type === "header" && block.text === "Jetpack Setup"),
    );
    assert.ok(guide.blocks.some((block) => block.accessory?.label === "Open CRM in Registry"));
    assert.ok(
      guide.blocks.some((block) => block.accessory?.label === "Open Newsletter in Registry"),
    );
    assert.ok(
      guide.blocks.some(
        (block) => block.type === "header" && block.text === "Pageviews today (UTC)",
      ),
    );
  }
  if (testNpmPackages) {
    await verifyNpmAddons(origin, adminHeaders);
    await verifyNpmSocial(origin, adminHeaders);
    console.log(
      "All seven npm add-ons loaded. The custom host allowlist and Social delivery passed.",
    );
  }
  await verifyRelatedPosts(origin, adminHeaders);
  await verifyMigratedSeo(origin, adminHeaders);
  await verifyMembership(origin);
  console.log(
    "Starter smoke passed: HTTP checks for Core admin, editor link suggestions, analytics, leads, standalone Newsletter signup, confirmation and unsubscribe, related posts, migrated SEO and redirects, and membership.",
  );
} catch (error) {
  console.error(log.replaceAll(/token=[a-f0-9]+/gi, "token=[redacted]"));
  throw error;
} finally {
  await stopServer();
  rmSync(scratch, { recursive: true, force: true });
}
