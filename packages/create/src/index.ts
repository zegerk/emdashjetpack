import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

function readManifest(path: string): object {
  const manifest: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error(`Expected a JSON object in ${path}`);
  }
  return manifest;
}

const packagesRoot = resolve(import.meta.dirname, "../..");
const starter = join(packagesRoot, "starter");
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    portable: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});
const [targetArg] = positionals;
if (positionals.length > 1) {
  throw new Error("Specify one starter directory");
}

if (!targetArg || values.help) {
  console.log("Usage: create-emdashjetpack [--portable] <empty-directory>");
  process.exit(values.help ? 0 : 1);
}

const target = resolve(targetArg);
if (existsSync(target) && readdirSync(target).length > 0) {
  console.error(`Choose an empty directory. ${target} already contains files.`);
  process.exit(1);
}

const localPackages: Record<string, string> = {
  "@emdashjetpack/ai": "ai",
  "@emdashjetpack/crm": "crm",
  "@emdashjetpack/memberships": "memberships",
  "@emdashjetpack/newsletter": "newsletter",
  "@emdashjetpack/social": "social",
  emdashjetpack: "core",
};
const runtimeFiles = ["index.mjs", "index.d.mts", "plugin.mjs", "plugin.d.mts", "manifest.json"];
if (values.portable) {
  for (const folder of Object.values(localPackages)) {
    const source = join(packagesRoot, folder);
    const pkg = readManifest(join(source, "package.json"));
    if (
      !("name" in pkg) ||
      typeof pkg.name !== "string" ||
      !("version" in pkg) ||
      typeof pkg.version !== "string"
    ) {
      throw new Error(`Invalid package manifest in ${source}`);
    }
    if (runtimeFiles.some((file) => !existsSync(join(source, "dist", file)))) {
      throw new Error(`${pkg.name} needs a build. Run pnpm build before scaffolding.`);
    }
    const built = readManifest(join(source, "dist", "manifest.json"));
    if (!("version" in built) || built.version !== pkg.version) {
      throw new Error(`${pkg.name} build is stale. Run pnpm build before scaffolding.`);
    }
  }
}

mkdirSync(target, { recursive: true });
const starterManifest = readManifest(join(starter, "package.json"));
const root = readManifest(join(packagesRoot, "..", "package.json"));
if (
  !("packageManager" in root) ||
  typeof root.packageManager !== "string" ||
  !("dependencies" in starterManifest) ||
  !starterManifest.dependencies ||
  typeof starterManifest.dependencies !== "object" ||
  Array.isArray(starterManifest.dependencies)
) {
  throw new Error("The starter or workspace package manifest is missing required fields");
}
const dependencies: Record<string, string> = {};
const dependencyEntries: Array<[string, unknown]> = Object.entries(starterManifest.dependencies);
for (const [name, version] of dependencyEntries) {
  if (typeof version !== "string") {
    throw new Error(`Invalid starter dependency version for ${name}`);
  }
  dependencies[name] = version;
}
const manifest = {
  ...starterManifest,
  name: "jetpack-site",
  packageManager: root.packageManager,
  dependencies,
};
manifest.dependencies["@emdashjetpack/astro"] = "file:./vendor/jetpack-astro";

for (const [name, folder] of Object.entries(localPackages)) {
  const source = join(packagesRoot, folder);
  if (!values.portable) {
    manifest.dependencies[name] = `link:${relative(realpathSync(target), source)}`;
    continue;
  }

  const pkg = readManifest(join(source, "package.json"));
  if (!("version" in pkg) || typeof pkg.version !== "string") {
    throw new Error(`Missing package version in ${source}`);
  }
  const version = pkg.version;
  const type = "type" in pkg ? pkg.type : undefined;
  const main = "main" in pkg ? pkg.main : undefined;
  const exports = "exports" in pkg ? pkg.exports : undefined;
  const peerDependencies = "peerDependencies" in pkg ? pkg.peerDependencies : undefined;
  const vendorPath = `vendor/${folder}-${version}`;
  const vendor = join(target, vendorPath);
  mkdirSync(join(vendor, "dist"), { recursive: true });
  for (const file of runtimeFiles) {
    cpSync(join(source, "dist", file), join(vendor, "dist", file));
  }
  for (const file of ["emdash-plugin.jsonc", "CHANGELOG.md"]) {
    if (existsSync(join(source, file))) {
      cpSync(join(source, file), join(vendor, file));
    }
  }
  // The CLI already bundles runtime dependencies into plugin.mjs.
  writeFileSync(
    join(vendor, "package.json"),
    `${JSON.stringify({ name, version, private: true, type, main, exports, peerDependencies }, null, "\t")}\n`,
  );
  manifest.dependencies[name] = `file:./${vendorPath}`;
}

const starterPaths = [
  "astro.config.mjs",
  "public",
  "src",
  "README.md",
  ".gitignore",
  "wrangler.jsonc",
  "cloudflare.config.ts",
  "tsconfig.json",
  "seed",
  "worker-configuration.d.ts",
  "emdash-env.d.ts",
  ".env.example",
];
for (const path of starterPaths) {
  const from = join(starter, path);
  if (!existsSync(from)) {
    continue;
  }
  cpSync(from, join(target, path), { recursive: true });
}
const astroPackage = join(target, "vendor", "jetpack-astro");
mkdirSync(astroPackage, { recursive: true });
for (const path of ["package.json", "src"]) {
  cpSync(join(packagesRoot, "astro", path), join(astroPackage, path), { recursive: true });
}
if (values.portable) {
  cpSync(join(packagesRoot, "..", "LICENSE"), join(target, "LICENSE"));
  writeFileSync(
    join(target, "README.md"),
    `# EmDash Jetpack starter

This copy contains the Astro blog and built versions of Core, CRM, Newsletter, Memberships, AI, and Social in \`vendor/\`.
Use Node.js 22.23.4 or later and the pnpm version in \`package.json\`.

\`\`\`sh
pnpm install
pnpm dev
\`\`\`

Open http://localhost:4321 and finish setup at \`/_emdash/admin\`. Try the forms at \`/jetpack\`.
Development confirmation mail appears in the server log.

The Astro companion and config-managed plugin bundles ship with this starter. For sites that
install Jetpack from the EmDash registry, install the plugins from the EmDash admin and keep
the theme components and newsletter page integration in your Astro project. Use one
installation method per plugin slug.

To deploy, configure your Worker, D1 and R2 resources, and the EmDash email provider.
Run \`pnpm deploy\` from the generated site.
`,
  );
}
writeFileSync(join(target, "package.json"), `${JSON.stringify(manifest, null, "\t")}\n`);
writeFileSync(
  join(target, "pnpm-workspace.yaml"),
  "allowBuilds:\n  esbuild: true\n  workerd: true\n",
);

console.log(`Created an EmDash Jetpack site at ${target}`);
console.log("Run pnpm install, then pnpm dev (or cf dev) from the new directory.");
