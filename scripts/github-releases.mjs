import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isPluginSlug, isPluginVersion } from "@emdash-cms/plugin-cli";
import { pluginPackages } from "./plugin-packages.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const { values } = parseArgs({
  args: process.argv[2] === "--" ? process.argv.slice(3) : process.argv.slice(2),
  options: {
    base: { type: "string" },
    apply: { type: "boolean" },
    repo: { type: "string" },
  },
});
const git = (args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const head = git(["rev-parse", "HEAD"]).trim();
const base = values.base
  ? git(["rev-parse", "--verify", "--end-of-options", `${values.base}^{commit}`]).trim()
  : null;

function versionAt(ref, path) {
  const object = `${ref}:${path}`;
  if (spawnSync("git", ["cat-file", "-e", object], { cwd: root }).status !== 0) {
    return null;
  }
  return JSON.parse(git(["show", object])).version;
}

const astroDir = join(root, "packages", "astro");
const astro = JSON.parse(readFileSync(join(astroDir, "package.json"), "utf8"));
const packages = [
  ...pluginPackages(root),
  { dir: astroDir, name: astro.name, slug: "emdashjetpack-astro", version: astro.version },
];

const releases = [];
for (const { dir, name, slug, version } of packages) {
  assert.ok(isPluginSlug(slug), `Invalid release slug for ${name}`);
  assert.ok(isPluginVersion(version), `Invalid release version for ${name}`);
  const path = relative(root, join(dir, "package.json"));
  if (base && versionAt(base, path) === version) {
    continue;
  }
  const changelog = join(dir, "CHANGELOG.md");
  if (!existsSync(changelog)) {
    continue;
  }
  const notes = execFileSync(
    "bash",
    [join(root, "scripts/release-notes.sh"), version, values.apply ? "/dev/stdin" : changelog],
    {
      cwd: root,
      encoding: "utf8",
      ...(values.apply ? { input: git(["show", `${head}:${relative(root, changelog)}`]) } : null),
    },
  );
  releases.push({ name, slug, version, path, tag: `${slug}-v${version}`, notes: notes.trim() });
}

if (!values.apply) {
  console.log(JSON.stringify({ head, releases }, null, 2));
  process.exit(0);
}

const repo = values.repo ?? process.env.GITHUB_REPOSITORY;
assert.match(
  repo ?? "",
  /^[\w.-]+\/[\w.-]+$/,
  "--apply requires --repo OWNER/REPO or GITHUB_REPOSITORY",
);
assert.equal(
  git(["diff", "--name-only", "HEAD", "--", "packages", ".changeset"]).trim(),
  "",
  "Release notes require committed package versions and changelogs",
);

function lookup(endpoint) {
  const result = spawnSync("gh", ["api", `repos/${repo}/${endpoint}`], {
    cwd: root,
    encoding: "utf8",
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status === 0) {
    return JSON.parse(result.stdout);
  }
  if (/\bHTTP 404\b/.test(result.stderr)) {
    return null;
  }
  throw new Error(result.stderr.trim() || `GitHub lookup failed for ${endpoint}`);
}

for (const { name, tag, version, path, notes } of releases) {
  assert.equal(versionAt(head, path), version, `${name} version is not in the release commit`);
  if (lookup(`releases/tags/${tag}`)) {
    console.log(`${tag} already has a GitHub Release.`);
    continue;
  }
  const foundTag = lookup(`git/ref/tags/${tag}`);
  if (foundTag) {
    const file = lookup(`contents/${path}?ref=${encodeURIComponent(tag)}`);
    assert.ok(file?.content, `${tag} does not contain ${path}`);
    const tagged = JSON.parse(Buffer.from(file.content, "base64").toString("utf8"));
    assert.equal(tagged.name, name, `${tag} belongs to a different package`);
    assert.equal(tagged.version, version, `${tag} points at a different package version`);
  }
  const args = [
    "release",
    "create",
    tag,
    "--repo",
    repo,
    "--title",
    tag,
    "--notes-file",
    "-",
    "--latest=false",
    ...(foundTag ? ["--verify-tag"] : ["--target", head]),
    ...(version.includes("-") ? ["--prerelease"] : []),
  ];
  execFileSync("gh", args, { cwd: root, input: notes, stdio: ["pipe", "inherit", "inherit"] });
}
