import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bundlePlugin } from "@emdash-cms/plugin-cli";
import { pluginPackages } from "./plugin-packages.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const output = mkdtempSync(join(tmpdir(), "jetpack-bundles-"));
const plugins = pluginPackages(root);
assert.ok(plugins.length, "No sandbox plugin manifests found");
try {
  for (const { folder, dir, slug, version } of plugins) {
    const { manifest } = await bundlePlugin({
      dir,
      outDir: join(output, folder),
      validateOnly: true,
      logger: {
        warn: (message) => console.warn(`[${slug}] ${message}`),
        info: (message) => {
          if (message.startsWith("Bundle size:")) {
            console.log(`[${slug}] ${message}`);
          }
        },
      },
    });
    assert.equal(manifest.id, slug);
    assert.equal(manifest.version, version);
    console.log(`[${slug}] Registry bundle validated at ${version}`);
  }
} finally {
  rmSync(output, { recursive: true, force: true });
}
