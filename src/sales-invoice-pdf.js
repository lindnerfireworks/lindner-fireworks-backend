"use strict";

// Rendering only. Numbers, immutable snapshots and payment confirmations are
// allocated and persisted by the sales ledger, never by a PDF download.
const PDFDocument = require("pdfkit");

const LEFT = 48;
const RIGHT = 547;
const WIDTH = RIGHT - LEFT;
const BOTTOM = 762;
const PINK = "#e10586";
const DARK = "#24273a";
const MUTED = "#656978";
const RULE = "#d9dce4";
const DEFAULT_TAX_NOTE = "Umsatzsteuerfrei aufgrund der Kleinunternehmerregelung gemäß § 6 Abs. 1 Z 27 UStG.";

function printable(value) {
  return String(value ?? "").normalize("NFC")
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\u00a0\u202f]/g, " ")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d\u201e]/g, '"')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    // Built-in Helvetica is WinAnsi. Preserve supported German text and euro,
    // replace unsupported glyphs rather than emitting unreadable PDF squares.
    .replace(/[^\u0020-\u007e\u00a1-\u00ff\u20ac\n\r]/g, "?");
}

function money(cents) {
  if (!Number.isSafeInteger(cents) || cents < 0) throw new Error("invalid_invoice_amount");
  const euros = String(Math.floor(cents / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${euros},${String(cents % 100).padStart(2, "0")} €`;
}

function dateOnly(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error("invalid_invoice_date");
  const parsed = new Date(`${value}T12:00:00Z`);
  if (!Number.isFinite(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== value) throw new Error("invalid_invoice_date");
  return `${value.slice(8, 10)}.${value.slice(5, 7)}.${value.slice(0, 4)}`;
}

function timestamp(value) {
  const parsed = typeof value === "string" ? new Date(value) : null;
  if (!parsed || !Number.isFinite(parsed.valueOf())) throw new Error("invalid_invoice_date");
  return parsed;
}

function localDate(value) {
  return timestamp(value).toLocaleDateString("de-AT", { timeZone: "Europe/Vienna", day: "2-digit", month: "2-digit", year: "numeric" });
}

function validateRecord(record) {
  if (!record || !Number.isSafeInteger(record.number) || record.number < 1
    || !["prepared", "issued"].includes(record.state)
    || !record.seller || typeof record.seller.name !== "string" || !record.seller.name.trim()
    || !Array.isArray(record.seller.addressLines) || !record.seller.addressLines.length
    || record.seller.addressLines.some(line => typeof line !== "string" || !line.trim())
    || !Array.isArray(record.items) || !record.items.length || record.items.length > 2000) {
    throw new Error("invalid_invoice_record");
  }
  timestamp(record.preparedAt);
  dateOnly(record.plannedPickupDate);
  let total = 0;
  for (const item of record.items) {
    if (!item || typeof item.name !== "string" || !item.name.trim() || item.name.length > 5000
      || !Number.isSafeInteger(item.qty) || item.qty <= 0
      || !Number.isSafeInteger(item.unitCents) || item.unitCents < 0
      || !Number.isSafeInteger(item.lineCents) || item.lineCents !== item.unitCents * item.qty) {
      throw new Error("invalid_invoice_item");
    }
    total += item.lineCents;
    if (!Number.isSafeInteger(total)) throw new Error("invalid_invoice_amount");
  }
  if (!Number.isSafeInteger(record.totalCents) || total !== record.totalCents) throw new Error("invoice_total_mismatch");
  if (record.state === "issued") {
    timestamp(record.issuedAt);
    timestamp(record.paidAt);
    dateOnly(record.deliveredOn);
    if (record.paymentMethod !== "cash" || record.paidCents !== record.totalCents) throw new Error("invalid_invoice_payment");
  }
}

function wrap(doc, text, width, size = 9.5, font = "Helvetica") {
  doc.font(font).fontSize(size);
  const result = [];
  for (const paragraph of printable(text).split(/\r?\n/)) {
    let line = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      if (doc.widthOfString(line ? `${line} ${word}` : word) <= width) {
        line = line ? `${line} ${word}` : word;
        continue;
      }
      if (line) result.push(line);
      line = "";
      for (const character of word) {
        if (line && doc.widthOfString(line + character) > width) { result.push(line); line = ""; }
        line += character;
      }
    }
    result.push(line);
  }
  return result.length ? result : [""];
}

function drawText(doc, text, x, y, { width = WIDTH, size = 9.5, color = DARK, font = "Helvetica", align = "left" } = {}) {
  doc.font(font).fontSize(size).fillColor(color)
    .text(printable(text), x, y, { width, align, lineBreak: false });
}

function drawParagraph(doc, text, y, { size = 9.5, color = DARK, font = "Helvetica", lineHeight = 13 } = {}) {
  const lines = wrap(doc, text, WIDTH, size, font);
  for (const line of lines) {
    drawText(doc, line, LEFT, y, { size, color, font });
    y += lineHeight;
  }
  return y;
}

function drawCopy(doc, record, copyLabel) {
  const prepared = record.state === "prepared";
  let y;
  function header(continued) {
    doc.addPage();
    drawText(doc, record.seller.businessName || record.seller.name, LEFT, 43, { size: 10, font: "Helvetica-Bold", color: PINK });
    drawText(doc, copyLabel, 357, 43, { width: 190, align: "right", size: 8, color: MUTED });
    drawText(doc, prepared ? "RECHNUNGSVORBEREITUNG" : "RECHNUNG / BARBELEG", LEFT, 66, { size: prepared ? 19 : 21, font: "Helvetica-Bold" });
    const numberLabel = prepared ? "Vorgesehene Rechnungs-/Belegnummer" : "Rechnungs-/Belegnummer";
    drawText(doc, `${numberLabel}: ${record.number}${continued ? " - Fortsetzung" : ""}`, LEFT, 97, { size: 10, font: "Helvetica-Bold" });
    doc.moveTo(LEFT, 119).lineTo(RIGHT, 119).strokeColor(PINK).lineWidth(1.4).stroke();
    y = 137;
    if (continued) {
      drawText(doc, record.customerName ? `Für: ${record.customerName}` : `Reservierung: ${record.reservationNumber || "-"}`, LEFT, y, { size: 9 });
      y += 27;
      return;
    }
    drawText(doc, "VERKÄUFER", LEFT, y, { size: 8, font: "Helvetica-Bold", color: MUTED });
    const sellerLines = [record.seller.name, ...record.seller.addressLines];
    if (record.seller.phone) sellerLines.push(record.seller.phone);
    if (record.seller.email) sellerLines.push(record.seller.email);
    let sellerY = y + 16;
    for (const source of sellerLines) {
      for (const line of wrap(doc, source, 244, 9.5)) {
        drawText(doc, line, LEFT, sellerY, { width: 244 }); sellerY += 13;
      }
    }
    drawText(doc, "ZUORDNUNG", 328, y, { width: 219, size: 8, font: "Helvetica-Bold", color: MUTED });
    let rightY = y + 16;
    for (const line of wrap(doc, record.customerName || "Kunde bei Abholung", 219, 10)) {
      drawText(doc, line, 328, rightY, { width: 219, size: 10 }); rightY += 14;
    }
    if (record.reservationNumber) {
      for (const line of wrap(doc, `Reservierung: ${record.reservationNumber}`, 219, 8.5)) {
        drawText(doc, line, 328, rightY + 6, { width: 219, size: 8.5, color: MUTED }); rightY += 12;
      }
    }
    y = Math.max(sellerY, rightY) + 22;
    y = drawParagraph(doc, `${prepared ? "Vorbereitet am" : "Rechnungsdatum"}: ${localDate(prepared ? record.preparedAt : record.issuedAt)}`, y);
    if (prepared) {
      y = drawParagraph(doc, `Geplante Abholung: ${record.plannedPickupLabel || dateOnly(record.plannedPickupDate)}`, y);
      y += 7;
      y = drawParagraph(doc, "Gilt erst mit bestätigten Liefer- und Zahlungsangaben als Beleg.", y, { color: PINK, font: "Helvetica-Bold" });
    } else {
      y = drawParagraph(doc, `Lieferdatum: ${dateOnly(record.deliveredOn)}`, y);
    }
    y += 20;
  }
  function tableHeader() {
    doc.rect(LEFT, y - 6, WIDTH, 24).fillColor("#f2f3f6").fill();
    drawText(doc, "ARTIKEL", LEFT + 6, y, { width: 250, size: 8, font: "Helvetica-Bold", color: MUTED });
    drawText(doc, "MENGE", 310, y, { width: 45, align: "right", size: 8, font: "Helvetica-Bold", color: MUTED });
    drawText(doc, "EINZELPREIS", 365, y, { width: 80, align: "right", size: 8, font: "Helvetica-Bold", color: MUTED });
    drawText(doc, "BETRAG", 457, y, { width: 84, align: "right", size: 8, font: "Helvetica-Bold", color: MUTED });
    y += 27;
  }
  function nextTablePage() { header(true); tableHeader(); }
  header(false);
  tableHeader();
  for (const item of record.items) {
    const lines = wrap(doc, item.name, 250);
    const fullHeight = lines.length * 13 + 13;
    if (fullHeight <= BOTTOM - 194 && y + fullHeight > BOTTOM) nextTablePage();
    let offset = 0;
    let firstChunk = true;
    while (offset < lines.length) {
      if (y + 27 > BOTTOM) nextTablePage();
      const count = Math.min(lines.length - offset, Math.max(1, Math.floor((BOTTOM - y - 13) / 13)));
      for (let n = 0; n < count; n++) drawText(doc, lines[offset + n], LEFT + 6, y + n * 13, { width: 250 });
      if (firstChunk) {
        drawText(doc, item.qty, 310, y, { width: 45, align: "right" });
        drawText(doc, money(item.unitCents), 365, y, { width: 80, align: "right" });
        drawText(doc, money(item.lineCents), 457, y, { width: 84, align: "right" });
      }
      y += count * 13 + 13;
      doc.moveTo(LEFT, y - 6).lineTo(RIGHT, y - 6).strokeColor(RULE).lineWidth(0.5).stroke();
      offset += count;
      firstChunk = false;
      if (offset < lines.length) nextTablePage();
    }
  }
  const taxNote = record.seller.taxNote || DEFAULT_TAX_NOTE;
  const taxLines = wrap(doc, taxNote, WIDTH, 8.5);
  const summaryHeight = 60 + taxLines.length * 12 + (prepared ? 140 : 72);
  if (y + summaryHeight > BOTTOM) header(true);
  y += 9;
  drawText(doc, "GESAMTBETRAG", LEFT, y, { size: 11, font: "Helvetica-Bold" });
  drawText(doc, money(record.totalCents), 390, y - 3, { width: RIGHT - 390, align: "right", size: 17, color: PINK, font: "Helvetica-Bold" });
  y += 32;
  y = drawParagraph(doc, taxNote, y, { size: 8.5, color: MUTED, lineHeight: 12 });
  y += 22;
  if (prepared) {
    y = drawParagraph(doc, "Bei tatsächlicher Übergabe und Zahlung ergänzen:", y, { font: "Helvetica-Bold" });
    y += 13;
    y = drawParagraph(doc, "Liefer- und Belegdatum: ___________________________________", y);
    y += 13;
    y = drawParagraph(doc, "Barzahlung erhalten am: ___________________________________", y);
    y += 13;
    y = drawParagraph(doc, "Erhaltener Betrag: ______________________________________ €", y);
    y += 13;
    drawParagraph(doc, "Verkäuferexemplar ebenfalls vervollständigen und aufbewahren.", y, { size: 8, color: MUTED });
  } else {
    y = drawParagraph(doc, `Barzahlung erhalten am: ${localDate(record.paidAt)}`, y, { font: "Helvetica-Bold" });
    y += 6;
    drawParagraph(doc, `Empfangener Barbetrag: ${money(record.paidCents)}`, y, { font: "Helvetica-Bold" });
  }
}

async function generateSalesInvoicePdf(records, { copies = 1 } = {}) {
  if (!Array.isArray(records) || !records.length || records.length > 250 || ![1, 2].includes(copies)) throw new Error("invalid_invoice_pdf_request");
  records.forEach(validateRecord);
  const createdAt = timestamp(records[0].state === "issued" ? records[0].issuedAt : records[0].preparedAt);
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ autoFirstPage: false, bufferPages: true, size: "A4", margin: LEFT,
      info: { Title: records.length === 1 ? `Feuerwerk Lindner - Beleg ${records[0].number}` : "Feuerwerk Lindner - Tagespaket",
        Author: records[0].seller.name, Subject: "Rechnungen und Rechnungsvorbereitungen", CreationDate: createdAt, ModDate: createdAt } });
    const chunks = [];
    doc.on("data", chunk => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    try {
      for (const record of records) {
        for (let copy = 0; copy < copies; copy++) drawCopy(doc, record,
          copies === 2 ? (copy === 0 ? "Kundenexemplar" : "Verkäuferexemplar") : "");
      }
      const range = doc.bufferedPageRange();
      for (let i = range.start; i < range.start + range.count; i++) {
        doc.switchToPage(i);
        // Footer is intentionally below the content margin. Without this,
        // PDFKit adds an otherwise empty overflow page for each footer line.
        doc.page.margins.bottom = 0;
        doc.moveTo(LEFT, 791).lineTo(RIGHT, 791).strokeColor(RULE).lineWidth(0.5).stroke();
        drawText(doc, "Feuerwerk Lindner", LEFT, 800, { size: 8, color: MUTED });
        drawText(doc, `Seite ${i + 1} von ${range.count}`, 397, 800, { width: 150, size: 8, color: MUTED, align: "right" });
      }
      doc.end();
    } catch (err) { doc.destroy(); reject(err); }
  });
}

module.exports = { generateSalesInvoicePdf };
