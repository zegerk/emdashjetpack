import cloudflare from "@astrojs/cloudflare";
import react from "@astrojs/react";
import { access, d1, r2 } from "@emdash-cms/cloudflare";
import { cloudflareEmail } from "@emdash-cms/cloudflare/plugins";
import jetpackClientPortal from "@emdashjetpack/astro/integration-client-portal";
import jetpackMembershipPages from "@emdashjetpack/astro/integration-membership";
import jetpackNewsletterPages from "@emdashjetpack/astro/integration";
import jetpackAi from "@emdashjetpack/ai";
import jetpackCrm from "@emdashjetpack/crm";
import jetpackMemberships from "@emdashjetpack/memberships";
import jetpackNewsletter from "@emdashjetpack/newsletter";
import jetpackSocial from "@emdashjetpack/social";
import { defineConfig, fontProviders } from "astro/config";
import emdash from "emdash/astro";
import jetpack from "emdashjetpack";
import { Features } from "lightningcss";

const projectSite = process.env.CLOUDFLARE_ENV === "project";

export default defineConfig({
  output: "server",
  adapter: cloudflare(),
  image: {
    layout: "constrained",
    responsiveStyles: true,
  },
  vite: {
    environments: {
      ssr: {
        optimizeDeps: {
          exclude: ["@emdashjetpack/astro/dashcommerce-sync"],
          include: [
            "@emdashjetpack/astro > pdf-lib",
            "@emdashjetpack/astro > @pdf-lib/fontkit",
            "@emdashjetpack/astro > valibot",
          ],
        },
      },
    },
    css: {
      lightningcss: { exclude: Features.LightDark },
    },
  },
  integrations: [
    react(),
    jetpackNewsletterPages(),
    jetpackMembershipPages(),
    jetpackClientPortal(),
    emdash({
      database: d1({ binding: "DB", session: "auto", coalesce: true }),
      storage: r2({ binding: "MEDIA" }),
      auth: projectSite
        ? access({
            teamDomain: "automaticpallet.cloudflareaccess.com",
            audienceEnvVar: "CF_ACCESS_AUDIENCE",
            syncName: false,
          })
        : undefined,
      plugins: projectSite
        ? [cloudflareEmail({ from: { email: "noreply@asomba.com", name: "EmDash Jetpack" } })]
        : [],
      sandboxed: [
        jetpack,
        jetpackCrm,
        jetpackNewsletter,
        jetpackMemberships,
        jetpackAi,
        jetpackSocial,
      ],
      sandboxRunner: "@emdash-cms/cloudflare/sandbox",
    }),
  ],
  fonts: [
    {
      provider: fontProviders.google(),
      name: projectSite ? "Geist" : "Inter",
      cssVariable: "--font-body",
      weights: [400, 500, 600, 700],
      fallbacks: ["sans-serif"],
    },
    {
      provider: fontProviders.google(),
      name: projectSite ? "Geist Mono" : "JetBrains Mono",
      cssVariable: "--font-mono",
      weights: [400, 500],
      fallbacks: ["monospace"],
    },
  ],
  devToolbar: { enabled: false },
});
