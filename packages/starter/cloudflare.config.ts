import { bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig((context) => {
  const project = context.mode === "project" || process.env.CLOUDFLARE_ENV === "project";
  const name = project ? "emdashjetpack" : "emdashjetpack-starter";

  return {
    worker: {
      name,
      compatibilityDate: "2026-02-24",
      compatibilityFlags: ["nodejs_compat"],
      entrypoint: "./src/worker.ts",
      env: {
        DB: bindings.d1({ name: project ? "emdashjetpack-site" : "emdashjetpack-starter" }),
        MEDIA: bindings.r2({
          name: project ? "emdashjetpack-site-media" : "emdashjetpack-starter-media",
        }),
        EMDASH_ROOMS: bindings.durableObject({ worker: name, exportName: "EmDashRoom" }),
        LOADER: bindings.workerLoader(),
        ...(project && {
          JETPACK_PROJECT_SITE: bindings.json(true),
          JETPACK_CMS_ENABLED: bindings.json(true),
          EMAIL: bindings.sendEmail({ allowedSenderAddresses: ["noreply@asomba.com"] }),
        }),
      },
      exports: {
        EmDashRoom: exports.durableObject({ storage: "sqlite" }),
      },
      triggers: [triggers.scheduled({ schedule: "* * * * *" })],
      ...(project && { workersDev: true, previewUrls: false }),
    },
  };
});
