"use strict";

// Synthetic UI and interaction tests. No live requests, credentials or customer data.
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { renderOrdersPage } = require("../src/admin-orders-page");
const id = "a0f00000-0000-4000-8000-000000000001";
const cancelledId = "a0f00000-0000-4000-8000-000000000002";
const issuedId = "a0f00000-0000-4000-8000-000000000003";
const order = (orderId, extra = {}) => ({ id: orderId, customerName: "Testkunde", customerEmail: "fixture@example.invalid",
  total: 99.9, status: "reserved", items: [{ name: "Testartikel", qty: 1 }], ...extra });
const groups = [
  { key: "2026-12-19", label: "Samstag, 19. Dezember", orders: [order("old")] },
  { key: "2026-12-25", label: "Freitag, 25. Dezember", orders: [order(id), order(cancelledId, { status: "cancelled" }), order(issuedId, { status: "purchased" })] },
];
const billing = { lastNumber: 20, nextNumber: 21, firstPickupDate: "2026-12-21", records: [
  { orderId: id, number: 19, state: "prepared", totalCents: 9990 },
  { orderId: cancelledId, number: 20, state: "prepared", totalCents: 9990 },
  { orderId: issuedId, number: 18, state: "issued", totalCents: 9990 },
] };
const before = JSON.stringify({ groups, billing });
const html = renderOrdersPage(groups, { billing });
const checks = [];
const check = async (name, action) => { await action(); checks.push(name); };

function node(dataset = {}) {
  return { dataset, disabled: true, hidden: true, textContent: "", attributes: {}, handlers: {},
    setAttribute(name, value) { this.attributes[name] = value; }, removeAttribute(name) { delete this.attributes[name]; },
    addEventListener(event, handler) { this.handlers[event] = handler; }, focus() { this.focused = true; } };
}
function ui({ fetchResult, confirmResult = true } = {}) {
  const calls = [];
  let reloads = 0;
  let confirmed = "";
  let timerCleared = 0;
  const prepare = node({ day: "2026-12-25" });
  const complete = node({ orderId: id, number: "19", customer: "Testkunde", amount: "99,90 €" });
  const dayFeedback = node();
  const printLink = node();
  const orderFeedback = node();
  const packing = { disabled: false };
  const row = { dataset: { saving: "false" }, querySelector: selector => ({ ".invoice-order-feedback": orderFeedback, ".packed-input": packing })[selector] };
  const day = { querySelector: selector => ({ ".invoice-day-feedback": dayFeedback, ".invoice-day-print": printLink })[selector] };
  prepare.closest = () => day;
  complete.closest = () => row;
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const source = script.slice(script.indexOf("(function invoicesClient() {"));
  vm.runInNewContext(source, {
    document: { querySelector: selector => selector === "#invoice-tools" ? {} : null,
      querySelectorAll: selector => selector === ".invoice-prepare" ? [prepare] : selector === ".invoice-complete" ? [complete] : [] },
    AbortController, setTimeout() { return 7; }, clearTimeout(timer) { assert.equal(timer, 7); timerCleared += 1; },
    async fetch(url, options) {
      calls.push({ url, options });
      return typeof fetchResult === "function" ? fetchResult(url, options) : fetchResult;
    },
    confirm(message) { confirmed = message; return confirmResult; },
    location: { reload() { reloads += 1; } },
  });
  return { calls, prepare, complete, dayFeedback, printLink, orderFeedback, packing, row,
    get reloads() { return reloads; }, get confirmed() { return confirmed; }, get timerCleared() { return timerCleared; } };
}
const response = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, async json() { return data; } });

(async () => {
  await check("No invoice controls or client are activated when billing configuration is missing", () => {
    const plain = renderOrdersPage(groups, {});
    assert(!plain.includes('id="invoice-tools"'));
    assert(!plain.includes('(function invoicesClient() {'));
    assert(!plain.includes('class="invoice-button invoice-prepare"'));
  });
  await check("Daily preparation excludes manual period and keeps existing packing and cancellation controls", () => {
    assert.match(html, /Bereits manuell abgerechnet/);
    assert(!html.includes('data-day="2026-12-19"'));
    assert.match(html, /data-day="2026-12-25" disabled>Rechnungen vorbereiten/);
    assert.match(html, /Zahlung und Abholung bleiben offen/);
    assert.match(html, /Nächste Rechnungsnummer: <strong>21<\/strong>/);
    assert.match(html, /class="packed-input"/);
    assert.match(html, /Stornierte anzeigen \(1\)/);
    assert.match(html, /data-cancelled="true" hidden/);
  });
  await check("Prepared and issued records have correct PDF links and only an open valid order can be completed", () => {
    assert.match(html, new RegExp(`/api/admin/invoices/${id}\\.pdf`));
    assert.match(html, /Vorgesehene Rechnungsnummer <strong>19<\/strong> · Zahlung und Abholung offen/);
    assert.match(html, /Rechnung <strong>18<\/strong> · Abholung und Barzahlung bestätigt/);
    assert.equal((html.match(/class="invoice-button invoice-complete"/g) || []).length, 1);
    assert.match(html, /data-amount="99,90 €"/);
    assert.match(html, /target="_blank" rel="noopener"/);
    const invalid = renderOrdersPage([groups[1]], { billing: { ...billing, records: [{ orderId: id, number: 19, state: "prepared" }] } });
    assert(!invalid.includes('class="invoice-button invoice-complete"'));
  });
  await check("Preparation posts only the selected day and reveals a validated private PDF link without recording payment", async () => {
    const client = ui({ fetchResult: response({ ok: true, day: "2026-12-25", preparedCount: 2, newCount: 1, printUrl: "/api/admin/invoices/print?tag=2026-12-25" }) });
    assert.equal(client.calls.length, 0);
    await client.prepare.handlers.click();
    assert.equal(client.calls[0].url, "/api/admin/invoices/prepare");
    assert.deepEqual(JSON.parse(client.calls[0].options.body), { day: "2026-12-25" });
    assert.equal(client.calls[0].options.credentials, "same-origin");
    assert.equal(client.calls[0].options.headers["Content-Type"], "application/json");
    assert(client.calls[0].options.signal instanceof AbortSignal);
    assert.equal(client.printLink.hidden, false);
    assert.equal(client.printLink.href, "/api/admin/invoices/print?tag=2026-12-25");
    assert.equal(client.dayFeedback.dataset.state, "saved");
    assert.match(client.dayFeedback.textContent, /Zahlung und Abholung bleiben offen/);
    assert.equal(client.reloads, 0);
    assert.equal(client.timerCleared, 1);
    assert.equal(client.prepare.disabled, false);
  });
  await check("Concurrent prepare clicks cannot duplicate a pending request", async () => {
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const client = ui({ fetchResult: () => pending });
    const first = client.prepare.handlers.click();
    assert.equal(client.prepare.disabled, true);
    await client.prepare.handlers.click();
    assert.equal(client.calls.length, 1);
    release(response({ ok: true, day: "2026-12-25", preparedCount: 1, printUrl: "/api/admin/invoices/print?tag=2026-12-25" }));
    await first;
    assert.equal(client.prepare.disabled, false);
  });
  await check("Unexpected print URL or mismatched response does not expose a link or report success", async () => {
    const client = ui({ fetchResult: response({ ok: true, day: "2026-12-25", preparedCount: 1, printUrl: "https://example.invalid/leak" }) });
    await client.prepare.handlers.click();
    assert.equal(client.printLink.hidden, true);
    assert.equal(client.dayFeedback.dataset.state, "error");
    assert.equal(client.prepare.disabled, false);
  });
  await check("Network failure restores controls and explains safe repeat without falsely confirming preparation", async () => {
    const client = ui({ fetchResult: () => { throw new Error("offline"); } });
    await client.prepare.handlers.click();
    assert.equal(client.dayFeedback.dataset.state, "error");
    assert.match(client.dayFeedback.textContent, /bereits gespeicherte Nummern/);
    assert.equal(client.prepare.disabled, false);
    assert.equal(client.timerCleared, 1);
  });
  await check("A declined cash confirmation makes no mutation and names the customer and exact amount", async () => {
    const client = ui({ confirmResult: false });
    await client.complete.handlers.click();
    assert.equal(client.calls.length, 0);
    assert.match(client.confirmed, /Testkunde/);
    assert.match(client.confirmed, /99,90 €/);
    assert.match(client.confirmed, /vollständig bar erhalten/);
    assert.equal(client.reloads, 0);
  });
  await check("Confirmed completion sends expected number and explicit cash acknowledgement, then reloads on validated success", async () => {
    const client = ui({ fetchResult: response({ ok: true, record: { orderId: id, number: 19, state: "issued" } }) });
    await client.complete.handlers.click();
    assert.equal(client.calls[0].url, "/api/admin/invoices/complete");
    assert.deepEqual(JSON.parse(client.calls[0].options.body), { id, expectedNumber: 19, confirm: "CASH-RECEIVED" });
    assert.equal(client.calls[0].options.credentials, "same-origin");
    assert.equal(client.reloads, 1);
    assert.equal(client.orderFeedback.dataset.state, "saved");
    assert.equal(client.packing.disabled, false);
    assert.equal(client.row.dataset.saving, "false");
  });
  await check("Unauthorized and conflicting completion do not reload or confirm a payment", async () => {
    for (const [status, error] of [[401, "unauthorized"], [409, "invoice_order_changed"]]) {
      const client = ui({ fetchResult: response({ ok: false, error }, status) });
      await client.complete.handlers.click();
      assert.equal(client.reloads, 0);
      assert.equal(client.orderFeedback.dataset.state, "error");
      assert.equal(client.complete.disabled, false);
      assert.equal(client.packing.disabled, false);
    }
  });
  await check("Wrong order acknowledgement is rejected and all user content remains escaped without source mutation", async () => {
    const client = ui({ fetchResult: response({ ok: true, record: { orderId: cancelledId, number: 19, state: "issued" } }) });
    await client.complete.handlers.click();
    assert.equal(client.reloads, 0);
    assert.equal(client.orderFeedback.dataset.state, "error");
    const hostile = renderOrdersPage([{ key: "2026-12-25", label: 'Day <img src=x>', orders: [order(id, { customerName: '\"><img src=x onerror=bad()>' })] }], { billing });
    assert(!hostile.includes('<img src=x'));
    assert(hostile.includes('&lt;img src=x'));
    assert.equal(JSON.stringify({ groups, billing }), before);
  });
  console.log(JSON.stringify({ passed: checks.length, checks }, null, 2));
})().catch(error => { console.error(error); process.exitCode = 1; });
