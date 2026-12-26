import type { ClientDocument } from "./client-portal.js";

export const privatePdfHeaders = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  Vary: "Cookie",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
};

export async function billingPdfResponse(document: ClientDocument) {
  const { billingPdf } = await import("./billing-pdf.js");
  const bytes = await billingPdf(document);
  const draft = document.status === "Draft" ? "DRAFT-" : "";
  const prefix = document.kind === "quote" ? "QUO" : "INV";
  return new Response(new Uint8Array(bytes), {
    headers: {
      ...privatePdfHeaders,
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${draft}${prefix}-${document.id.toUpperCase()}.pdf"`,
    },
  });
}
