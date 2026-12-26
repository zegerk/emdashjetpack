import type { AstroIntegration } from "astro";

export default function jetpackClientPortal(): AstroIntegration {
  return {
    name: "emdashjetpack-client-portal",
    hooks: {
      "astro:config:setup": ({ addMiddleware, injectRoute, updateConfig }) => {
        updateConfig({
          vite: {
            plugins: [
              {
                name: "emdashjetpack:optimize-billing-pdf",
                configEnvironment(environment) {
                  if (environment !== "ssr") {
                    return;
                  }
                  // Standalone starters install the PDF libraries under the companion package.
                  return {
                    optimizeDeps: {
                      include: [
                        "@emdashjetpack/astro > pdf-lib",
                        "@emdashjetpack/astro > @pdf-lib/fontkit",
                      ],
                    },
                  };
                },
              },
            ],
          },
        });
        addMiddleware({
          entrypoint: new URL("./client-portal-return.ts", import.meta.url),
          order: "post",
        });
        addMiddleware({
          entrypoint: new URL("./staff-billing-links.ts", import.meta.url),
          order: "pre",
        });
        injectRoute({
          pattern: "/_emdash/admin/jetpack-crm/documents/[id].pdf",
          entrypoint: new URL("./pages/StaffBillingPdf.ts", import.meta.url),
          prerender: false,
        });
        injectRoute({
          pattern: "/jetpack/client/documents/[id].pdf",
          entrypoint: new URL("./pages/BillingPdf.ts", import.meta.url),
          prerender: false,
        });
        for (const pattern of ["/_emdash/admin/jetpack-crm/files", "/jetpack/client/files"]) {
          injectRoute({
            pattern,
            entrypoint: new URL("./pages/CrmFiles.astro", import.meta.url),
            prerender: false,
          });
        }
        injectRoute({
          pattern: "/jetpack/client/files/[id]",
          entrypoint: new URL("./pages/CrmFileDownload.ts", import.meta.url),
          prerender: false,
        });
        injectRoute({
          pattern: "/jetpack/client",
          entrypoint: new URL("./pages/ClientPortal.astro", import.meta.url),
          prerender: false,
        });
      },
    },
  };
}
