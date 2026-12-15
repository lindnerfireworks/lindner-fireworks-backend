"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");

(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lindner-invoice-store-"));
  process.env.DATA_DIR = dir;
  const store = require("../src/store");
  const sales = require("../src/sales-invoices");
  const read = async file => JSON.parse(await fs.readFile(path.join(dir, file), "utf8"));
  const write = (file, value) => fs.writeFile(path.join(dir, file), JSON.stringify(value));
  const order = overrides => ({ id: crypto.randomUUID(), status: "reserved", customerName: "Testkunde",
    customerEmail: "only@example.invalid", createdAt: "2026-12-15T10:00:00Z", reservationNumber: "RES-2026-0100",
    pickupDate: "2026-12-24", pickupTime: "10:00", abholtermin: "Donnerstag, 24.12.2026, 10:00-10:10 Uhr",
    items: [{ id: "aidos", name: "Aidos", qty: 2, price: 10.1 }], total: 20.2, ...overrides });
  const a = order({pickupTime:"10:00"}), b = order({pickupTime:"11:00"});
  const cancelled = order({status:"cancelled", cancelledAt:"2026-12-15T10:00:00Z"});
  const alreadyPaid = order({status:"purchased", purchaseCompletedAt:"2026-12-14T10:00:00Z"});
  const manual = order({pickupDate:"2026-12-19",abholtermin:"Samstag, 19.12.2026, 10:00 Uhr"});
  const flagged = order({items:[{id:"aidos",name:"Aidos",qty:2,price:10.1,fulfilledQty:1}]});
  const test = order({testMode:true});
  const originalOrders = [b, a, cancelled, alreadyPaid, manual, flagged, test];
  await write("orders.json", originalOrders);
  await write("products.json", [{id:"aidos",stock:7},{id:"shaolin-6",stock:3},{id:"exodus",stock:1}]);
  await write("invoiceCounter.json", {2026:99});
  await store.initialize();
  const baseline = await Promise.all(["products.json","orders.json","invoiceCounter.json"].map(file=>fs.readFile(path.join(dir,file),"utf8")));
  const checks = [];
  async function check(name, fn) { await fn(); checks.push(name); }
  const before = new Date("2026-12-15T13:00:00Z"), atPickup = new Date("2026-12-24T11:00:00Z");
  await check("Read-only initial billing starts at 19 without creating a ledger or touching live-like data", async()=>{
    const billing = await store.getSalesBilling(); assert.equal(billing.nextNumber,19);
    await assert.rejects(fs.stat(path.join(dir,"salesLedger.json")),{code:"ENOENT"});
    assert.deepEqual(await Promise.all(["products.json","orders.json","invoiceCounter.json"].map(file=>fs.readFile(path.join(dir,file),"utf8"))),baseline);
  });
  await check("Manual week and invalid dates cannot allocate a number", async()=>{
    await assert.rejects(store.prepareSalesInvoices({day:"2026-12-19",when:before}),/manual_invoice_period/);
    await assert.rejects(store.prepareSalesInvoices({day:"2026-02-30",when:before}),/manual_invoice_period/);
    await assert.rejects(fs.stat(path.join(dir,"salesLedger.json")),{code:"ENOENT"});
  });
  await check("Mismatched amounts abort the entire batch before allocating", async()=>{
    await store.updateOrder(b.id,{total:20.21});
    await assert.rejects(store.prepareSalesInvoices({day:"2026-12-24",when:before}),/invoice_total_mismatch/);
    await assert.rejects(fs.stat(path.join(dir,"salesLedger.json")),{code:"ENOENT"});
    await store.updateOrder(b.id,{total:20.2});
  });
  await check("Concurrent and repeated preparations allocate only 19 and 20 in pickup order", async()=>{
    const results=await Promise.all(Array.from({length:12},()=>store.prepareSalesInvoices({day:"2026-12-24",when:before})));
    assert.equal(results.reduce((sum,r)=>sum+r.newCount,0),2);
    assert(results.every(r=>r.preparedCount===2));
    const ledger=await read("salesLedger.json"); assert.equal(ledger.lastNumber,20);
    assert.deepEqual(ledger.records.map(r=>[r.orderId,r.number]),[[a.id,19],[b.id,20]]);
    assert(ledger.records.every(r=>r.state==="prepared"&&!r.paidAt&&!r.issuedAt));
    assert.equal((await read("orders.json")).find(o=>o.id===a.id).status,"reserved");
    assert.equal(await fs.readFile(path.join(dir,"products.json"),"utf8"),baseline[0]);
    assert.equal(await fs.readFile(path.join(dir,"invoiceCounter.json"),"utf8"),baseline[2]);
  });
  await check("Changed or cancelled prepared order cannot be completed", async()=>{
    await store.updateOrder(b.id,{customerName:"Name geändert"});
    await assert.rejects(store.completeSalesInvoice({id:b.id,expectedNumber:20,confirm:"CASH-RECEIVED",when:atPickup}),/invoice_order_changed/);
    await store.updateOrder(b.id,{customerName:"Testkunde"});
    await store.updateOrder(b.id,{status:"cancelled",cancelledAt:atPickup.toISOString()});
    await assert.rejects(store.completeSalesInvoice({id:b.id,expectedNumber:20,confirm:"CASH-RECEIVED",when:atPickup}),/invoice_order_unavailable/);
    const records=await store.getSalesInvoicesForDay("2026-12-24");assert.deepEqual(records.map(r=>r.number),[19]);
    await store.updateOrder(b.id,{status:"reserved",cancelledAt:null});
  });
  await check("Actual payment requires correct expected number and explicit acknowledgement", async()=>{
    await assert.rejects(store.completeSalesInvoice({id:a.id,expectedNumber:19,confirm:"yes",when:atPickup}),/invalid_invoice_confirmation/);
    await assert.rejects(store.completeSalesInvoice({id:a.id,expectedNumber:20,confirm:"CASH-RECEIVED",when:atPickup}),/invoice_number_conflict/);
    assert.equal((await read("salesLedger.json")).records[0].state,"prepared");
  });
  await check("Crash after order write recovers the payment and archived PDF exactly once", async()=>{
    process.env.STORE_FAILPOINT="after_orders";
    await assert.rejects(store.completeSalesInvoice({id:a.id,expectedNumber:19,confirm:"CASH-RECEIVED",when:atPickup}),/store_failpoint/);
    delete process.env.STORE_FAILPOINT;
    await store.initialize();
    const record=await store.getSalesInvoice(a.id);
    assert.equal(record.state,"issued");assert.equal(record.deliveredOn,"2026-12-24");assert.equal(record.paidCents,2020);
    assert.equal(record.finalPdfSha256,crypto.createHash("sha256").update(Buffer.from(record.finalPdfBase64,"base64")).digest("hex"));
    assert(Buffer.from(record.finalPdfBase64,"base64").subarray(0,5).equals(Buffer.from("%PDF-")));
    assert.equal((await read("orders.json")).find(o=>o.id===a.id).status,"purchased");
    assert.deepEqual(await read("products.json"),JSON.parse(baseline[0]));
    assert.deepEqual(await read("invoiceCounter.json"),JSON.parse(baseline[2]));
    await assert.rejects(fs.stat(path.join(dir,"reservation-transaction.json")),{code:"ENOENT"});
  });
  await check("Payment retries reuse archived bytes and cannot reopen the sale", async()=>{
    const bytes=await fs.readFile(path.join(dir,"salesLedger.json"),"utf8");
    const result=await store.completeSalesInvoice({id:a.id,expectedNumber:19,confirm:"CASH-RECEIVED",when:new Date("2026-12-25T10:00:00Z")});
    assert.equal(result.alreadyIssued,true);assert.equal(await fs.readFile(path.join(dir,"salesLedger.json"),"utf8"),bytes);
    await assert.rejects(store.setOrderStatus(a.id,"reserved"),/issued_invoice_locked/);
  });
  await check("Backup includes ledger and statutory-retention records survive ordinary privacy cleanup", async()=>{
    const backup=await store.createBackupSnapshot({schemaVersion:1,values:{}});
    assert.equal(backup.data.salesLedger.lastNumber,20);assert(backup.hashes.salesLedger);
    await store.privacyCleanup({now:new Date("2028-01-01T10:00:00Z"),apply:true});
    assert.equal((await store.getSalesInvoice(a.id)).state,"issued");
    assert((await read("orders.json")).some(o=>o.id===a.id));
  });
  await check("Timezone, money and corrupted number sequences fail safely", async()=>{
    assert.equal(sales.nowDay(new Date("2026-12-23T23:30:00Z")),"2026-12-24");
    assert.throws(()=>sales.orderSnapshot(order({total:20.201})),/invalid_invoice_amount/);
    const ledger=await read("salesLedger.json");const copy=structuredClone(ledger);copy.records.push(copy.records[0]);
    assert.throws(()=>sales.assertLedger(copy),/invalid_sales_ledger/);
  });
  console.log(JSON.stringify({passed:checks.length,checks},null,2));
})().catch(error=>{console.error(error);process.exitCode=1;});
