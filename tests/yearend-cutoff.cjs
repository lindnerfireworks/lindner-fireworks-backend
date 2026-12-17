"use strict";

// Year-end policy checks: real local HTTP paths, isolated files, fake clock,
// intercepted mail only. No live orders, credentials, or external mail calls.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const net = require("node:net");
const crypto = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const root = path.resolve(__dirname, "..");
const checks = [];
async function check(name, run) { await run(); checks.push(name); }

async function main() {
  const pickup = require("../src/pickup");
  const window = require("../src/order-window");
  await check("Next-day pickup is available throughout the December daily period", () => {
    for (const [ordered, earliest] of [["2026-12-26", "2026-12-27"], ["2026-12-27", "2026-12-28"],
      ["2026-12-28", "2026-12-29"], ["2026-12-29", "2026-12-30"], ["2026-12-30", "2026-12-31"]]) {
      const options = pickup.pickupOptions(new Date(ordered + "T23:59:59+01:00"));
      assert.equal(options[0]?.date, earliest);
      assert.equal(options[0]?.timeWindow, "08:00–12:00 Uhr");
      assert.equal(options[0]?.timeSlots.length, 24);
    }
  });
  await check("Last-day exception offers only not-yet-started ten-minute slots", () => {
    for (const [clock, firstTime] of [["07:59:59", "08:00"], ["08:00:00", "08:00"],
      ["08:00:01", "08:10"], ["08:50:00", "08:50"], ["08:50:01", "09:00"], ["08:59:59.999", "09:00"]]) {
      const options = pickup.pickupOptions(new Date(`2026-12-31T${clock}+01:00`));
      assert.equal(options.length, 1, clock);
      assert.equal(options[0].date, "2026-12-31", clock);
      assert.equal(options[0].timeSlots[0].time, firstTime, clock);
      assert.equal(options[0].timeSlots.at(-1).end, "12:00", clock);
    }
  });
  await check("Exact Austrian 09:00 cutoff closes both policy and pickup calendar", () => {
    const before = new Date("2026-12-31T08:59:59.999+01:00");
    assert.equal(window.orderWindowStatus(before).open, true);
    assert.equal(Date.parse(window.orderWindowStatus(before).closesAt), Date.parse("2026-12-31T09:00:00+01:00"));
    for (const clock of ["2026-12-31T09:00:00+01:00", "2026-12-31T10:00:00+01:00", "2027-01-01T00:00:00+01:00"]) {
      assert.equal(window.orderWindowStatus(new Date(clock)).open, false, clock);
      assert.deepEqual(pickup.pickupOptions(new Date(clock)), [], clock);
    }
  });
  await check("Regular weekly cutoff and closed Christmas dates remain intact", () => {
    assert.equal(pickup.pickupOptions(new Date("2026-11-18T23:59:59+01:00"))[0].date, "2026-11-20");
    assert.equal(pickup.pickupOptions(new Date("2026-11-19T00:00:00+01:00"))[0].date, "2026-11-27");
    for (const day of ["2026-12-24", "2026-12-25", "2026-12-26"]) assert.equal(pickup.slotForDay(new Date(day+"T12:00:00Z")), null);
  });
  await check("Date-only configuration remains compatible with Austrian midnight", () => {
    assert.equal(window.parseOrderBoundary("2027-01-01"), Date.parse("2027-01-01T00:00:00+01:00"));
    assert.equal(window.parseOrderBoundary("2026-12-31T09:00:00+01:00"), Date.parse("2026-12-31T08:00:00Z"));
    assert.equal(window.parseOrderBoundary("not-a-date"), null);
    assert.equal(window.parseOrderBoundary("2026-02-30"), null);
  });
  await check("Policy and available pickup times are independent of host timezone", () => {
    const program = `const p=require(${JSON.stringify(path.join(root,"src/pickup.js"))}); const w=require(${JSON.stringify(path.join(root,"src/order-window.js"))});
const clocks=['2026-12-30T23:59:59+01:00','2026-12-31T08:59:59.999+01:00','2026-12-31T09:00:00+01:00'];
console.log(JSON.stringify(clocks.map(c=>({open:w.orderWindowStatus(new Date(c)).open,first:p.pickupOptions(new Date(c))[0]?.timeSlots[0]?.time||null}))));`;
    let expected;
    for (const zone of ["UTC", "Europe/Vienna", "America/Los_Angeles", "Pacific/Auckland"]) {
      const result = spawnSync(process.execPath, ["-e",program], {encoding:"utf8",env:{...process.env,TZ:zone}});
      assert.equal(result.status,0,result.stderr);
      if (!expected) expected=result.stdout;
      assert.equal(result.stdout,expected,zone);
    }
  });

  const temp=fs.mkdtempSync(path.join(os.tmpdir(),"lindner-yearend-"));
  const data=path.join(temp,"data");fs.mkdirSync(data);
  const clockPath=path.join(temp,"clock.txt"),preload=path.join(temp,"clock.cjs");
  const setClock=value=>fs.writeFileSync(clockPath,value);
  setClock("2026-12-30T23:59:59+01:00");
  fs.writeFileSync(preload,`const fs=require('node:fs');const RealDate=Date;const now=()=>fs.readFileSync(process.env.TEST_CLOCK_FILE,'utf8').trim();global.Date=class extends RealDate{constructor(...a){super(...(a.length?a:[now()]));}static now(){return RealDate.parse(now());}};`);
  const historical={id:crypto.randomUUID(),requestId:crypto.randomUUID(),requestHash:"preserve",
    reservationNumber:"RES-2026-0001",customerName:"Historical Fixture",customerEmail:"old@example.invalid",status:"reserved",
    pickupDate:"2026-11-07",abholtermin:"Samstag, 07.11.2026, 10:00–10:10 Uhr",items:[{id:"aidos",name:"Aidos",qty:1,price:1}],total:1};
  const seed={"products.json":[{id:"aidos",name:"Aidos",stock:100},{id:"shaolin-6",name:"Shaolin 6",stock:3},{id:"exodus",name:"Exodus",stock:1}],
    "orders.json":[historical],"invoiceCounter.json":{2026:1},"salesLedger.json":{schemaVersion:1,lastNumber:18,firstPickupDate:"2026-12-21",records:[]},
    "stats.json":{},"digest-state.json":{},"inquiries.json":[]};
  for(const [name,value] of Object.entries(seed)) fs.writeFileSync(path.join(data,name),JSON.stringify(value));
  const mailLog=path.join(data,"mail.jsonl");fs.writeFileSync(mailLog,"");
  const ledgerBefore=fs.readFileSync(path.join(data,"salesLedger.json"),"utf8");
  const snapshot=()=>Object.fromEntries([...Object.keys(seed),"mail.jsonl"].map(name=>[name,crypto.createHash("sha256").update(fs.readFileSync(path.join(data,name))).digest("hex")]));
  const probe=net.createServer();await new Promise((resolve,reject)=>{probe.once("error",reject);probe.listen(0,"127.0.0.1",resolve);});
  const port=probe.address().port;await new Promise(resolve=>probe.close(resolve));
  const env={...process.env,PORT:String(port),DATA_DIR:data,TEST_CLOCK_FILE:clockPath,
    DIGEST_ENABLED:"false",ORDERS_OPEN_FROM:"",ADMIN_KEY:"synthetic-yearend-key",TZ:"America/Los_Angeles",
    RESEND_API_KEY:"synthetic-fake-key",RESEND_FROM:"Test <test@example.invalid>",OWNER_EMAIL:"owner@example.invalid",
    ABHOL_ADRESSE:"Synthetic Pickup",ABHOL_ANFAHRT_URL:"https://maps.app.goo.gl/synthetic",MAIL_LOG:mailLog};
  for(const key of ["ORDERS_OPEN_UNTIL","ORDER_LEAD_DAYS","PICKUP_FIRST_DAY","PICKUP_LAST_DAY","PICKUP_DAILY_FROM","PICKUP_DAILY_UNTIL","PICKUP_CLOSED"])delete env[key];
  const child=spawn(process.execPath,["--require",preload,"--require",path.join(__dirname,"mock-resend.cjs"),path.join(root,"src/server.js")],{cwd:temp,env,stdio:["ignore","pipe","pipe"]});
  let logs="",ip=0;child.stdout.on("data",d=>logs+=d);child.stderr.on("data",d=>logs+=d);
  const base=`http://127.0.0.1:${port}`;
  const get=async route=>{const r=await fetch(base+route);return {status:r.status,body:await r.json()};};
  const request=overrides=>({requestId:crypto.randomUUID(),customerName:"Synthetic Buyer",customerEmail:"buyer@example.invalid",ageConfirmed:true,pickupDate:"2026-12-31",pickupTime:"09:00",items:[{id:"aidos",qty:1}],...overrides});
  const post=async body=>{const r=await fetch(base+"/api/order",{method:"POST",headers:{"Content-Type":"application/json","X-Forwarded-For":`192.0.2.${++ip}`},body:JSON.stringify(body)});return {status:r.status,body:await r.json()};};
  try {
    let ready=false;for(let n=0;n<200;n++){try{if((await get("/api/health")).body.ok){ready=true;break;}}catch{}if(child.exitCode!==null)throw Error(logs);await new Promise(resolve=>setTimeout(resolve,30));}assert(ready,logs);
    await check("Startup does not rewrite historical orders or invoice ledger",()=>{
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data,"orders.json"))),[historical]);
      assert.equal(fs.readFileSync(path.join(data,"salesLedger.json"),"utf8"),ledgerBefore);
    });
    await check("Real API accepts a December30 reservation for December31 with stored selected time",async()=>{
      const options=await get("/api/pickup-options");assert.equal(options.body.open,true);assert.equal(options.body.options[0].date,"2026-12-31");assert(options.body.closesAt);
      const result=await post(request({pickupTime:"08:00"}));assert.equal(result.status,200,JSON.stringify(result.body));assert.equal(result.body.order.pickupDate,"2026-12-31");assert.equal(result.body.order.pickupTime,"08:00");
      assert.equal(JSON.parse(fs.readFileSync(path.join(data,"products.json")))[0].stock,99);
    });
    setClock("2026-12-31T08:50:01+01:00");
    await check("Real API rejects already-started same-day time windows without mutations",async()=>{
      const before=snapshot();const response=await post(request({pickupTime:"08:50"}));assert.equal(response.status,400);assert.equal(response.body.error,"invalid_pickup_time");assert.deepEqual(snapshot(),before);
    });
    setClock("2026-12-31T08:59:59.999+01:00");
    await check("Immediately before09:00 same-day reservation remains possible with future pickup",async()=>{
      const status=await get("/api/shop-status"),options=await get("/api/pickup-options");assert.equal(status.body.open,true);assert.equal(options.body.open,true);
      assert.equal(options.body.options[0].timeSlots[0].time,"09:00");
      const response=await post(request());assert.equal(response.status,200,JSON.stringify(response.body));
      assert.equal(response.body.order.pickupTime,"09:00");
    });
    setClock("2026-12-31T09:00:00+01:00");
    await check("At09:00 both public status endpoints close and no pickup choices remain",async()=>{
      const before=snapshot();const status=await get("/api/shop-status"),options=await get("/api/pickup-options");
      assert.equal(status.body.open,false);assert.equal(options.body.open,false);assert.deepEqual(options.body.options,[]);assert.deepEqual(snapshot(),before);
    });
    await check("An old open browser or forged client clock cannot create an order after cutoff",async()=>{
      const before=snapshot();for(const extra of [{},{now:"2026-12-30T10:00:00+01:00",serverTime:"2026-12-30T10:00:00+01:00"}]){
        const response=await post(request(extra));assert.equal(response.status,403);assert.equal(response.body.error,"shop_closed");
      }assert.deepEqual(snapshot(),before);
    });
    await check("Historical appointments and sales invoice numbering are unchanged by year-end reservations",()=>{
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data,"orders.json"))).find(o=>o.id===historical.id),historical);
      assert.equal(fs.readFileSync(path.join(data,"salesLedger.json"),"utf8"),ledgerBefore);
      const mails=fs.readFileSync(mailLog,"utf8").trim().split("\n");assert.equal(mails.length,4);
    });
    console.log(JSON.stringify({passed:checks.length,checks,realMailCalls:0,isolatedRoot:temp},null,2));
  } finally {if(child.exitCode===null){child.kill();await new Promise(resolve=>child.once("exit",resolve));}}
}
main().catch(error=>{console.error(error);process.exitCode=1;});
