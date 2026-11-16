"use strict";
// Real local HTTP/PDF paths, synthetic data, fixed clock and intercepted mail only.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { spawn } = require("node:child_process");
const backend = path.resolve(__dirname, "..");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "lindner-pickup-times-"));
const data = path.join(temp, "data");
fs.mkdirSync(data);
const clockFile = path.join(temp, "clock.cjs");
fs.writeFileSync(clockFile, `const RealDate=Date;global.Date=class extends RealDate{constructor(...args){super(...(args.length?args:["2026-11-16T10:00:00+01:00"]));}static now(){return RealDate.parse("2026-11-16T10:00:00+01:00");}};`);
const checks = [];
function check(name, fn) { fn(); checks.push(name); }
const write = (file, value) => fs.writeFileSync(path.join(data, file), JSON.stringify(value));
const read = file => JSON.parse(fs.readFileSync(path.join(data, file), "utf8"));
const mailLog = path.join(data, "mail.jsonl");
fs.writeFileSync(mailLog, "");
const snapshot = () => ["products.json", "orders.json", "invoiceCounter.json", "mail.jsonl"]
  .map(file => fs.readFileSync(path.join(data, file), "utf8"));
const request = (overrides = {}) => ({ requestId: crypto.randomUUID(), customerName: "Synthetic Buyer",
  customerEmail: "buyer@example.invalid", ageConfirmed: true, items: [{ id: "aidos", qty: 1 }],
  pickupDate: "2026-11-20", pickupTime: "15:40", ...overrides });
function legacyFixture(withDate) {
  const body = request();
  delete body.pickupTime;
  if (withDate) body.pickupDate = "2026-11-06";
  else delete body.pickupDate;
  // This is the exact pre-time-selection hash format, including key insertion order.
  const hash = { customerName: body.customerName, customerEmail: body.customerEmail,
    customerPhone: body.customerPhone, rawItems: body.items, ageConfirmed: body.ageConfirmed };
  if (withDate) hash.pickupDate = body.pickupDate;
  const order = { id: crypto.randomUUID(), requestId: body.requestId,
    requestHash: crypto.createHash("sha256").update(JSON.stringify(hash)).digest("hex"),
    reservationNumber: withDate ? "RES-2026-0002" : "RES-2026-0001",
    createdAt: "2026-11-01T10:00:00.000Z", customerName: body.customerName,
    customerEmail: body.customerEmail, items: [{ id: "aidos", name: "Aidos", qty: 1, price: 1 }],
    total: 1, status: "reserved", abholtermin: "Freitag, 06.11.2026, 13:00–16:00 Uhr",
    ...(withDate ? { pickupDate: "2026-11-06", pickupTimeWindow: "13:00–16:00 Uhr" } : {}),
    emails: { customerMailResult: { ok: true, state: "accepted" }, ownerMailResult: { ok: true, state: "accepted" } } };
  return { body, order };
}
const legacy = [legacyFixture(false), legacyFixture(true)];
const sameDay = [
  { id: crypto.randomUUID(), customerName: "Later Fixture", pickupTime: "15:50", abholtermin: "Freitag, 20.11.2026, 15:50–16:00 Uhr" },
  { id: crypto.randomUUID(), customerName: "Earlier Fixture", pickupTime: "14:20", abholtermin: "Freitag, 20.11.2026, 14:20–14:30 Uhr" },
  { id: crypto.randomUUID(), customerName: "Cancelled Fixture", pickupTime: "14:10", abholtermin: "Freitag, 20.11.2026, 14:10–14:20 Uhr", status: "cancelled" },
  { id: crypto.randomUUID(), customerName: "Broad Historical Fixture", pickupTimeWindow: "13:00–16:00 Uhr", abholtermin: "Freitag, 20.11.2026, 13:00–16:00 Uhr" },
].map(order => ({ status: "reserved", items: [], total: 1, customerEmail: "fixture@example.invalid", ...order }));
write("products.json", [{ id: "aidos", name: "Aidos", stock: 10 }]);
write("orders.json", [...legacy.map(entry => entry.order), ...sameDay]);
write("invoiceCounter.json", { 2026: 2 });
const port = 48000 + Math.floor(Math.random() * 4000), base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ["--require", clockFile, "--require", path.join(__dirname, "mock-resend.cjs"), path.join(backend, "src/server.js")], {
  cwd: temp, env: { ...process.env, PORT: String(port), DATA_DIR: data, DIGEST_ENABLED: "false",
    ORDERS_OPEN_FROM: "", ORDERS_OPEN_UNTIL: "2027-01-01", ADMIN_KEY: "synthetic-pickup-admin",
    ORDER_LEAD_DAYS: "2", PICKUP_FIRST_DAY: "2026-11-07", PICKUP_LAST_DAY: "2026-12-31",
    PICKUP_DAILY_FROM: "2026-12-27", PICKUP_DAILY_UNTIL: "2026-12-31", PICKUP_CLOSED: "2026-12-24,2026-12-25,2026-12-26",
    RESEND_API_KEY: "synthetic-fake-key", RESEND_FROM: "Test <test@example.invalid>", OWNER_EMAIL: "owner@example.invalid",
    ABHOL_ADRESSE: "Synthetic Pickup", ABHOL_ANFAHRT_URL: "https://maps.app.goo.gl/synthetic", MAIL_LOG: mailLog },
  stdio: ["ignore", "pipe", "pipe"],
});
let logs = "", sequence = 0;
child.stdout.on("data", value => { logs += value; }); child.stderr.on("data", value => { logs += value; });
const adminHeaders = { Authorization: "Bearer synthetic-pickup-admin" };
async function post(body) {
  const response = await fetch(base + "/api/order", { method: "POST", headers: {
    "Content-Type": "application/json", "X-Forwarded-For": `192.0.2.${++sequence}` }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}
async function stop() { if (child.exitCode === null) { child.kill(); await new Promise(resolve => child.once("exit", resolve)); } }
function pdfText(bytes) {
  assert.equal(bytes.subarray(0, 5).toString(), "%PDF-");
  const texts = [];
  for (const match of bytes.toString("latin1").matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    let stream;
    try { stream = zlib.inflateSync(Buffer.from(match[1], "latin1")).toString("latin1"); } catch { continue; }
    for (const text of stream.matchAll(/\[([\s\S]*?)\]\s*TJ/g)) {
      const hex = [...text[1].matchAll(/<([\da-f]+)>/gi)].map(token => token[1]).join("");
      texts.push(new TextDecoder("windows-1252").decode(Buffer.from(hex, "hex")));
    }
  }
  return texts.join("\n");
}
(async () => {
  let ready = false;
  for (let i = 0; i < 150; i++) {
    try { if ((await fetch(base + "/api/health")).ok) { ready = true; break; } } catch {}
    if (child.exitCode !== null) throw Error(logs);
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  assert(ready, logs);
  const options = (await (await fetch(base + "/api/pickup-options")).json()).options;
  check("Public Friday/Saturday/daily options have 12/12/24 contiguous ten-minute slots", () => {
    for (const option of options) {
      const friday = new Date(option.date + "T12:00Z").getUTCDay() === 5;
      assert.equal(option.timeSlots.length, option.kind === "daily" ? 24 : 12);
      assert.equal(option.timeSlots[0].time, option.kind === "daily" ? "08:00" : friday ? "14:00" : "10:00");
      assert.equal(option.timeSlots.at(-1).end, option.kind !== "daily" && friday ? "16:00" : "12:00");
      for (const [i, slot] of option.timeSlots.entries()) {
        const minutes = value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
        assert.equal(minutes(slot.end) - minutes(slot.time), 10);
        assert.equal(slot.label, `${slot.time}–${slot.end} Uhr`);
        if (i) assert.equal(slot.time, option.timeSlots[i - 1].end);
      }
    }
  });
  const initial = snapshot();
  const badTimes = [undefined, null, "", "14:01", "13:50", "16:00", "10:00", "14:00–14:10 Uhr", "14:00<script>", 1400, {}, []];
  for (const time of badTimes) {
    const body = request({ pickupTime: time });
    const result = await post(body);
    assert.equal(result.status, 400, JSON.stringify({ time, result }));
    assert.equal(result.body.error, "invalid_pickup_time");
    assert.match(result.body.message, /neu.*wähle/);
  }
  check("Missing, malformed, off-grid, closed and wrong-day times reject without writes or mail", () => assert.deepEqual(snapshot(), initial));
  const noDate = request(); delete noDate.pickupDate;
  const noDateResult = await post(noDate);
  check("New reservations require explicit date as well as time", () => { assert.equal(noDateResult.body.error, "invalid_pickup_date"); assert.deepEqual(snapshot(), initial); });
  for (const fixture of legacy) {
    const result = await post(fixture.body);
    assert.equal(result.status, 200); assert.equal(result.body.duplicate, true);
    assert.deepEqual(result.body.order, fixture.order);
  }
  check("Legacy retries with and without pickupDate keep old hashes, dates, broad windows and stock", () => assert.deepEqual(snapshot(), initial));
  const selected = request({ pickupTimeWindow: "08:00–12:00 Uhr", abholtermin: "Client forged appointment" });
  const created = await post(selected);
  const appointment = "Freitag, 20.11.2026, 15:40–15:50 Uhr";
  check("Explicit non-first slot survives API and stored order; client display fields are ignored", () => {
    assert.equal(created.status, 200);
    assert.equal(created.body.order.pickupTime, "15:40");
    assert.equal(created.body.order.pickupTimeWindow, "15:40–15:50 Uhr");
    assert.equal(created.body.order.abholtermin, appointment);
    assert.deepEqual(read("orders.json").find(order => order.id === created.body.order.id), created.body.order);
    assert.equal(read("products.json").find(product => product.id === "aidos").stock, 9);
  });
  const mails = fs.readFileSync(mailLog, "utf8").trim().split("\n").map(JSON.parse);
  check("Customer and owner mail plus both real PDF attachments include the selected interval", () => {
    assert.equal(mails.length, 2);
    for (const mail of mails) {
      assert(mail.text.includes(appointment)); assert(mail.html.includes(appointment));
      assert(pdfText(Buffer.from(mail.attachments[0].content, "base64")).includes(appointment));
    }
  });
  const pdf = await fetch(base + "/api/abholschein/" + created.body.order.id, { headers: adminHeaders });
  const actualPdf = Buffer.from(await pdf.arrayBuffer());
  check("Authenticated PDF response contains exact interval", () => { assert.equal(pdf.status, 200); assert(pdfText(actualPdf).includes(appointment)); });
  const beforeRetry = snapshot();
  const retry = await post(selected);
  const changed = await post({ ...selected, pickupTime: "15:30" });
  check("Matching retry preserves slot; changed time conflicts without second stock/mail write", () => {
    assert.equal(retry.status, 200); assert.equal(retry.body.duplicate, true); assert.deepEqual(retry.body.order, created.body.order);
    assert.equal(changed.status, 409); assert.equal(changed.body.error, "request_conflict");
    assert.deepEqual(snapshot(), beforeRetry);
  });
  const json = await (await fetch(base + "/api/admin/orders?tag=2026-11-20&format=json", { headers: adminHeaders })).json();
  const html = await (await fetch(base + "/api/admin/orders?tag=2026-11-20", { headers: adminHeaders })).text();
  check("Admin sorts within date by stored interval, keeps old broad window, and hides cancellations", () => {
    assert.deepEqual(json.orders.map(order => order.customerName), ["Broad Historical Fixture", "Cancelled Fixture", "Earlier Fixture", "Synthetic Buyer", "Later Fixture"]);
    assert(html.includes(appointment)); assert(html.includes("13:00–16:00 Uhr"));
    assert.match(html, /data-cancelled="true" hidden/); assert(html.includes('id="show-cancelled"'));
    assert(html.indexOf("Earlier Fixture") < html.indexOf("Synthetic Buyer"));
    assert(html.indexOf("Synthetic Buyer") < html.indexOf("Later Fixture"));
    assert.match(html, /<h2>Freitag, 20\.11\.2026<\/h2>/);
  });
  console.log(JSON.stringify({ passed: checks.length, checks, realMailCalls: 0, tempDirectory: temp }, null, 2));
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(stop);
