import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pluginPackages } from "./plugin-packages.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, "compatibility/emdash-versions.json"), "utf8"));
const args = process.argv.slice(2).filter((arg) => arg !== "--");

if (args[0] === "--github-matrix" && args.length === 1) {
  console.log(
    JSON.stringify({ include: manifest.profiles.map(({ id, emdash }) => ({ id, emdash })) }),
  );
  process.exit(0);
}

if (args.length > 1 || args[0]?.startsWith("-")) {
  throw new Error("Usage: pnpm test:matrix [profile id or EmDash version]");
}
const [filter] = args;
const profiles = manifest.profiles.filter(
  ({ id, emdash }) =>
    !filter || filter === id || emdash === filter || emdash.startsWith(`${filter}.`),
);
if (!profiles.length) {
  throw new Error(`No compatibility profile matches "${filter ?? ""}"`);
}

function snapshotWorkingFiles(destination) {
  const files = execFileSync(
    "git",
    [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "tsconfig.base.json",
      "tsconfig.plugins.json",
      "vite.config.ts",
      "packages",
    ],
    { cwd: root, encoding: "utf8" },
  );
  for (const path of new Set(files.split("\0").filter(Boolean))) {
    const source = join(root, path);
    if (!existsSync(source)) {
      continue;
    }
    const target = join(destination, path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
  }
}

function updateManifest(path, update) {
  const pkg = JSON.parse(readFileSync(path, "utf8"));
  update(pkg);
  writeFileSync(path, `${JSON.stringify(pkg, null, "\t")}\n`);
}

function runProfile(dir, profile) {
  const { id, emdash, pluginCli, pluginTest, blocks } = profile;
  const blockKitPlugins = pluginPackages(dir)
    .filter(({ dir: packageDir }) => {
      const pkg = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
      return Boolean(
        pkg.dependencies?.["@emdash-cms/blocks"] ?? pkg.devDependencies?.["@emdash-cms/blocks"],
      );
    })
    .map(({ folder }) => folder);
  console.log(`\n==> ${id} (EmDash ${emdash})`);
  updateManifest(join(dir, "package.json"), (pkg) => {
    Object.assign(pkg.devDependencies, {
      emdash,
      "@emdash-cms/plugin-cli": pluginCli,
      "@emdash-cms/plugin-test": pluginTest,
    });
    // The copied source has no Git hooks to configure.
    delete pkg.scripts.prepare;
  });
  for (const folder of blockKitPlugins) {
    updateManifest(join(dir, "packages", folder, "package.json"), (pkg) => {
      const deps = pkg.dependencies?.["@emdash-cms/blocks"]
        ? pkg.dependencies
        : pkg.devDependencies;
      deps["@emdash-cms/blocks"] = blocks;
    });
  }

  const pnpm = (args) => execFileSync("pnpm", args, { cwd: dir, stdio: "inherit" });
  pnpm(["install", "--no-frozen-lockfile"]);
  const expected = {
    emdash,
    "@emdash-cms/plugin-cli": pluginCli,
    "@emdash-cms/plugin-test": pluginTest,
  };
  function verifyInstalled(folder, versions) {
    for (const [name, version] of Object.entries(versions)) {
      const pkg = JSON.parse(
        readFileSync(join(folder, "node_modules", name, "package.json"), "utf8"),
      );
      assert.equal(pkg.version, version, `${id} installed ${name} at the wrong version`);
    }
  }
  verifyInstalled(dir, expected);
  const testDir = dirname(
    createRequire(join(dir, "package.json")).resolve("@emdash-cms/plugin-test/config"),
  );
  const runtime = createRequire(join(testDir, "config.mjs")).resolve("emdash/astro");
  const runtimeRoot = join(dirname(runtime), "..", "..");
  assert.equal(JSON.parse(readFileSync(join(runtimeRoot, "package.json"), "utf8")).version, emdash);
  for (const folder of blockKitPlugins) {
    verifyInstalled(join(dir, "packages", folder), { "@emdash-cms/blocks": blocks });
  }
  console.log(
    `Verified installed toolchain: EmDash ${emdash}, CLI ${pluginCli}, plugin-test ${pluginTest}, Block Kit ${blocks}`,
  );
  pnpm(["--filter", "@emdashjetpack/shared", "build"]);
  pnpm(["run", "test"]);
}

const scratch = mkdtempSync(join(tmpdir(), "jetpack-matrix-"));
try {
  const snapshot = join(scratch, "source");
  snapshotWorkingFiles(snapshot);
  for (const profile of profiles) {
    const dir = join(scratch, profile.id);
    cpSync(snapshot, dir, { recursive: true });
    runProfile(dir, profile);
  }
  console.log(`\nCompatibility matrix passed (${profiles.length} profiles)`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
