import { emdashPluginTest } from "@emdash-cms/plugin-test/config";
import { defineConfig } from "vite-plus";
import { fileURLToPath } from "node:url";

export default defineConfig({
  plugins: [emdashPluginTest({ dir: fileURLToPath(new URL(".", import.meta.url)) })],
  test: {
    // Vitest v4 compatibility: preserve mock call history.
    // Remove after tests no longer rely on calls from setup or earlier tests.
    // https://viteplus.dev/guide/vitest-v5#remove-unneeded-compatibility-settings
    // https://vitest.dev/guide/migration/#clearmocks-is-enabled-by-default
    clearMocks: false,
    name: "link-monitor-unrestricted",
    include: ["tests/**/*.{test,spec}.ts"],
  },
});
