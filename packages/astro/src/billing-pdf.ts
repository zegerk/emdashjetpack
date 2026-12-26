import fontkit from "@pdf-lib/fontkit";
import { PDFDocument, PageSizes, rgb } from "pdf-lib";
import type { PDFPage } from "pdf-lib";

import type { ClientDocument } from "./client-portal.js";
import fontUrl from "./fonts/NotoSans-Regular.ttf?inline";

const margin = 48;
const [width, height] = PageSizes.A4;
const right = width - margin;
const bottom = 56;
const bodySize = 10;
const lineHeight = 15;
const ink = rgb(0.09, 0.14, 0.22);
const muted = rgb(0.29, 0.34, 0.42);
const rule = rgb(0.82, 0.86, 0.91);

const kinds = { quote: "Quote", invoice: "Invoice" };
const transactionKinds = { payment: "Payment", refund: "Refund", credit: "Credit note" };

export async function billingPdf(document: ClientDocument) {
  const pdf = await PDFDocument.create();
  pdf.setTitle(`${kinds[document.kind]} ${document.reference}`);
  pdf.setLanguage("en");
  pdf.registerFontkit(fontkit);
  const font = await pdf.embedFont(fontUrl, { subset: true });
  const supported = new Set(font.getCharacterSet());
  const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });
  let page: PDFPage;
  let y = height - margin;
  let missingGlyphs = false;

  function text(value: string) {
    return Array.from(value.normalize("NFC").replaceAll(/\r\n?/g, "\n"), (char) => {
      if (char === "\n" || char === "\t") {
        return char;
      }
      if (supported.has(char.codePointAt(0) ?? -1)) {
        return char;
      }
      missingGlyphs = true;
      return supported.has(0xff_fd) ? "\uFFFD" : "?";
    }).join("");
  }

  function wrap(value: string, size: number, available: number) {
    const fits = (line: string) => font.widthOfTextAtSize(line, size) <= available;
    return text(value)
      .split("\n")
      .flatMap((paragraph) => {
        const lines: Array<string> = [];
        let line = "";
        for (const word of paragraph.trim().split(/\s+/)) {
          const joined = line ? `${line} ${word}` : word;
          if (fits(joined)) {
            line = joined;
            continue;
          }
          if (line) {
            lines.push(line);
          }
          line = "";
          for (const { segment } of graphemes.segment(word)) {
            if (line && !fits(line + segment)) {
              lines.push(line);
              line = "";
            }
            line += segment;
          }
        }
        lines.push(line);
        return lines;
      });
  }

  function draw(value: string, x: number, size = bodySize, color = ink) {
    page.drawText(value, { x, y, size, font, color });
  }

  function drawRight(value: string, x: number, size = bodySize, color = ink) {
    draw(value, x - font.widthOfTextAtSize(value, size), size, color);
  }

  function divider() {
    page.drawLine({ start: { x: margin, y }, end: { x: right, y }, thickness: 1, color: rule });
  }

  function nextPage() {
    page = pdf.addPage(PageSizes.A4);
    y = height - margin;
    const kind = kinds[document.kind].toUpperCase();
    const label = document.status === "Draft" ? `DRAFT ${kind}` : kind;
    draw(label, margin, 10, muted);
    drawRight(document.reference, right, 9, muted);
    y -= 16;
    divider();
    y -= 25;
  }

  function reserve(space: number) {
    if (y - space < bottom) {
      nextPage();
    }
  }

  function paragraph(value: string, size = bodySize, step = lineHeight, color = ink) {
    for (const line of wrap(value, size, right - margin)) {
      reserve(step);
      if (line) {
        draw(line, margin, size, color);
      }
      y -= step;
    }
  }

  function columnWidth(key: "quantity" | "price" | "total", label: string) {
    return (
      Math.max(
        font.widthOfTextAtSize(label, 9),
        ...document.lines.map((line) => font.widthOfTextAtSize(line[key], bodySize)),
      ) + 20
    );
  }

  const priceRight = right - columnWidth("total", "Total");
  const quantityRight = priceRight - columnWidth("price", "Unit price");
  const itemWidth = quantityRight - columnWidth("quantity", "Qty") - margin;

  function itemHeader() {
    draw("Item", margin, 9, muted);
    drawRight("Qty", quantityRight, 9, muted);
    drawRight("Unit price", priceRight, 9, muted);
    drawRight("Total", right, 9, muted);
    y -= 8;
    divider();
    y -= 15;
  }

  nextPage();
  paragraph(document.title, 24, 31);
  paragraph(document.status, 11, 19, muted);
  const dates = [
    document.issuedOn && `Issued ${document.issuedOn}`,
    document.dueOn && `${document.kind === "quote" ? "Valid through" : "Due"} ${document.dueOn}`,
  ]
    .filter(Boolean)
    .join("  |  ");
  if (dates) {
    paragraph(dates);
  }
  y -= 9;

  for (const [label, name, details] of [
    ["From", document.issuer, document.issuerDetails],
    ["Bill to", document.recipient, document.recipientAddress],
  ] as const) {
    reserve(2 * lineHeight);
    paragraph(label, 9, lineHeight, muted);
    paragraph(name);
    if (details) {
      paragraph(details);
    }
    y -= 9;
  }

  reserve(53);
  itemHeader();
  for (const line of document.lines) {
    const description = wrap(line.description.replaceAll(/\s+/g, " "), bodySize, itemWidth);
    const rowHeight = description.length * lineHeight + 6;
    if (y - rowHeight < bottom) {
      nextPage();
      itemHeader();
    }
    drawRight(line.quantity, quantityRight);
    drawRight(line.price, priceRight);
    drawRight(line.total, right);
    for (const part of description) {
      draw(part, margin);
      y -= lineHeight;
    }
    y -= 6;
  }

  const amounts = [
    ["Subtotal", document.subtotal],
    ["Discount", document.discount],
    ["Shipping", document.shipping],
    ["Tax", document.tax],
    ["Total", document.total],
    ["Balance due", document.balance],
  ].filter((row): row is [string, string] => Boolean(row[1]));
  reserve(18 + amounts.length * 19);
  divider();
  y -= 18;
  for (const [label, value] of amounts) {
    const size = label === "Total" || label === "Balance due" ? 12 : bodySize;
    draw(label, right - 220, size);
    drawRight(value, right, size);
    y -= 19;
  }

  if (document.terms) {
    reserve(45);
    y -= 10;
    paragraph("Terms", 13, 20);
    paragraph(document.terms);
  }

  if (document.transactions.length) {
    reserve(45);
    y -= 10;
    paragraph("Transactions", 13, 20);
    for (const entry of document.transactions) {
      reserve(18);
      draw(`${transactionKinds[entry.kind]}  |  ${entry.date}`, margin);
      drawRight(entry.amount, right);
      y -= 18;
    }
  }
  if (missingGlyphs) {
    reserve(36);
    y -= 12;
    paragraph("Some characters are only available in the online document.", 9, 14, muted);
  }

  const pages = pdf.getPages();
  for (const [index, current] of pages.entries()) {
    const footer = `${index + 1} / ${pages.length}`;
    current.drawText(footer, {
      x: right - font.widthOfTextAtSize(footer, 9),
      y: 30,
      size: 9,
      font,
      color: muted,
    });
  }

  return pdf.save();
}
