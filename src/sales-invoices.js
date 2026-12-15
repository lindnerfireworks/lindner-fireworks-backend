"use strict";

const crypto = require("node:crypto");
const { calendarDate, viennaDateOnly } = require("./pickup");

// Confirmed migration boundary: invoices through 18 and this pickup week were
// already written by hand. This is separate from reservation counters.
const LAST_MANUAL_NUMBER = 18;
const FIRST_PICKUP_DATE = "2026-12-21";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const TAX_NOTE = "Umsatzsteuerfrei aufgrund der Kleinunternehmerregelung gemäß § 6 Abs. 1 Z 27 UStG.";

function emptyLedger() {
  return { schemaVersion: 1, lastNumber: LAST_MANUAL_NUMBER, firstPickupDate: FIRST_PICKUP_DATE, records: [] };
}

function assertLedger(ledger) {
  if (!ledger || ledger.schemaVersion !== 1 || !Number.isSafeInteger(ledger.lastNumber)
    || ledger.lastNumber < LAST_MANUAL_NUMBER || ledger.firstPickupDate !== FIRST_PICKUP_DATE
    || !Array.isArray(ledger.records)) throw new Error("invalid_sales_ledger");
  const numbers = new Set(), orders = new Set();
  for (const record of ledger.records) {
    if (!UUID.test(record.orderId || "") || !Number.isSafeInteger(record.number)
      || record.number <= LAST_MANUAL_NUMBER || record.number > ledger.lastNumber
      || numbers.has(record.number) || orders.has(record.orderId)
      || !["prepared", "issued"].includes(record.state)
      || !calendarDate(record.plannedPickupDate) || record.plannedPickupDate < FIRST_PICKUP_DATE
      || !Number.isSafeInteger(record.totalCents) || record.totalCents <= 0
      || !Array.isArray(record.items) || !record.items.length
      || !record.seller || typeof record.orderFingerprint !== "string") throw new Error("invalid_sales_ledger");
    if (record.state === "issued" && (!record.finalPdfBase64 || !record.finalPdfSha256
      || !calendarDate(record.deliveredOn) || !record.issuedAt || !record.paidAt
      || record.paidCents !== record.totalCents || record.paymentMethod !== "cash")) throw new Error("invalid_sales_ledger");
    numbers.add(record.number); orders.add(record.orderId);
  }
  return ledger;
}

function pickupDay(order) {
  const label = String(order.abholtermin || "").match(/\b(\d{2})\.(\d{2})\.(\d{4})\b/);
  const fromLabel = label ? `${label[3]}-${label[2]}-${label[1]}` : "";
  const fromField = order.pickupDate || "";
  if (fromField && !calendarDate(fromField)) throw new Error("invalid_pickup_date");
  if (fromLabel && !calendarDate(fromLabel)) throw new Error("invalid_pickup_date");
  if (fromField && fromLabel && fromField !== fromLabel) throw new Error("pickup_date_conflict");
  return fromField || fromLabel || "";
}

function isUnpaidReservation(order) {
  if (!order || order.testMode === true || (order.status || "reserved") !== "reserved") return false;
  if (order.cancelledAt || order.stockRelease || order.purchaseCompletedAt || order.pickupCompletedAt
    || order.partiallyFulfilledAt || order.fulfilledAt || order.pickedUp === true
    || order.fulfilled === true || order.partiallyFulfilled === true) return false;
  if (typeof order.fulfillmentStatus === "string"
    && !["", "unfulfilled", "reserved", "pending"].includes(order.fulfillmentStatus.trim().toLowerCase())) return false;
  return !(order.items || []).some(item => [item.fulfilledQty, item.pickedUpQty, item.soldQty]
    .some(quantity => Number.isFinite(Number(quantity)) && Number(quantity) > 0));
}

function moneyCents(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1000000) throw new Error("invalid_invoice_amount");
  const cents = Math.round(value * 100);
  if (!Number.isSafeInteger(cents) || Math.abs(value * 100 - cents) > 0.000001) throw new Error("invalid_invoice_amount");
  return cents;
}

function orderSnapshot(order) {
  if (!UUID.test(order.id || "") || !Array.isArray(order.items) || !order.items.length || order.items.length > 200) throw new Error("invalid_invoice_order");
  const items = order.items.map(item => {
    if (typeof item.name !== "string" || !item.name.trim() || item.name.length > 500
      || !Number.isSafeInteger(item.qty) || item.qty <= 0 || item.qty > 999) throw new Error("invalid_invoice_item");
    const unitCents = moneyCents(item.price), lineCents = unitCents * item.qty;
    if (!Number.isSafeInteger(lineCents)) throw new Error("invalid_invoice_amount");
    return { id: String(item.id || ""), name: item.name, qty: item.qty, unitCents, lineCents };
  });
  const totalCents = items.reduce((sum, item) => sum + item.lineCents, 0);
  if (!Number.isSafeInteger(totalCents) || totalCents <= 0 || totalCents !== moneyCents(order.total)) throw new Error("invoice_total_mismatch");
  return { orderId: order.id, reservationNumber: String(order.reservationNumber || ""),
    customerName: String(order.customerName || ""), items, totalCents,
    plannedPickupDate: pickupDay(order), plannedPickupLabel: String(order.abholtermin || ""),
    pickupTime: String(order.pickupTime || order.pickupTimeWindow || "") };
}

function fingerprint(snapshot) {
  return crypto.createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}

function sellerSnapshot() {
  // Same issuer as the existing imprint and reservation PDF. Do not include
  // the private tax number, credentials, or a fictitious VAT percentage.
  return { name: "Lukas Lindner", businessName: "Feuerwerk Lindner",
    addressLines: ["Sandleiten 32", "4230 Pregarten, Österreich"],
    phone: process.env.KONTAKT_TELEFON || "+43 650 3015730",
    email: process.env.KONTAKT_EMAIL || "lindner.fireworks@gmail.com", taxNote: TAX_NOTE };
}

function summaryRecord(record) {
  return { orderId: record.orderId, number: record.number, state: record.state,
    pickupDate: record.plannedPickupDate, totalCents: record.totalCents,
    issuedAt: record.issuedAt || null, paidAt: record.paidAt || null };
}

function nowDay(when) {
  if (!(when instanceof Date) || !Number.isFinite(when.valueOf())) throw new Error("invalid_invoice_date");
  return viennaDateOnly(when).toISOString().slice(0, 10);
}

module.exports = { LAST_MANUAL_NUMBER, FIRST_PICKUP_DATE, UUID, emptyLedger, assertLedger,
  pickupDay, isUnpaidReservation, orderSnapshot, fingerprint, sellerSnapshot, summaryRecord, nowDay, calendarDate };
