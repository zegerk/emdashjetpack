import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHmac, randomBytes, randomInt } from "node:crypto";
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

const crmActionValue = (response, id) => {
  const found = response.blocks
    .flatMap((block) => block.elements ?? [])
    .find((element) => element.action_id === id);
  assert.ok(found, `Missing CRM action ${id}`);
  return found.value;
};

const companyPortalPage = (id) => `/jetpack/client?company=${id}`;

function clientUploadRevision(html) {
  const current = html.match(/name="revision" value="([^"]+)"/)?.[1];
  assert.ok(current, "The client should have an edit revision for their submission");
  return current;
}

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
const attachmentAlertEmail = "billing-alerts@example.test";
const subscriberEmail = "reader@example.test";
// Use Newsletter's registry runtime ID locally to exercise a bundle without publishing it.
const newsletterId = testNpmPackages ? newsletterSlug : "r_qnzx2cp7bzsf7ywt";
const newsletterPath = `/_emdash/api/plugins/${newsletterId}`;
const starterAddons = ["crm", "newsletter", "memberships", "ai", "social"];
const npmAddons = [...starterAddons, "link-monitor", "link-monitor-unrestricted"];
const scopedHosts = ["docs.jetpack-smoke.test"];
const crmEncryptionKey = `emdash_enc_v1_${randomBytes(32).toString("base64url")}`;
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

async function verifyWordPressCrmImport(origin, headers) {
  const admin = (action) =>
    postJson(origin, "/_emdash/api/plugins/emdashjetpack-crm/admin", action, { headers });
  const page = await admin({ type: "page_load", page: "/wordpress-billing" });
  const form = page.blocks.find((block) => block.type === "form");
  assert.equal(form?.submit.label, "Import records");

  const batch = JSON.stringify({
    source: "starter-smoke",
    records: [
      { id: "20", kind: "company", name: "Starter WordPress Company" },
      { id: "21", kind: "company-contact", company: "20", contactEmail: leadEmail },
      {
        id: "25",
        kind: "refund",
        company: "20",
        currency: "NGN",
        amount: "50.00",
        status: "Completed",
        reference: "WP-SMOKE-25",
        occurredOn: "2025-04-14",
      },
    ],
  });
  const submit = () =>
    admin({
      type: "form_submit",
      action_id: form.submit.action_id,
      values: { batch },
    });
  assert.equal((await submit()).toast?.message, "Imported 3. Already imported 0.");
  assert.equal((await submit()).toast?.message, "Imported 0. Already imported 3.");
  const history = await admin({ type: "page_load", page: "/transactions" });
  const refund = history.blocks
    .flatMap((block) => (block.type === "table" ? block.rows : []))
    .find((row) => row.reference === "WP-SMOKE-25");
  assert.equal(refund?.recipient, "Starter WordPress Company");

  const attachmentText = "Original WordPress quote attachment";
  const detailsBatch = JSON.stringify({
    source: "starter-smoke",
    records: [
      {
        id: "92",
        kind: "quote",
        contactEmail: leadEmail,
        title: "Migrated WordPress quote",
        issuer: "Starter Smoke",
        currency: "NGN",
        date: "2025-04-14",
        reference: "WP-Q92",
        status: "issued",
        lines: [],
        totals: { subtotal: "50", total: "50", tax: "0" },
      },
      {
        id: "93",
        kind: "billing-field",
        parentKind: "quote",
        parentId: "92",
        key: "purchase-order",
        label: "Purchase order",
        fieldType: "text",
        value: "PO-94",
      },
      {
        id: "94",
        kind: "billing-attachment",
        parentKind: "quote",
        parentId: "92",
        asset: "a".repeat(64),
        filename: "original-quote.txt",
        title: "",
        description: "",
        content: Buffer.from(attachmentText).toString("base64"),
      },
    ],
  });
  assert.equal(
    (
      await admin({
        type: "form_submit",
        action_id: form.submit.action_id,
        values: { batch: detailsBatch },
      })
    ).toast?.message,
    "Imported 3. Already imported 0.",
  );
  const quotes = await admin({ type: "page_load", page: "/quotes" });
  const quote = quotes.blocks.find((block) => block.accessory?.action_id === "billing-open");
  assert.ok(quote);
  const opened = await admin({
    type: "block_action",
    action_id: "billing-open",
    value: quote.accessory.value,
  });
  const wordpressDetails = opened.blocks
    .flatMap((block) => block.elements ?? [])
    .find((element) => element.action_id === "wordpress-document-details");
  assert.ok(wordpressDetails, "The imported quote should offer WordPress details");
  const details = await admin({
    type: "block_action",
    action_id: wordpressDetails.action_id,
    value: wordpressDetails.value,
  });
  assert.match(JSON.stringify(details), /PO-94/);
  const attachment = details.blocks.find((block) => block.text === "original-quote.txt");
  assert.equal(attachment?.accessory?.label, "Download");
  const download = attachment.accessory.target.url;
  const manage = details.blocks
    .flatMap((block) => block.elements ?? [])
    .find((element) => element.type === "link" && element.label === "Manage attachments")
    ?.target?.url;
  assert.ok(manage, "Imported billing details should link to staff attachment management");
  const fetched = await request(origin, download, { headers });
  assert.equal(await fetched.text(), attachmentText);
  assert.equal(fetched.headers.get("Content-Type"), "application/octet-stream");
  assert.match(fetched.headers.get("Content-Disposition"), /original-quote\.txt/);
  assert.equal((await request(origin, download)).status, 404);

  const session = process.env.JETPACK_SMOKE_BROWSER_SESSION;
  if (session) {
    const browser = (...args) =>
      execFileSync("agent-browser", ["--session", session, ...args], {
        stdio: ["ignore", "pipe", "inherit"],
        encoding: "utf8",
        timeout: 45_000,
      });
    const url = new URL("/_emdash/api/auth/dev-bypass", origin);
    url.searchParams.set("redirect", "/_emdash/admin/plugins/emdashjetpack-crm/wordpress-billing");
    try {
      browser("open", url.href);
      browser("set", "viewport", "1280", "800");
      await waitFor(() => {
        const snapshot = browser("snapshot", "-i");
        if (snapshot.includes("Welcome to EmDash")) {
          const close = snapshot
            .split("\n")
            .find((line) => line.includes('button "Close"') && !line.includes("disabled"))
            ?.match(/ref=(e\d+)/)?.[1];
          if (close) {
            try {
              browser("click", `@${close}`);
            } catch {
              // The onboarding dialog can reload while its content is being fetched.
            }
          }
          return false;
        }
        return snapshot.includes("Jetpack CRM export batch");
      }, "the WordPress import form");
      browser("find", "label", "Jetpack CRM export batch", "fill", batch);
      browser("find", "role", "button", "click", "--name", "Import records");
      browser("wait", "--text", "Imported 0. Already imported 3.");
      assert.match(browser("snapshot"), /Imported 0\. Already imported 3\./);
      browser("open", new URL("/_emdash/admin/plugins/emdashjetpack-crm/companies", origin).href);
      browser("wait", "--text", "Starter WordPress Company");
      browser("find", "role", "button", "click", "--name", "View company");
      browser("wait", "--text", "WordPress company ID");
      assert.match(browser("snapshot"), /Starter Smoke/);
      assert.match(browser("snapshot", "-i"), /View contact/);
      browser("open", new URL("/_emdash/admin/plugins/emdashjetpack-crm/quotes", origin).href);
      browser("wait", "--text", "Migrated WordPress quote");
      browser("find", "role", "button", "click", "--name", "View quote");
      browser("wait", "--text", "WordPress details");
      browser("find", "role", "button", "click", "--name", "WordPress details");
      browser("wait", "--text", "PO-94");
      assert.match(browser("snapshot"), /original-quote\.txt/);
      assert.match(browser("snapshot", "-i"), /Manage attachments/);
      browser("open", manage);
      browser("wait", "--text", "Private to staff");
      assert.match(browser("snapshot", "-i"), /Share in portal original-quote\.txt/);
      console.log(
        "Agent-browser verified WordPress import replay, company links, and imported billing details at 1280 × 800.",
      );
    } finally {
      browser("close");
    }
  }
  return { id: quote.accessory.value.id, manage, download, attachmentText };
}

async function verifyImportedAttachmentSharing(origin, adminHeaders, cookie, attachment) {
  const { id, manage, download, attachmentText } = attachment;
  const filename = "original-quote.txt";
  const docPath = `/jetpack/client?document=${id}`;
  const filesPath = `/jetpack/client/files?document=${id}`;
  const clientHeaders = { cookie };
  const fileId = new URL(download).pathname.split("/").at(-1);
  assert.equal((await request(origin, manage, { headers: clientHeaders })).status, 403);
  assert.equal((await request(origin, download, { headers: clientHeaders })).status, 404);
  assert.doesNotMatch(
    await (await request(origin, docPath, { headers: clientHeaders })).text(),
    /View attachments for Migrated WordPress quote/,
  );

  const staff = await request(origin, manage, { headers: adminHeaders });
  assert.equal(staff.status, 200);
  const initial = await staff.text();
  const csrf = initial.match(/name="csrf" value="([^"]+)"/)?.[1];
  const revision = initial.match(/name="revision" value="([^"]+)"/)?.[1];
  assert.ok(csrf && revision);
  const session = staff.headers
    .getSetCookie()
    .map((line) => line.split(";", 1)[0])
    .join("; ");
  const headers = { Cookie: [adminHeaders.Cookie, session].filter(Boolean).join("; "), origin };
  function toggle(visibility, currentRevision, token = csrf) {
    return request(origin, manage, {
      method: "POST",
      headers,
      body: new URLSearchParams({ csrf: token, id: fileId, revision: currentRevision, visibility }),
    });
  }
  assert.equal((await toggle("share", revision, "wrong")).status, 403);
  assert.equal((await toggle("share", revision)).status, 303);
  assert.equal((await toggle("share", revision)).status, 409);
  const document = await request(origin, docPath, { headers: clientHeaders });
  assert.equal(document.status, 200);
  assert.ok((await document.text()).includes(`href="${filesPath}"`));
  const files = await request(origin, filesPath, { headers: clientHeaders });
  assert.equal(files.status, 200);
  assert.ok((await files.text()).includes(`Download ${filename}`));
  const clientDownload = await request(origin, download, { headers: clientHeaders });
  assert.equal(clientDownload.status, 200);
  assert.equal(clientDownload.headers.get("Cache-Control"), "private, no-store");
  assert.equal(clientDownload.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(await clientDownload.text(), attachmentText);
  assert.equal((await request(origin, download)).status, 404);

  const browserSession = process.env.JETPACK_SMOKE_BROWSER_SESSION;
  if (browserSession) {
    const browser = (...args) =>
      execFileSync("agent-browser", ["--session", browserSession, ...args], {
        stdio: ["ignore", "pipe", "inherit"],
        encoding: "utf8",
        timeout: 45_000,
      });
    try {
      for (const pair of cookie.split("; ")) {
        const separator = pair.indexOf("=");
        browser(
          "cookies",
          "set",
          pair.slice(0, separator),
          pair.slice(separator + 1),
          "--url",
          origin,
          "--http-only",
        );
      }
      browser("open", new URL(docPath, origin).href);
      browser(
        "find",
        "role",
        "link",
        "click",
        "--name",
        "View attachments for Migrated WordPress quote",
      );
      browser("wait", "--text", `Download ${filename}`);
      assert.match(browser("snapshot", "-i"), /link "Download original-quote\.txt"/);
      console.log(
        "Agent-browser verified that a signed-in client can find a shared WordPress attachment.",
      );
    } finally {
      browser("close");
    }
  }

  const shared = await (await request(origin, manage, { headers })).text();
  const sharedRevision = shared.match(/name="revision" value="([^"]+)"/)?.[1];
  assert.ok(sharedRevision);
  assert.equal((await toggle("hide", sharedRevision)).status, 303);
  assert.equal((await request(origin, download, { headers: clientHeaders })).status, 404);
  assert.doesNotMatch(
    await (await request(origin, docPath, { headers: clientHeaders })).text(),
    /View attachments for Migrated WordPress quote/,
  );
  assert.equal((await request(origin, download, { headers })).status, 200);
}

async function verifyPortalPdf(origin, adminHeaders, contactId, importedAttachment) {
  const crmAdmin = "/_emdash/api/plugins/emdashjetpack-crm/admin";
  const admin = (action) => postJson(origin, crmAdmin, action, { headers: adminHeaders });
  const contact = await admin({
    page: "/contacts",
    type: "block_action",
    action_id: "open",
    value: { id: contactId },
  });
  const linked = await admin({
    page: "/contacts",
    type: "block_action",
    action_id: "portal-link",
    value: crmActionValue(contact, "portal-link"),
  });
  assert.equal(linked.toast?.type, "success");

  const draft = await admin({
    page: "/quotes",
    type: "form_submit",
    action_id: "billing-create:quote::",
    values: {
      title: "Portable PDF quote",
      issuer: "Starter Smoke",
      currency: "NGN",
      contactEmail: leadEmail,
    },
  });
  const addItem = draft.blocks.find((item) => item.submit?.label === "Add line item");
  assert.ok(addItem);
  const ready = await admin({
    page: "/quotes",
    type: "form_submit",
    action_id: addItem.submit.action_id,
    values: { description: "Service", quantity: "1", price: "10.00", tax: "" },
  });
  const selection = crmActionValue(ready, "billing-issue");
  const staffLink = ready.blocks
    .flatMap((block) => block.elements ?? [])
    .find((element) => element.type === "link" && element.label === "Download PDF");
  const staffPath = `/_emdash/admin/jetpack-crm/documents/${selection.id}.pdf`;
  assert.equal(staffLink?.target?.url, new URL(staffPath, origin).href);
  const staffDraft = await request(origin, staffLink.target.url, { headers: adminHeaders });
  assert.equal(staffDraft.status, 200);
  assert.equal(staffDraft.headers.get("Content-Type"), "application/pdf");
  assert.equal(staffDraft.headers.get("Cache-Control"), "private, no-store");
  assert.equal(
    staffDraft.headers.get("Content-Disposition"),
    `attachment; filename="DRAFT-QUO-${selection.id.toUpperCase()}.pdf"`,
  );
  assert.equal(
    Buffer.from(await staffDraft.arrayBuffer())
      .subarray(0, 8)
      .toString(),
    "%PDF-1.7",
  );
  const anonymousStaffPdf = await request(origin, staffPath);
  assert.equal(anonymousStaffPdf.status, 302);
  assert.equal(anonymousStaffPdf.headers.get("Content-Disposition"), null);
  const issued = await admin({
    page: "/quotes",
    type: "block_action",
    action_id: "billing-issue",
    value: selection,
  });
  assert.equal(issued.toast?.type, "success");

  const settings = await request(origin, "/_emdash/api/admin/plugins/emdashjetpack-crm/settings", {
    method: "PUT",
    headers: { ...adminHeaders, origin, "Content-Type": "application/json" },
    body: JSON.stringify({
      values: {
        invoicePaymentPortalUrl: `${origin}/jetpack/client`,
        clientAttachmentAlertEmail: attachmentAlertEmail,
        staffAttachmentEmailSubject: "Staff alert: {{attachment_action}}",
        staffAttachmentEmailBody: "{{client_email}} {{attachment_action}} {{attachment_filename}}.",
        notifyClientsAboutAttachments: true,
        clientAttachmentEmailSubject: "Billing {{document_type}} attachment {{attachment_action}}",
        clientAttachmentEmailBody: "Please review your {{document_type}}.",
        quoteEmailSubject: "Your {{document_type}} from {{business_name}}",
        quoteEmailBody: "Your quote is ready to review.",
      },
    }),
  });
  assert.equal(settings.status, 200);
  const delivered = await verifyPortalDelivery(
    origin,
    admin,
    adminHeaders,
    issued,
    selection.id,
    "quote",
  );
  const landing = await request(origin, delivered);
  assert.equal(landing.status, 200);
  assert.equal(landing.headers.get("Cache-Control"), "private, no-store");
  const signedOut = await landing.text();
  assert.doesNotMatch(signedOut, /Portable PDF quote/);
  assert.match(signedOut, /Sign in/);
  const startSignIn = await request(origin, `${delivered}&signIn=1`);
  assert.equal(startSignIn.status, 303);
  const returnCookie = startSignIn.headers
    .getSetCookie()
    .find((line) => line.startsWith("jetpack-crm-return="))
    ?.split(";", 1)[0];
  assert.ok(returnCookie, "The portal should preserve the document through sign-in");

  await postJson(
    origin,
    "/_emdash/api/auth/magic-link/send",
    { email: leadEmail },
    {
      headers: { "X-EmDash-Request": "1" },
    },
  );
  const token = await waitFor(async () => {
    const response = await request(origin, "/_emdash/api/dev/emails", { headers: adminHeaders });
    assert.equal(response.status, 200);
    const out = await response.json();
    const message = out.data.items.find(
      ({ message }) =>
        message.to === leadEmail && message.text?.includes("/_emdash/api/auth/magic-link/verify?"),
    )?.message;
    const link = message?.text.match(
      /https?:\/\/[^\s<>]+\/_emdash\/api\/auth\/magic-link\/verify\?[^\s<>]+/,
    )?.[0];
    return link && new URL(link).searchParams.get("token");
  }, "the client portal sign-in email");
  const signIn = await request(origin, "/_emdash/api/auth/magic-link/verify", {
    method: "POST",
    headers: { origin, "Content-Type": "application/json", "X-EmDash-Request": "1" },
    body: JSON.stringify({ token }),
  });
  assert.equal(signIn.status, 200);
  const cookie = signIn.headers
    .getSetCookie()
    .map((line) => line.split(";", 1)[0])
    .join("; ");
  assert.ok(cookie, "The subscriber did not get a session");
  await verifyImportedAttachmentSharing(origin, adminHeaders, cookie, importedAttachment);
  const returnToQuote = await request(origin, "/_emdash/admin", {
    headers: { cookie: `${cookie}; ${returnCookie}` },
  });
  assert.equal(returnToQuote.status, 303);
  assert.equal(new URL(returnToQuote.headers.get("Location"), origin).href, delivered);
  const denied = await request(origin, staffPath, { headers: { cookie } });
  assert.equal(denied.status, 403, "Subscribers cannot use the staff download route");
  assert.equal(denied.headers.get("Content-Disposition"), null);
  const page = await request(origin, `/jetpack/client?document=${selection.id}`, {
    headers: { cookie },
  });
  const path = `/jetpack/client/documents/${selection.id}.pdf`;
  assert.match(await page.text(), new RegExp(path.replaceAll(".", String.raw`\.`)));
  const pdf = await request(origin, path, { headers: { cookie } });
  assert.equal(pdf.status, 200, "Authenticated PDF download failed in the generated starter");
  assert.equal(pdf.headers.get("Content-Type"), "application/pdf");
  assert.equal(pdf.headers.get("Cache-Control"), "private, no-store");
  assert.equal(
    pdf.headers.get("Content-Disposition"),
    `attachment; filename="QUO-${selection.id.toUpperCase()}.pdf"`,
  );
  assert.equal(
    Buffer.from(await pdf.arrayBuffer())
      .subarray(0, 8)
      .toString(),
    "%PDF-1.7",
  );
  await verifyFileSharing(origin, adminHeaders, cookie, issued, {
    document: selection.id,
    title: "Additional quote terms",
    size: 64,
    browserUpload: true,
  });
  await verifyClientAttachmentAlerts(origin, adminHeaders, delivered, "quote", [
    "shared",
    "replaced",
    "shared",
    "removed",
  ]);
  assert.doesNotMatch(
    await (await request(origin, delivered, { headers: { cookie } })).text(),
    /View attachments for Portable PDF quote/,
  );
  await verifyClientFileUpload(origin, adminHeaders, cookie, {
    document: selection.id,
    browserUpload: true,
  });
  await verifyAttachmentAlerts(origin, adminHeaders, cookie, selection.id, [
    ["uploaded", "signed.txt"],
    ["replaced", "corrected-client-file.txt"],
    ["removed", "corrected-client-file.txt"],
  ]);
  const personalFiles = await verifyFileSharing(origin, adminHeaders, cookie, contact, {
    title: "Personal welcome packet",
    size: 1024 * 1024,
  });
  await personalFiles.toggle("hide");
  assert.equal(
    (await request(origin, personalFiles.download, { headers: { cookie } })).status,
    404,
  );

  await verifyPortalPayment(origin, admin, adminHeaders, cookie);
  await verifyCompanyPortal(origin, admin, crmActionValue, adminHeaders, cookie, contactId, path);
}

async function verifyPortalDelivery(origin, admin, adminHeaders, documentPage, id, kind) {
  const page = kind === "quote" ? "/quotes" : "/invoices";
  const button = documentPage.blocks
    .flatMap((block) => block.elements ?? [])
    .find((item) => item.action_id === "billing-delivery");
  assert.ok(button, "The issued document should offer a portal delivery action");
  const delivery = await admin({
    page,
    type: "block_action",
    action_id: button.action_id,
    value: button.value,
  });
  const link = new URL(`/jetpack/client?document=${id}`, origin).href;
  const expected =
    kind === "quote"
      ? {
          subject: "Your quote from Starter Smoke",
          text: `Your quote is ready to review.

${link}`,
        }
      : {
          subject: "Your company invoice",
          text: `${link}

Sign in to review your invoice.`,
        };
  const subject = delivery.blocks
    .flatMap((block) => block.fields ?? [])
    .find((field) => field.label === "Subject");
  assert.equal(subject?.value, expected.subject);
  assert.ok(delivery.blocks.some((block) => block.type === "code" && block.code === expected.text));
  const form = delivery.blocks.find((block) => block.submit?.label === "Send portal link");
  const send = delivery.blocks
    .flatMap((block) => block.elements ?? [])
    .find((item) => item.label === "Send portal link");
  const action = form
    ? {
        page,
        type: "form_submit",
        action_id: form.submit.action_id,
        values: { recipient: leadEmail },
      }
    : { page, type: "block_action", action_id: send?.action_id };
  assert.ok(action.action_id);
  assert.equal((await admin(action)).toast?.message, "Portal link sent.");
  assert.equal((await admin(action)).toast?.message, "This portal link was already sent.");
  const messages = await waitFor(async () => {
    const response = await request(origin, "/_emdash/api/dev/emails", { headers: adminHeaders });
    assert.equal(response.status, 200);
    const { data } = await response.json();
    const sent = data.items
      .map(({ message }) => message)
      .filter((message) => message.to === leadEmail && message.text?.includes(link));
    return sent.length && sent;
  }, `the emailed ${kind} link`);
  assert.equal(messages.length, 1, "Replaying the same send must not send another email");
  assert.equal(messages[0].subject, expected.subject);
  assert.equal(messages[0].text, expected.text);
  assert.ok(!messages[0].html);
  assert.equal(messages[0].attachments?.length ?? 0, 0);
  return link;
}

async function verifyCompanyPortal(
  origin,
  admin,
  button,
  adminHeaders,
  cookie,
  contactId,
  personalPdf,
) {
  const headers = { cookie };
  const companyPage = "/jetpack/client?scope=company";
  const ids = [];
  for (const name of ["Starter Alpha", "Starter Beta"]) {
    const created = await admin({
      page: "/companies",
      type: "form_submit",
      action_id: "company-create",
      values: { name },
    });
    assert.equal(created.toast?.type, "success");
    ids.push(button(created, "billing-list").companyId);
  }
  const [alpha, beta] = ids;
  const draft = await admin({
    page: "/invoices",
    type: "form_submit",
    action_id: `billing-create:invoice::${alpha}`,
    values: { title: "Portable company invoice", issuer: "Starter Smoke", currency: "USD" },
  });
  const addItem = draft.blocks.find((block) => block.submit?.label === "Add line item");
  assert.ok(addItem);
  const ready = await admin({
    page: "/invoices",
    type: "form_submit",
    action_id: addItem.submit.action_id,
    values: { description: "Company service", quantity: "1", price: "15", tax: "" },
  });
  const selection = button(ready, "billing-issue");
  const issued = await admin({
    page: "/invoices",
    type: "block_action",
    action_id: "billing-issue",
    value: selection,
  });
  assert.equal(issued.toast?.type, "success");
  const companyPdf = `/jetpack/client/documents/${selection.id}.pdf`;
  assert.equal((await request(origin, companyPdf, { headers })).status, 404);
  assert.equal((await request(origin, companyPortalPage(alpha), { headers })).status, 404);

  async function changeAccess(action_id, companyId) {
    const picker = await admin({
      page: "/contacts",
      type: "block_action",
      action_id: "portal-company-picker",
      value: { id: contactId },
    });
    const selected = picker.blocks.find(
      (block) =>
        block.accessory?.action_id === action_id && block.accessory?.value?.companyId === companyId,
    )?.accessory;
    assert.ok(selected, `Missing action ${action_id} for company`);
    const changed = await admin({
      page: "/contacts",
      type: "block_action",
      action_id,
      value: selected.value,
    });
    assert.equal(changed.toast?.type, "success");
  }
  for (const id of ids) {
    await changeAccess("portal-company-link", id);
  }
  const deliveredInvoice = await verifyPortalDelivery(
    origin,
    admin,
    adminHeaders,
    issued,
    selection.id,
    "invoice",
  );
  assert.equal((await request(origin, deliveredInvoice, { headers })).status, 200);
  const invoiceAttachment = await verifyFileSharing(origin, adminHeaders, cookie, issued, {
    document: selection.id,
    title: "Company invoice receipt",
    size: 64,
  });
  await verifyClientAttachmentAlerts(origin, adminHeaders, deliveredInvoice, "invoice", ["shared"]);
  const companies = await request(origin, companyPage, { headers });
  assert.equal(companies.status, 200);
  const companiesHtml = await companies.text();
  assert.match(companiesHtml, /Starter Alpha/);
  assert.match(companiesHtml, /Starter Beta/);
  const invoices = await request(origin, companyPortalPage(alpha), { headers });
  assert.equal(invoices.status, 200);
  assert.match(await invoices.text(), /Portable company invoice/);
  const individual = await request(origin, "/jetpack/client", { headers });
  assert.doesNotMatch(await individual.text(), /Portable company invoice/);
  const invoice = await request(origin, companyPdf, { headers });
  assert.equal(invoice.status, 200);
  assert.equal(invoice.headers.get("Content-Type"), "application/pdf");
  assert.equal(invoice.headers.get("Cache-Control"), "private, no-store");
  assert.equal(
    Buffer.from(await invoice.arrayBuffer())
      .subarray(0, 8)
      .toString(),
    "%PDF-1.7",
  );

  const company = await admin({
    page: "/companies",
    type: "block_action",
    action_id: "company-open",
    value: { id: alpha },
  });
  const companyFile = await verifyFileSharing(origin, adminHeaders, cookie, company, {
    company: alpha,
    title: "Alpha project brief",
    size: 64,
  });
  assert.doesNotMatch(
    await (await request(origin, "/jetpack/client/files", { headers })).text(),
    /Alpha project brief/,
  );
  assert.doesNotMatch(
    await (await request(origin, `/jetpack/client/files?company=${beta}`, { headers })).text(),
    /Alpha project brief/,
  );

  const uploaded = await verifyClientFileUpload(origin, adminHeaders, cookie, { company: alpha });
  const invoiceUpload = await verifyClientFileUpload(origin, adminHeaders, cookie, {
    document: selection.id,
  });
  await verifyAttachmentAlerts(origin, adminHeaders, cookie, selection.id, [
    ["uploaded", "signed.txt"],
  ]);
  await changeAccess("portal-company-unlink", alpha);
  assert.equal((await request(origin, deliveredInvoice, { headers })).status, 404);
  assert.equal((await request(origin, invoiceAttachment.download, { headers })).status, 404);
  assert.equal((await uploaded.submit()).status, 404);
  assert.equal((await request(origin, uploaded.download, { headers })).status, 404);
  assert.equal((await invoiceUpload.submit()).status, 404);
  assert.equal((await request(origin, invoiceUpload.download, { headers })).status, 404);
  assert.equal((await request(origin, companyFile.download, { headers })).status, 404);
  assert.equal(
    (await request(origin, `/jetpack/client/files?company=${alpha}`, { headers })).status,
    404,
  );
  assert.equal((await request(origin, companyPdf, { headers })).status, 404);
  assert.equal((await request(origin, companyPortalPage(alpha), { headers })).status, 404);
  assert.equal((await request(origin, companyPortalPage(beta), { headers })).status, 200);
  assert.equal((await request(origin, personalPdf, { headers })).status, 200);
}

async function verifyFileSharing(
  origin,
  adminHeaders,
  cookie,
  adminPage,
  { company, document, title, size, browserUpload },
) {
  const target = adminPage.blocks
    .flatMap((block) => block.elements ?? [])
    .find(
      (element) =>
        element.type === "link" && element.label === (document ? "Manage attachments" : "Files"),
    )?.target?.url;
  assert.ok(target, "The CRM record should link to the staff files page");
  const path = new URL(target).pathname + new URL(target).search;
  const portalPath = document
    ? `/jetpack/client/files?document=${document}`
    : company
      ? `/jetpack/client/files?company=${company}`
      : "/jetpack/client/files";
  const clientHeaders = { cookie };
  assert.equal((await request(origin, path, { headers: clientHeaders })).status, 403);
  const staff = await request(origin, path, { headers: adminHeaders });
  assert.equal(staff.status, 200);
  assert.equal(staff.headers.get("Referrer-Policy"), "same-origin");
  const html = await staff.text();
  assert.match(html, document ? /Upload an attachment/ : /Upload a file/);
  const csrf = html.match(/name="csrf" value="([^"]+)"/)?.[1];
  assert.ok(csrf);
  const session = staff.headers
    .getSetCookie()
    .map((line) => line.split(";", 1)[0])
    .join("; ");
  const headers = { Cookie: [adminHeaders.Cookie, session].filter(Boolean).join("; "), origin };
  const bytes = Buffer.from(Array.from({ length: size }, (_, index) => index % 251));
  const filename = "Client café.bin";
  function upload(token, file = bytes) {
    const form = new FormData();
    form.set("csrf", token);
    form.set("title", title);
    form.set("description", "A document shared by the CRM team.");
    form.set("file", new Blob([file]), filename);
    return request(origin, path, { method: "POST", headers, body: form });
  }
  assert.equal((await upload("wrong", Buffer.from("blocked"))).status, 403);
  if (size === 1024 * 1024) {
    assert.equal((await upload(csrf, Buffer.alloc(size + 1))).status, 400);
  }
  const browserSession = browserUpload && process.env.JETPACK_SMOKE_BROWSER_SESSION;
  if (browserSession) {
    const browser = (...args) =>
      execFileSync("agent-browser", ["--session", browserSession, ...args], {
        stdio: ["ignore", "pipe", "inherit"],
        encoding: "utf8",
        timeout: 45_000,
      });
    const fixture = join(scratch, filename);
    writeFileSync(fixture, bytes);
    const signIn = new URL("/_emdash/api/auth/dev-bypass", origin);
    signIn.searchParams.set("redirect", path);
    try {
      browser("open", signIn.href);
      browser("set", "viewport", "1280", "800");
      browser("wait", "--text", "Upload an attachment");
      assert.match(browser("snapshot", "-i"), /Upload attachment/);
      browser("upload", "#crm-file", fixture);
      assert.equal(browser("eval", 'document.querySelector("#crm-file").files.length').trim(), "1");
      browser("find", "label", "Display title (optional)", "fill", title);
      browser("find", "role", "button", "click", "--name", "Upload attachment");
      browser("wait", "--text", "Attachment uploaded.");
      assert.ok(browser("snapshot", "-i").includes(`Download ${title}`));
      console.log("Agent-browser verified uploading an attachment to an EmDash quote.");
    } catch (error) {
      throw new Error(`Quote attachment upload in the browser failed.\n${browser("snapshot")}`, {
        cause: error,
      });
    } finally {
      browser("close");
    }
  } else {
    assert.equal((await upload(csrf)).status, 303);
  }
  const saved = await (await request(origin, path, { headers })).text();
  const download = saved.match(/href="(\/jetpack\/client\/files\/[a-f0-9]{32})"/)?.[1];
  assert.ok(download, "The upload should produce an authenticated download");
  assert.match(saved, /Private to staff/);
  assert.equal((await request(origin, download, { headers: clientHeaders })).status, 404);
  assert.equal((await request(origin, download)).status, 404);
  assert.doesNotMatch(
    await (await request(origin, portalPath, { headers: clientHeaders })).text(),
    new RegExp(title),
  );
  const staffFile = await request(origin, download, { headers });
  assert.equal(staffFile.status, 200);
  assert.deepEqual(Buffer.from(await staffFile.arrayBuffer()), bytes);

  async function currentRevision() {
    const page = await (await request(origin, path, { headers })).text();
    const revision = page.match(/name="revision" value="([^"]+)"/)?.[1];
    assert.ok(revision);
    return revision;
  }
  const id = download.split("/").at(-1);
  async function toggle(visibility) {
    const revision = await currentRevision();
    const body = new URLSearchParams({ csrf, id, revision, visibility });
    const response = await request(origin, path, { method: "POST", headers, body });
    assert.equal(response.status, 303);
  }
  await toggle("share");
  const portal = await request(origin, portalPath, { headers: clientHeaders });
  assert.equal(portal.status, 200);
  const portalHtml = await portal.text();
  assert.match(portalHtml, new RegExp(title));
  if (document) {
    assert.doesNotMatch(portalHtml, /Upload an attachment/);
    const detail = await request(origin, `/jetpack/client?document=${document}`, {
      headers: clientHeaders,
    });
    assert.ok((await detail.text()).includes(`href="${portalPath}"`));
  }
  const file = await request(origin, download, { headers: clientHeaders });
  assert.equal(file.status, 200);
  assert.equal(file.headers.get("Content-Type"), "application/octet-stream");
  assert.equal(file.headers.get("Cache-Control"), "private, no-store");
  assert.equal(file.headers.get("X-Content-Type-Options"), "nosniff");
  assert.match(file.headers.get("Content-Disposition"), /Client%20caf%C3%A9\.bin$/);
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);
  const direct = await request(origin, "/_emdash/api/plugins/emdashjetpack-crm/files", {
    method: "POST",
    headers: {
      ...clientHeaders,
      origin,
      "Content-Type": "application/json",
      "X-EmDash-Request": "1",
    },
    body: JSON.stringify({ operation: "download", id: download.split("/").at(-1) }),
  });
  assert.equal(direct.status, 403);
  if (browserUpload) {
    await verifyDocumentAttachmentEdits(origin, {
      path,
      portalPath,
      download,
      id,
      csrf,
      title,
      browserSession,
      headers,
      clientHeaders,
      toggle,
      currentRevision,
    });
  }
  return { download, toggle };
}

async function verifyDocumentAttachmentEdits(
  origin,
  {
    path,
    portalPath,
    download,
    id,
    csrf,
    title,
    browserSession,
    headers,
    clientHeaders,
    toggle,
    currentRevision,
  },
) {
  const filename = "revised-terms.txt";
  const content = "Revised quote terms";
  const revision = await currentRevision();
  const body = new FormData();
  body.set("csrf", csrf);
  body.set("id", id);
  body.set("revision", revision);
  body.set("title", title);
  body.set("description", "");
  body.set("file", new Blob([content]), filename);
  const browser =
    browserSession &&
    ((...args) =>
      execFileSync("agent-browser", ["--session", browserSession, ...args], {
        stdio: ["ignore", "pipe", "inherit"],
        encoding: "utf8",
        timeout: 45_000,
      }));
  const controls = `Replace or remove ${title}`;
  try {
    if (browser) {
      const signIn = new URL("/_emdash/api/auth/dev-bypass", origin);
      signIn.searchParams.set("redirect", path);
      browser("open", signIn.href);
      browser("wait", "--text", controls);
      browser("find", "text", controls, "click", "--exact");
      const fixture = join(scratch, filename);
      writeFileSync(fixture, content);
      browser("upload", `#replacement-${id}`, fixture);
      browser("find", "role", "button", "click", "--name", "Replace attachment", "--exact");
      browser("wait", "--text", "Attachment replaced. The new file is private.");
    } else {
      assert.equal((await request(origin, path, { method: "POST", headers, body })).status, 303);
    }
    const staffPage = await (await request(origin, path, { headers })).text();
    const replacement = staffPage.match(
      /href="(\/jetpack\/client\/files\/[a-f0-9]{32}\?v=[a-f0-9]{32})"/,
    )?.[1];
    assert.ok(replacement, "A replacement should have a new download URL");
    assert.equal((await request(origin, download, { headers })).status, 404);
    assert.equal((await request(origin, download, { headers: clientHeaders })).status, 404);
    assert.equal((await request(origin, replacement, { headers: clientHeaders })).status, 404);

    await toggle("share");
    const clientPage = await (await request(origin, portalPath, { headers: clientHeaders })).text();
    assert.ok(clientPage.includes(`href="${replacement}"`));
    const file = await request(origin, replacement, { headers: clientHeaders });
    assert.equal(file.status, 200);
    assert.equal(await file.text(), content);

    if (browser) {
      browser("open", new URL(path, origin).href);
      browser("wait", "--text", controls);
      browser("find", "text", controls, "click", "--exact");
      browser("find", "role", "button", "click", "--name", "Remove attachment", "--exact");
      browser("wait", "--text", "Attachment removed.");
      console.log("Agent-browser verified replacing and removing a shared quote attachment.");
    } else {
      const remove = new URLSearchParams({
        csrf,
        id,
        revision: await currentRevision(),
        remove: "1",
      });
      assert.equal(
        (await request(origin, path, { method: "POST", headers, body: remove })).status,
        303,
      );
    }
    assert.equal((await request(origin, replacement, { headers })).status, 404);
    assert.equal((await request(origin, replacement, { headers: clientHeaders })).status, 404);
  } finally {
    if (browser) {
      browser("close");
    }
  }
}

async function verifyClientAttachmentAlerts(origin, adminHeaders, link, kind, actions) {
  const response = await request(origin, "/_emdash/api/dev/emails", { headers: adminHeaders });
  assert.equal(response.status, 200);
  const { data } = await response.json();
  const prefix = `Billing ${kind} attachment `;
  const messages = data.items
    .map(({ message }) => message)
    .filter(
      ({ subject, to, text }) =>
        to === leadEmail && subject.startsWith(prefix) && text?.endsWith(link),
    );
  assert.deepEqual(
    messages.map(({ subject }) => subject).sort(),
    actions.map((action) => `${prefix}${action}`).sort(),
  );
  for (const message of messages) {
    assert.equal(message.attachments?.length ?? 0, 0);
    assert.equal(message.text, `Please review your ${kind}.\n\n${link}`);
  }
}

async function verifyAttachmentAlerts(origin, adminHeaders, cookie, document, expected) {
  const link = new URL(`/_emdash/admin/jetpack-crm/files?document=${document}`, origin).href;
  const messages = await waitFor(async () => {
    const response = await request(origin, "/_emdash/api/dev/emails", { headers: adminHeaders });
    assert.equal(response.status, 200);
    const { data } = await response.json();
    const alerts = data.items
      .map(({ message }) => message)
      .filter((message) => message.to === attachmentAlertEmail && message.text?.includes(link));
    return alerts.length >= expected.length && alerts;
  }, "staff attachment alerts");
  assert.equal(messages.length, expected.length);
  for (const [action, filename] of expected) {
    const email = messages.find((message) => message.subject === `Staff alert: ${action}`);
    assert.equal(email?.text, `${leadEmail} ${action} ${filename}.\n\n${link}`);
    assert.equal(email.attachments?.length ?? 0, 0);
  }
  assert.equal((await request(origin, link, { headers: adminHeaders })).status, 200);
  assert.equal((await request(origin, link, { headers: { cookie } })).status, 403);
  assert.equal((await request(origin, link)).status, 302);
}

async function verifyClientFileUpload(
  origin,
  adminHeaders,
  cookie,
  { company, document, browserUpload },
) {
  const scope = new URLSearchParams(document ? { document } : { company });
  const sharedPath = `/jetpack/client/files?${scope}`;
  const path = `${sharedPath}&view=uploads`;
  const documentPath = `/jetpack/client?document=${document}`;
  const settingsPath = "/_emdash/api/admin/plugins/emdashjetpack-crm/settings";
  async function allowUploads(enabled) {
    const response = await request(origin, settingsPath, {
      method: "PUT",
      headers: { ...adminHeaders, origin, "Content-Type": "application/json" },
      body: JSON.stringify({ values: { clientPortalUploads: enabled } }),
    });
    assert.equal(response.status, 200);
  }

  await allowUploads(false);
  const disabled = await request(origin, path, { headers: { cookie } });
  assert.equal(disabled.status, 200);
  assert.doesNotMatch(await disabled.text(), /Send file/);
  await allowUploads(true);
  const page = await request(origin, path, { headers: { cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Send file/);
  if (document) {
    const detail = await request(origin, documentPath, { headers: { cookie } });
    assert.ok((await detail.text()).includes(`href="${sharedPath}"`));
  }
  const csrf = html.match(/name="csrf" value="([^"]+)"/)?.[1];
  assert.ok(csrf);
  const session = page.headers
    .getSetCookie()
    .map((line) => line.split(";", 1)[0])
    .join("; ");
  const headers = { cookie: [cookie, session].filter(Boolean).join("; "), origin };
  const bytes = "Portable client submission — signed.";
  const title = document ? "Signed billing attachment" : "Signed client attachment";
  function submit(token = csrf) {
    const form = new FormData();
    form.set("csrf", token);
    form.set("title", title);
    form.set("description", "");
    form.set("file", new Blob([bytes]), "signed.txt");
    return request(origin, path, { method: "POST", headers, body: form });
  }
  assert.equal((await submit("wrong")).status, 403);
  const savedPath = `${path}&saved=1`;
  const browserSession = browserUpload && process.env.JETPACK_SMOKE_BROWSER_SESSION;
  const browser = browserSession
    ? (...args) =>
        execFileSync("agent-browser", ["--session", browserSession, ...args], {
          stdio: ["ignore", "pipe", "inherit"],
          encoding: "utf8",
          timeout: 45_000,
        })
    : undefined;
  function openClientPage(page) {
    for (const pair of cookie.split("; ")) {
      const separator = pair.indexOf("=");
      browser(
        "cookies",
        "set",
        pair.slice(0, separator),
        pair.slice(separator + 1),
        "--url",
        origin,
        "--http-only",
      );
    }
    browser("open", new URL(page, origin).href);
  }
  if (browser) {
    try {
      openClientPage(documentPath);
      browser("wait", "--text", "View attachments for Portable PDF quote");
      browser("find", "role", "link", "click", "--name", "View attachments for Portable PDF quote");
      browser("find", "role", "link", "click", "--name", "Your uploads", "--exact");
      browser("wait", "--text", "Send file");
      const fixture = join(scratch, "signed.txt");
      writeFileSync(fixture, bytes);
      browser("upload", "#crm-file", fixture);
      browser("find", "label", "Display title (optional)", "fill", title);
      browser("find", "role", "button", "click", "--name", "Send file", "--exact");
      browser("wait", "--text", "File sent to the CRM team.");
      assert.ok(browser("snapshot", "-i").includes(`Download ${title}`));
      console.log(
        "Agent-browser verified a signed-in client submitting a supporting file to a quote.",
      );
    } finally {
      browser("close");
    }
  } else {
    const sent = await submit();
    assert.equal(sent.status, 303);
    assert.equal(sent.headers.get("Location"), savedPath);
  }
  const uploaded = await request(origin, savedPath, { headers });
  assert.equal(uploaded.status, 200);
  const uploads = await uploaded.text();
  assert.match(uploads, /File sent to the CRM team/);
  assert.match(uploads, new RegExp(title));
  const download = uploads.match(/href="(\/jetpack\/client\/files\/[a-f0-9]{32})"/)?.[1];
  assert.ok(download);
  const clientFile = await request(origin, download, { headers });
  assert.equal(clientFile.status, 200);
  assert.equal(clientFile.headers.get("Cache-Control"), "private, no-store");
  assert.equal(await clientFile.text(), bytes);
  assert.doesNotMatch(
    await (await request(origin, sharedPath, { headers })).text(),
    new RegExp(title),
  );
  assert.doesNotMatch(
    await (await request(origin, "/jetpack/client/files?view=uploads", { headers })).text(),
    new RegExp(title),
  );
  const staff = await request(origin, `/_emdash/admin/jetpack-crm/files?${scope}`, {
    headers: adminHeaders,
  });
  assert.equal(staff.status, 200);
  assert.match(await staff.text(), /Submitted by lead@example\.test/);

  await allowUploads(false);
  assert.equal((await submit()).status, 403);
  assert.equal((await request(origin, download, { headers })).status, 200);
  assert.doesNotMatch(await (await request(origin, path, { headers })).text(), /Send file/);
  await allowUploads(true);
  if (browserUpload) {
    await verifyClientUploadEdits(origin, {
      path,
      headers,
      adminHeaders,
      csrf,
      download,
      title,
      allowUploads,
      browser,
      openClientPage,
    });
  }
  return { download, submit };
}

async function verifyClientUploadEdits(
  origin,
  { path, headers, adminHeaders, csrf, download, title, allowUploads, browser, openClientPage },
) {
  const id = download.split("/").at(-1);
  const filename = "corrected-client-file.txt";
  const content = "Corrected supporting file";
  const listUploads = async () => (await request(origin, path, { headers })).text();
  try {
    if (browser) {
      openClientPage(path);
      browser("find", "text", `Replace or remove ${title}`, "click", "--exact");
      const fixture = join(scratch, filename);
      writeFileSync(fixture, content);
      browser("upload", `#replacement-${id}`, fixture);
      browser("find", "role", "button", "click", "--name", "Replace attachment", "--exact");
      browser("wait", "--text", "Attachment replaced. The new file is private.");
    } else {
      const body = new FormData();
      body.set("csrf", csrf);
      body.set("id", id);
      body.set("revision", clientUploadRevision(await listUploads()));
      body.set("title", title);
      body.set("description", "");
      body.set("file", new Blob([content]), filename);
      assert.equal((await request(origin, path, { method: "POST", headers, body })).status, 303);
    }
    const replacement = (await listUploads()).match(
      /href="(\/jetpack\/client\/files\/[a-f0-9]{32}\?v=[a-f0-9]{32})"/,
    )?.[1];
    assert.ok(replacement, "A client replacement should have a new download URL");
    assert.equal((await request(origin, download, { headers })).status, 404);
    assert.equal((await request(origin, download, { headers: adminHeaders })).status, 404);
    const file = await request(origin, replacement, { headers });
    assert.equal(file.status, 200);
    assert.equal(await file.text(), content);

    await allowUploads(false);
    const disabled = await listUploads();
    assert.doesNotMatch(disabled, /Replace attachment/);
    if (browser) {
      browser("open", new URL(path, origin).href);
      browser("find", "text", `Remove ${title}`, "click", "--exact");
      browser("find", "role", "button", "click", "--name", "Remove attachment", "--exact");
      browser("wait", "--text", "Attachment removed.");
      console.log("Agent-browser verified a client replacing and removing their own quote upload.");
    } else {
      const body = new URLSearchParams({
        csrf,
        id,
        revision: clientUploadRevision(disabled),
        remove: "1",
      });
      assert.equal((await request(origin, path, { method: "POST", headers, body })).status, 303);
    }
    assert.equal((await request(origin, replacement, { headers })).status, 404);
    assert.equal((await request(origin, replacement, { headers: adminHeaders })).status, 404);
  } finally {
    if (browser) {
      browser("close");
    }
  }
}

async function verifyPortalPayment(origin, admin, adminHeaders, cookie) {
  const draft = await admin({
    page: "/invoices",
    type: "form_submit",
    action_id: "billing-create:invoice::",
    values: {
      title: "Portable invoice",
      issuer: "Starter Smoke",
      currency: "USD",
      contactEmail: leadEmail,
    },
  });
  const addItem = draft.blocks.find((item) => item.submit?.label === "Add line item");
  assert.ok(addItem);
  const ready = await admin({
    page: "/invoices",
    type: "form_submit",
    action_id: addItem.submit.action_id,
    values: { description: "Service", quantity: "1", price: "10.00", tax: "" },
  });
  const selection = ready.blocks
    .flatMap((block) => block.elements ?? [])
    .find(({ action_id }) => action_id === "billing-issue")?.value;
  assert.ok(selection);
  const issued = await admin({
    page: "/invoices",
    type: "block_action",
    action_id: "billing-issue",
    value: selection,
  });
  assert.equal(issued.toast?.type, "success");
  const path = `/jetpack/client?document=${selection.id}`;
  const disabled = await request(origin, path, { headers: { cookie } });
  assert.doesNotMatch(await disabled.text(), /Pay USD 10\.00 with (Stripe|Paystack|Flutterwave)/);

  const testSecret = "whsec_portableStarterFixture";
  const paystackSecret = "whsec_paystackPortableStarterFixture";
  const flutterwaveHash = "flutterwavePortableStarterFixture";
  const settings = await request(origin, "/_emdash/api/admin/plugins/emdashjetpack-crm/settings", {
    method: "PUT",
    headers: { ...adminHeaders, origin, "Content-Type": "application/json" },
    body: JSON.stringify({
      values: {
        invoicePaymentPortalUrl: `${origin}/jetpack/client`,
        invoiceEmailSubject: "Your company {{document_type}}",
        invoiceEmailBody: "{{portal_url}}\n\nSign in to review your invoice.",
        paystackCheckoutKey: "sk_test_portableStarterFixture",
        paystackWebhookSecret: paystackSecret,
        flutterwaveCheckoutKey: "FLWSECK_TEST-portableStarterFixture-X",
        flutterwaveWebhookSecret: flutterwaveHash,
        stripeCheckoutKey: "rk_test_portableStarterFixture",
        stripeWebhookSecret: testSecret,
      },
    }),
  });
  if (!settings.ok) {
    const body = await settings.json();
    assert.fail(
      `CRM payment settings could not be saved (HTTP ${settings.status}, ${body.error?.code ?? "unknown error"}).`,
    );
  }
  assert.equal(settings.status, 200);
  assert.doesNotMatch(await settings.text(), /portableStarterFixture/i);

  const page = await request(origin, path + "&checkout=returned", { headers: { cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Pay USD 10\.00 with Stripe/);
  assert.match(html, /Pay USD 10\.00 with Paystack/);
  assert.match(html, /Pay USD 10\.00 with Flutterwave/);
  assert.match(html, /<strong\b[^>]*>Unpaid<\/strong>/);
  const denied = await request(origin, path, {
    method: "POST",
    headers: { cookie, origin, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ intent: "pay" }),
  });
  assert.equal(denied.status, 403, "Payment start must check the portal CSRF token");

  const now = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({
    type: "payment_intent.created",
    created: now,
    data: { object: {} },
  });
  const digest = createHmac("sha256", testSecret).update(`${now}.${body}`).digest("hex");
  const webhook = await request(
    origin,
    "/_emdash/api/plugins/emdashjetpack-crm/stripe-invoice-webhook",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "Stripe-Signature": `t=${now},v1=${digest}` },
      body,
    },
  );
  assert.equal(webhook.status, 204, "The signed Stripe webhook did not reach the sandbox");

  const ping = JSON.stringify({ event: "ping", data: {} });
  const paystackDigest = createHmac("sha512", paystackSecret)
    .update(`${now}.${ping}`)
    .digest("hex");
  for (const { provider, signedHeader } of [
    {
      provider: "paystack",
      signedHeader: { "Paystack-Signature": `t=${now},v1=whk_fixture:${paystackDigest}` },
    },
    { provider: "flutterwave", signedHeader: { "verif-hash": flutterwaveHash } },
  ]) {
    const result = await request(
      origin,
      `/_emdash/api/plugins/emdashjetpack-crm/${provider}-invoice-webhook`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...signedHeader },
        body: ping,
      },
    );
    assert.equal(result.status, 200, `The signed ${provider} webhook did not reach the sandbox`);
  }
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
  const cloudflarePath = join(site, "cloudflare.config.ts");
  const configSource = readFileSync(cloudflarePath, "utf8");
  const bindingsStart = "      env: {";
  assert.ok(configSource.includes(bindingsStart));
  writeFileSync(
    cloudflarePath,
    configSource.replace(
      bindingsStart,
      `${bindingsStart}\n        EMDASH_ENCRYPTION_KEY: bindings.json(${JSON.stringify(crmEncryptionKey)}),`,
    ),
  );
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
          EMDASH_ENCRYPTION_KEY: crmEncryptionKey,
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
  runLocalSql(`INSERT INTO users (id, email, name, role, email_verified)
    VALUES ('01J00000000000000000000001', '${leadEmail}', 'Starter CRM Client', 10, 1)`);
  await startServer();
  const demo = await request(origin, "/jetpack");
  assert.equal(demo.status, 200);
  assert.equal(demo.headers.get("Cache-Control"), "private, no-store");
  const page = await demo.text();
  assert.match(page, /Members only/);
  assert.doesNotMatch(page, /You are viewing member-only copy/);
  const portal = await request(origin, "/jetpack/client");
  assert.equal(portal.status, 200);
  assert.equal(portal.headers.get("Cache-Control"), "private, no-store");
  assert.match(await portal.text(), /Sign in with your linked account/);
  const portalLogin = await request(origin, "/jetpack/client?signIn=1");
  assert.equal(portalLogin.status, 303);
  assert.equal(
    portalLogin.headers.get("Location"),
    "/_emdash/admin/login?redirect=%2Fjetpack%2Fclient",
  );
  const pdfId = "0123456789abcdef0123456789abcdef";
  const signedOutDownload = await request(origin, `/jetpack/client/documents/${pdfId}.pdf`);
  assert.equal(signedOutDownload.status, 303);
  assert.equal(signedOutDownload.headers.get("Location"), `/jetpack/client?document=${pdfId}`);
  assert.equal(signedOutDownload.headers.get("Cache-Control"), "private, no-store");
  assert.equal(signedOutDownload.headers.get("Content-Disposition"), null);
  const unlinkedDownload = await request(origin, `/jetpack/client/documents/${pdfId}.pdf`, {
    headers: { cookie },
  });
  assert.equal(unlinkedDownload.status, 403);
  assert.equal(unlinkedDownload.headers.get("Cache-Control"), "private, no-store");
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
  const importedAttachment = await verifyWordPressCrmImport(origin, adminHeaders);
  await verifyPortalPdf(origin, adminHeaders, lead.contactId, importedAttachment);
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
    "Starter smoke passed: real HTTP checks for analytics, leads, WordPress CRM import, private CRM PDFs, client uploads and file sharing, CRM document delivery and invoice payment routes, newsletter confirmation, related posts, migrated SEO and redirects, and membership.",
  );
} catch (error) {
  console.error(log.replaceAll(/token=[^&\s"'<>\\]+/gi, "token=[redacted]"));
  throw error;
} finally {
  await stopServer();
  rmSync(scratch, { recursive: true, force: true });
}
