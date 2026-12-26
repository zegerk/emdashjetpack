import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { pluginPackages } from "./plugin-packages.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const { values, positionals } = parseArgs({
  args: process.argv[2] === "--" ? process.argv.slice(3) : process.argv.slice(2),
  allowPositionals: true,
  options: { version: { type: "string" }, watch: { type: "boolean" } },
});
const plugin = pluginPackages(root).find(({ slug }) => slug === positionals[0]);
if (!plugin || positionals.length !== 1) {
  throw new Error("Usage: pnpm release:registry -- <plugin-slug> [--version x.y.z] [--watch]");
}
const version = values.version ?? plugin.version;
const query = [
  "exec",
  "emdash-plugin",
  "info",
  plugin.publisher,
  plugin.slug,
  "--version",
  version,
];
if (values.watch) {
  execFileSync("pnpm", [...query, "--watch"], { cwd: root, stdio: "inherit" });
}
const listing = JSON.parse(
  execFileSync("pnpm", [...query, "--json"], { cwd: root, encoding: "utf8" }),
);
if (listing.public === false) {
  console.error(
    `${plugin.slug}@${version} is not publicly installable. Profile: ${listing.profile?.state ?? "waiting for checks"}. Release: ${listing.release?.state ?? "waiting for checks"}.`,
  );
  process.exitCode = 1;
} else {
  assert.equal(listing.did, plugin.publisher, "Registry returned a different publisher");
  assert.equal(listing.slug, plugin.slug, "Registry returned a different package");
  console.log(`${plugin.slug}@${version} is visible in the public EmDash registry.`);
}
