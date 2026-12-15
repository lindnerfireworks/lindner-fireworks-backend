"use strict";

// Synthetic rendering checks, no live data, numbering or network access.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const { generateSalesInvoicePdf } = require("../src/sales-invoice-pdf");
const out = process.env.PDF_TEST_OUTPUT_DIR || fs.mkdtempSync(path.join(os.tmpdir(), "lindner-invoice-pdf-"));
fs.mkdirSync(out, { recursive: true });
const checks = [];
const fixture = overrides => ({ number: 19, orderId: "synthetic-order", reservationNumber: "RES-2026-TEST",
  customerName: "Synthetischer Musterkunde", state: "prepared", preparedAt: "2026-12-15T12:00:00.000Z",
  plannedPickupDate: "2026-12-26", plannedPickupLabel: "Samstag, 26.12.2026, 10:10-10:20 Uhr",
  seller: { name: "Lukas Lindner", businessName: "Feuerwerk Lindner", addressLines: ["Sandleiten 32", "4230 Pregarten, Österreich"],
    phone: "+43 650 3015730", email: "lindner.fireworks@gmail.com" },
  items: [{ id: "tokyo", name: "Tokyo", qty: 1, unitCents: 16590, lineCents: 16590 },
    { id: "fountain", name: "6-Meter-Fontäne", qty: 2, unitCents: 1290, lineCents: 2580 }], totalCents: 19170, ...overrides });

function pythonWithPypdf() {
  const candidates = [process.env.PDF_TEST_PYTHON, process.env.PYTHON, "python3", "python"];
  if (process.platform === "win32") {
    const found = spawnSync("where.exe", ["pdftoppm.exe"], { encoding: "utf8", windowsHide: true });
    if (found.status === 0) {
      for (const executable of found.stdout.trim().split(/\r?\n/)) {
        // Codex bundles Poppler at dependencies/native/poppler/Library/bin.
        const dependencies = path.resolve(path.dirname(executable), "../../../..");
        candidates.unshift(path.join(dependencies, "python", "python.exe"));
      }
    }
  }
  for (const candidate of candidates.filter(Boolean)) {
    const result = spawnSync(candidate, ["-c", "import pypdf; print('ok')"], { encoding: "utf8", windowsHide: true });
    if (result.status === 0 && result.stdout.trim() === "ok") return candidate;
  }
  return null;
}

async function main() {
  const prepared = fixture();
  const before = JSON.stringify(prepared);
  const pdf = await generateSalesInvoicePdf([prepared], { copies: 2 });
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  assert.equal(JSON.stringify(prepared), before);
  checks.push("PDF generation never mutates the immutable record or allocates a number");
  const repeat = await generateSalesInvoicePdf([prepared], { copies: 2 });
  assert.deepEqual(repeat, pdf);
  checks.push("identical record, metadata and copies produce byte-identical PDFs");
  fs.writeFileSync(path.join(out, "prepared-two-copies.pdf"), pdf);

  const issued = fixture({ state: "issued", issuedAt: "2026-12-26T09:15:00.000Z", deliveredOn: "2026-12-26",
    paidAt: "2026-12-26T09:15:00.000Z", paidCents: 19170, paymentMethod: "cash" });
  const issuedPdf = await generateSalesInvoicePdf([issued]);
  assert.deepEqual(await generateSalesInvoicePdf([issued]), issuedPdf);
  checks.push("final cash receipt also renders byte-identically on repeated generation");
  fs.writeFileSync(path.join(out, "issued.pdf"), issuedPdf);
  fs.writeFileSync(path.join(out, "daily.pdf"), await generateSalesInvoicePdf([prepared, fixture({ number: 20, customerName: "Zweiter Musterkunde" })], { copies: 2 }));
  const longItems = Array.from({ length: 60 }, (_, i) => ({ id: `test-${i}`, qty: 3, unitCents: 12345,
    lineCents: 37035, name: `Artikel ${i + 1} - Lange handelsübliche Artikelbezeichnung mit mehreren Effektbeschreibungen, goldenen Palmen und farbigen Sternen zur Prüfung des mehrzeiligen Tabellenumbruchs.` }));
  fs.writeFileSync(path.join(out, "long.pdf"), await generateSalesInvoicePdf([fixture({ items: longItems, totalCents: 2222100 })]));
  const hugeName = "LangerProduktname".repeat(260);
  fs.writeFileSync(path.join(out, "huge-name.pdf"), await generateSalesInvoicePdf([fixture({
    items: [{ id: "huge", name: hugeName, qty: 1, unitCents: 101, lineCents: 101 }], totalCents: 101 })]));

  for (const [label, invalid] of [
    ["mismatched total", fixture({ totalCents: 19171 })],
    ["negative amount", fixture({ items: [{ name: "Invalid", qty: 1, unitCents: -1, lineCents: -1 }], totalCents: -1 })],
    ["fractional quantity", fixture({ items: [{ name: "Invalid", qty: 1.5, unitCents: 100, lineCents: 150 }], totalCents: 150 })],
    ["line multiplication mismatch", fixture({ items: [{ name: "Invalid", qty: 2, unitCents: 100, lineCents: 300 }], totalCents: 300 })],
    ["impossible pickup date", fixture({ plannedPickupDate: "2026-02-31" })],
    ["missing supplier", fixture({ seller: { name: "", addressLines: ["Test"] } })],
    ["unconfirmed cash payment", { ...issued, paidCents: 0 }],
    ["missing actual delivery date", { ...issued, deliveredOn: undefined }],
    ["invalid invoice number", fixture({ number: 0 })],
  ]) {
    await assert.rejects(() => generateSalesInvoicePdf([invalid]));
    checks.push(`rejects ${label}`);
  }
  await assert.rejects(() => generateSalesInvoicePdf([]));
  await assert.rejects(() => generateSalesInvoicePdf([prepared], { copies: 3 }));

  const python = pythonWithPypdf();
  assert.ok(python, "Text and pagination validation requires Python with pypdf (set PDF_TEST_PYTHON).");
  const script = "import json,sys; from pathlib import Path; from pypdf import PdfReader; d=Path(sys.argv[1]); print(json.dumps({p.stem:{'pages':len((r:=PdfReader(p)).pages),'text':'\\n'.join(x.extract_text() or '' for x in r.pages),'sizes':[[float(x.mediabox.width),float(x.mediabox.height)] for x in r.pages]} for p in d.glob('*.pdf')}))";
  const parsed = spawnSync(python, ["-c", script, out], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  assert.equal(parsed.status, 0, parsed.stderr);
  const documents = JSON.parse(parsed.stdout);
  assert.equal(documents["prepared-two-copies"].pages, 2);
  assert.equal(documents.issued.pages, 1);
  assert.equal(documents.daily.pages, 4);
  checks.push("one A4 page per ordinary invoice/copy, no footer-generated blank pages");
  const preparationText = documents["prepared-two-copies"].text;
  for (const phrase of ["RECHNUNGSVORBEREITUNG", "Gilt erst mit bestätigten Liefer- und Zahlungsangaben als Beleg.", "Geplante Abholung", "Vorbereitet am", "Vorgesehene Rechnungs-/Belegnummer: 19",
    "Liefer- und Belegdatum:", "Barzahlung erhalten am:", "Erhaltener Betrag:", "Kundenexemplar", "Verkäuferexemplar", "191,70 €", "6-Meter-Fontäne", "Kleinunternehmerregelung"]) {
    assert.ok(preparationText.includes(phrase), phrase);
  }
  assert.ok(!preparationText.includes("Empfangener Barbetrag"));
  assert.ok(!preparationText.includes("Rechnungsdatum:"));
  assert.ok(!preparationText.includes("0%"));
  checks.push("preparation has writable receipt fields on both copies and no fabricated payment or delivery");
  for (const phrase of ["RECHNUNG / BARBELEG", "Rechnungs-/Belegnummer: 19", "Rechnungsdatum: 26.12.2026", "Lieferdatum: 26.12.2026", "Empfangener Barbetrag: 191,70 €"]) {
    assert.ok(documents.issued.text.includes(phrase), phrase);
  }
  assert.ok(!documents.issued.text.includes("Bei Abholung vervollständigen"));
  checks.push("final invoice contains actual issue, delivery and cash receipt facts");
  assert.ok(documents.long.pages > 3);
  assert.ok(documents.long.text.includes("Artikel 60"));
  assert.ok(documents.long.text.includes("22.221,00 €"));
  assert.ok(documents.long.text.match(/ARTIKEL/g).length >= documents.long.pages - 1);
  assert.ok(documents["huge-name"].pages > 1);
  assert.equal(documents["huge-name"].text.split("\n").filter(line => line.includes("LangerProduktname")).join("").replace(/\s/g, "").includes(hugeName), true);
  for (const item of Object.values(documents)) for (const [w, h] of item.sizes) {
    assert.ok(Math.abs(w - 595.28) < 0.1 && Math.abs(h - 841.89) < 0.1);
  }
  checks.push("long item tables and oversized names paginate without dropping their last contents");
  console.log(JSON.stringify({ ok: true, checks, outputDirectory: out, pages: Object.fromEntries(Object.entries(documents).map(([name, value]) => [name, value.pages])) }, null, 2));
}

main().catch(error => { console.error(error); process.exitCode = 1; });
