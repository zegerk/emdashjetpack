import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

export function pluginPackages(root) {
  const packages = join(root, "packages");
  return readdirSync(packages)
    .sort()
    .flatMap((folder) => {
      const dir = join(packages, folder);
      const manifestPath = join(dir, "emdash-plugin.jsonc");
      if (!existsSync(manifestPath)) {
        return [];
      }
      const { config, error } = ts.readConfigFile(manifestPath, (path) =>
        readFileSync(path, "utf8"),
      );
      if (error) {
        throw new Error(
          `${manifestPath}: ${ts.flattenDiagnosticMessageText(error.messageText, "\n")}`,
        );
      }
      const { name, version } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      return [{ folder, dir, name, version, slug: config.slug, publisher: config.publisher }];
    });
}
