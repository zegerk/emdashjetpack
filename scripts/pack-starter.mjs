import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2).filter((arg) => arg !== "--");
if (args.length > 1) {
  throw new Error("Usage: pnpm starter:pack [archive.tar.gz]");
}
const archive = args[0] ? resolve(args[0]) : join(root, "dist/emdashjetpack-starter.tar.gz");
if (existsSync(archive)) {
  throw new Error(`Archive already exists at ${archive}. Choose a new path.`);
}
const scratch = mkdtempSync(join(tmpdir(), "jetpack-starter-pack-"));
const target = join(scratch, "emdashjetpack-starter");
mkdirSync(dirname(archive), { recursive: true });
const staging = mkdtempSync(join(dirname(archive), ".jetpack-pack-"));
try {
  execFileSync(
    process.execPath,
    [join(root, "packages/create/dist/index.js"), "--portable", target],
    { cwd: root, stdio: "inherit" },
  );
  execFileSync("pnpm", ["install", "--lockfile-only", "--no-frozen-lockfile"], {
    cwd: target,
    stdio: "inherit",
  });
  const temporaryArchive = join(staging, "starter.tar.gz");
  execFileSync("tar", ["-czf", temporaryArchive, "-C", scratch, "emdashjetpack-starter"], {
    stdio: "inherit",
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  linkSync(temporaryArchive, archive);
  console.log(`Portable starter archive: ${archive}`);
} finally {
  rmSync(staging, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
}
