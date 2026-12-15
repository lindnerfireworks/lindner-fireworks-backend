"use strict";

const crypto = require("node:crypto");
const sales = require("./sales-invoices");
const { generateSalesInvoicePdf } = require("./sales-invoice-pdf");
const { PDFDocument } = require("pdf-lib");

function originalInvoicePdf(record) {
  const pdf = Buffer.from(record.finalPdfBase64 || "", "base64");
  const hash = crypto.createHash("sha256").update(pdf).digest("hex");
  if (hash !== record.finalPdfSha256 || !pdf.subarray(0, 5).equals(Buffer.from("%PDF-"))) throw new Error("invoice_pdf_failed");
  return pdf;
}

async function dailyInvoicePdf(records) {
  const merged = await PDFDocument.create();
  merged.setTitle("Feuerwerk Lindner - Tagespaket");
  merged.setAuthor("Lukas Lindner");
  for (const record of records) {
    // Issued invoice pages are copied from the verified original, never
    // recreated by today's renderer. Keep an identical seller copy as well.
    const bytes = record.state === "issued" ? originalInvoicePdf(record) : await generateSalesInvoicePdf([record], { copies: 2 });
    const source = await PDFDocument.load(bytes);
    const repetitions = record.state === "issued" ? 2 : 1;
    for (let copy = 0; copy < repetitions; copy++) {
      const pages = await merged.copyPages(source, source.getPageIndices());
      for (const page of pages) merged.addPage(page);
    }
  }
  return Buffer.from(await merged.save());
}

function createSalesInvoiceHandler({ store, authorize, sendJson, readJsonBody }) {
  const errorStatus = error => ["invoice_not_found", "no_invoices_for_day"].includes(error) ? 404
    : ["invalid_sales_ledger", "invoice_pdf_failed"].includes(error) ? 500
      : ["invoice_order_changed", "invoice_order_unavailable", "invoice_number_conflict", "manual_invoice_period", "past_invoice_day"].includes(error) ? 409 : 400;
  function pdfResponse(res, buffer, filename) {
    res.writeHead(200, { "Content-Type": "application/pdf", "Cache-Control": "no-store, private",
      "Content-Disposition": `inline; filename="${filename}"`, "Content-Length": buffer.length,
      "X-Robots-Tag": "noindex, nofollow", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'" });
    res.end(buffer);
  }
  return async function handleSalesInvoice(req, res, url) {
    const auth = authorize(req);
    if (!auth.ok) { sendJson(res, auth.status, { ok: false, error: auth.error }); return; }
    try {
      if (req.method === "GET") {
        if (url.pathname === "/api/admin/invoices/print") {
          if (url.searchParams.getAll("tag").length !== 1 || [...url.searchParams.keys()].some(key => key !== "tag")) {
            return sendJson(res, 400, { ok: false, error: "invalid_invoice_day" });
          }
          const day = url.searchParams.get("tag");
          const records = await store.getSalesInvoicesForDay(day);
          const pdf = await dailyInvoicePdf(records);
          return pdfResponse(res, pdf, `Rechnungen-${day}.pdf`);
        }
        const match = url.pathname.match(/^\/api\/admin\/invoices\/([a-f0-9-]{36})\.pdf$/i);
        if (!match || url.search) return sendJson(res, 404, { ok: false, error: "not_found" });
        const record = await store.getSalesInvoice(match[1]);
        let pdf;
        if (record.state === "issued") {
          pdf = originalInvoicePdf(record);
        } else pdf = await generateSalesInvoicePdf([record], { copies: 2 });
        return pdfResponse(res, pdf, `${record.state === "issued" ? "Rechnung" : "Rechnungsvorbereitung"}-${record.number}.pdf`);
      }
      if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers["content-type"] || ""))) {
        return sendJson(res, 415, { ok: false, error: "unsupported_media_type" });
      }
      let body;
      try { body = await readJsonBody(req); }
      catch { return sendJson(res, 400, { ok: false, error: "invalid_json" }); }
      if (!body || typeof body !== "object" || Array.isArray(body) || url.search) {
        return sendJson(res, 400, { ok: false, error: "invalid_invoice_request" });
      }
      if (url.pathname === "/api/admin/invoices/prepare") {
        if (Object.keys(body).length !== 1 || !sales.calendarDate(body.day)) {
          return sendJson(res, 400, { ok: false, error: "invalid_invoice_day" });
        }
        return sendJson(res, 200, await store.prepareSalesInvoices({ day: body.day }));
      }
      if (url.pathname === "/api/admin/invoices/complete") {
        if (Object.keys(body).sort().join(",") !== "confirm,expectedNumber,id"
          || !sales.UUID.test(body.id || "") || !Number.isSafeInteger(body.expectedNumber)
          || body.confirm !== "CASH-RECEIVED") return sendJson(res, 400, { ok: false, error: "invalid_invoice_confirmation" });
        return sendJson(res, 200, await store.completeSalesInvoice(body));
      }
      return sendJson(res, 404, { ok: false, error: "not_found" });
    } catch (error) {
      const code = errorStatus(error.message);
      // Do not leak file paths, parser errors or customer details.
      const known = /^(?:invoice_|invalid_invoice_|invalid_pickup_date|pickup_date_conflict|manual_invoice_period|past_invoice_day|no_invoices_for_day|invalid_order_id|invalid_sales_ledger)/.test(error.message);
      return sendJson(res, known ? code : 500, { ok: false, error: known ? error.message : "invoice_processing_failed" });
    }
  };
}

module.exports = { createSalesInvoiceHandler };
