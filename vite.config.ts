import cloudflare from "@cloudflare/oxlint-config/vite-plus";
import landmines from "@interfere/landmines/configs/recommended.json" with { type: "json" };
import { defineConfig } from "vite-plus";

export default defineConfig({
  staged: {
    "*": "vp check --fix",
  },
  run: {
    tasks: {
      verify: {
        command: "bash scripts/ci.sh",
        cache: false,
      },
    },
  },
  test: {
    // Vitest v4 compatibility: preserve mock call history.
    // Remove after tests no longer rely on calls from setup or earlier tests.
    // https://viteplus.dev/guide/vitest-v5#remove-unneeded-compatibility-settings
    // https://vitest.dev/guide/migration/#clearmocks-is-enabled-by-default
    clearMocks: false,
  },
  fmt: {},
  lint: {
    extends: [cloudflare],
    env: cloudflare.env,
    ignorePatterns: cloudflare.ignorePatterns,
    jsPlugins: [
      ...landmines.jsPlugins,
      { name: "vite-plus", specifier: "vite-plus/oxlint-plugin" },
    ],
    rules: {
      ...Object.fromEntries(Object.keys(landmines.rules).map((rule) => [rule, "error"] as const)),
      "vite-plus/prefer-vite-plus-imports": "error",
    },
    overrides: [
      { files: ["**/*.astro"], globals: { Astro: "readonly" } },
      {
        files: ["packages/astro/src/components/JetpackAnalytics.astro"],
        globals: { contentId: "readonly", beaconUrl: "readonly", path: "readonly" },
      },
      {
        files: ["packages/astro/src/components/NewsletterForm.astro"],
        globals: { listId: "readonly", tags: "readonly" },
      },
      {
        files: ["packages/astro/src/components/LeadCaptureForm.astro"],
        globals: { source: "readonly", tags: "readonly" },
      },
    ],
    options: { typeAware: true, typeCheck: true },
  },
});
