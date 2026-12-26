# EmDash Jetpack starter

This starter extends the EmDash Cloudflare blog template with six sandboxed Jetpack plugins. It includes Core, CRM, Newsletter, Memberships, AI, and Social.

Stack: Astro 7, D1 + R2, `@emdash-cms/cloudflare`, and `worker_loaders` for plugin isolates (requires a [Workers paid plan](https://developers.cloudflare.com/workers/platform/pricing/) for deployed sandboxes).

## Run in the monorepo

Use Node.js 22.23.4 or later and the pnpm version pinned in the root `package.json`.

```sh
pnpm install
pnpm run build
pnpm --filter @emdashjetpack/starter dev
```

Open [the blog](http://localhost:4321). Finish first-time setup at [EmDash admin](http://localhost:4321/_emdash/admin). Setup applies `seed/seed.json` (blog content plus a **Jetpack** nav link).

| Feature                | Where                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------- |
| Analytics beacon       | All public pages (`JetpackAnalytics` in `Base.astro`)                                 |
| Related posts          | Single post footer (Jetpack Core; falls back to recent posts when the index is empty) |
| CRM + newsletter       | [/jetpack](http://localhost:4321/jetpack)                                             |
| CRM client portal      | `/jetpack/client` for linked EmDash subscribers                                       |
| Newsletter email links | `/jetpack/newsletter` → `POST .../emdashjetpack-newsletter/subscription-action`       |

With EmDash's development console email provider, confirmation mail is logged in the terminal.

### Deploy

Create D1/R2 resources to match `cloudflare.config.ts`, then:

```sh
pnpm --filter @emdashjetpack/starter deploy
```

Configure an [EmDash email provider](https://docs.emdashcms.com/guides/email/) for production newsletter mail.

## Deploy the EmDash Jetpack project website

The `project` environment uses the starter's Astro and EmDash stack with the branded project homepage and its own D1 and R2 resources. The default starter serves the blog and the Jetpack demo at `/jetpack`.

From the monorepo root, build the plugin packages before building the selected Cloudflare environment:

```sh
pnpm run build
CLOUDFLARE_ENV=project pnpm --filter @emdashjetpack/starter build
pnpm --filter @emdashjetpack/starter exec cf deploy --prebuilt --dry-run
CLOUDFLARE_ENV=project pnpm --filter @emdashjetpack/starter exec cf deploy --prebuilt
```

Cloudflare prints the project's `workers.dev` URL. The public homepage uses the shared assets in [`public/brand`](public/brand/) for the logo, favicon, and social preview. The demo routes are disabled on the project Worker.

Cloudflare Access protects `/_emdash` on the project hostname. The owner signs in with a one-time email code, and EmDash creates the first administrator from that verified identity. Before deploying to a fresh hostname or database, restrict the Access policy to the intended owner, set the `CF_ACCESS_AUDIENCE` Worker secret to the application’s audience tag, and verify that signed-out setup requests redirect to Access. Keep `JETPACK_CMS_ENABLED` off until the Access policy is in place. [EmDash authentication](https://docs.emdashcms.com/guides/authentication/#cloudflare-access) · [Workers Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)

Outgoing EmDash mail uses the project’s `EMAIL` binding and the verified sender `noreply@asomba.com`. The Cloudflare Access sign-in code is sent separately by Access. [EmDash email setup](https://docs.emdashcms.com/deployment/cloudflare/#email)

## Create a separate local site

From the monorepo root, build the workspace, then scaffold into an **empty** directory **outside** the workspace:

```sh
pnpm run build
node packages/create/dist/index.js ../my-jetpack-site
cd ../my-jetpack-site
pnpm install
pnpm dev
```

The generated site links to built plugin bundles in this checkout and vendors `@emdashjetpack/astro`. Keep the checkout available and rebuild plugins after local changes.

### Portable copy

Use `--portable` to include the built plugins as versioned packages within the generated site:

```sh
pnpm run build
node packages/create/dist/index.js --portable ../my-jetpack-site
pnpm run starter:pack
```

Either copy the generated directory or extract `dist/emdashjetpack-starter.tar.gz` on the destination machine. Run `pnpm install` and `pnpm dev` there. The archive includes a lockfile for `pnpm install --frozen-lockfile`. Dependencies outside Jetpack still resolve through pnpm. The portable starter includes the Astro companion and registers the six bundled plugins under `sandboxed`.

For a registry-managed site, install the desired plugins from EmDash admin. For Newsletter, copy its signup form from the plugin admin and save the page path. The Astro companion offers optional site-facing components. Use one installation method per plugin slug. [Newsletter setup](../newsletter#setup)

## Add Jetpack to an existing EmDash site

Match `astro.config.mjs` in this package:

1. `emdash({ database, storage, sandboxed: [...], sandboxRunner: "@emdash-cms/cloudflare/sandbox" })` for Cloudflare.
2. Use the signup form from Newsletter admin for a standalone setup. The starter demo uses the Astro companion’s form and `jetpackNewsletterPages()`.
3. Enable the `LOADER` Worker Loader binding in `cloudflare.config.ts` when using sandboxed plugins.

Link Monitor is optional; add its descriptor to `sandboxed`. The standard Link Monitor uses a declared host allowlist. Choose Link Monitor Unrestricted only when content links to destinations that cannot be covered by a fixed allowlist.

When upgrading an existing site, re-enable Core (and Link Monitor if used) in EmDash admin so published content backfills into plugin indexes.

## Check SEO after importing from WordPress

Use the [EmDash Exporter](https://docs.emdashcms.com/migration/from-wordpress/#connect-the-emdash-exporter) with the SEO import fields enabled. The starter uses the imported Rank Math SEO title and description as defaults for posts and pages. Values you set in EmDash’s SEO panel take precedence. The exporter copies saved text, including Rank Math variables such as `%title%`. Replace variable-based values with the intended text in the EmDash SEO panel before cutover.

Before switching traffic to the starter:

1. Check the site URL in EmDash settings and compare the old and new public URLs for important posts and pages.
2. Add permanent redirects in EmDash for old paths that moved. Open each old URL and confirm it reaches the intended entry with a single redirect.
3. Inspect the destination’s page source and confirm its title, description and canonical URL. Check that the sitemap lists the intended public URLs.

The [EmDash SEO guide](https://docs.emdashcms.com/guides/seo/#redirects-and-the-404-log) describes how redirect rules and the 404 log work.
