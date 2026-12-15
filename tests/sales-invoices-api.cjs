"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const net = require("node:net");
const { spawn } = require("node:child_process");

(async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"lindner-invoice-api-"));
  const data=path.join(dir,"data");await fs.mkdir(data);
  const key="synthetic-"+crypto.randomBytes(20).toString("hex"), id=crypto.randomUUID();
  const day="2026-12-24", origin="https://invoices.example.invalid";
  const items=[{id:"aidos",name:"Aidos",qty:1,price:10.1}];
  const orders=[{id,status:"reserved",createdAt:"2026-12-15T10:00:00Z",customerName:"Test <script>",customerEmail:"test@example.invalid",
    reservationNumber:"RES-2026-0100",pickupDate:day,pickupTime:"10:00",abholtermin:"Donnerstag, 24.12.2026, 10:00 Uhr",items,total:10.1}];
  await fs.writeFile(path.join(data,"orders.json"),JSON.stringify(orders));
  await fs.writeFile(path.join(data,"products.json"),JSON.stringify([{id:"aidos",stock:7},{id:"shaolin-6",stock:3},{id:"exodus",stock:1}]));
  const preload=path.join(dir,"no-network.cjs");
  await fs.writeFile(preload,"global.fetch=async()=>{throw Error('External requests forbidden in invoice test');};");
  const probe=net.createServer();await new Promise((resolve,reject)=>{probe.once("error",reject);probe.listen(0,"127.0.0.1",resolve);});
  const port=probe.address().port;await new Promise(resolve=>probe.close(resolve));
  const root=path.resolve(__dirname,"..");
  const child=spawn(process.execPath,["--require",preload,path.join(root,"src/server.js")],{cwd:dir,
    env:{...process.env,PORT:String(port),DATA_DIR:data,ADMIN_KEY:key,PUBLIC_BASE_URL:origin,DIGEST_ENABLED:"false",RESEND_API_KEY:"",OWNER_EMAIL:""},stdio:["ignore","pipe","pipe"]});
  let logs="";child.stdout.on("data",chunk=>logs+=chunk);child.stderr.on("data",chunk=>logs+=chunk);
  const base=`http://127.0.0.1:${port}`,checks=[];
  const get=(route,headers={})=>fetch(base+route,{headers,redirect:"manual"});
  const post=(route,body,headers={Authorization:`Bearer ${key}`})=>fetch(base+route,{method:"POST",headers:{"Content-Type":"application/json",...headers},body:JSON.stringify(body),redirect:"manual"});
  const auth={Authorization:`Bearer ${key}`};
  async function check(name,fn){await fn();checks.push(name);}
  try{
    let ready=false;for(let i=0;i<200;i++){try{if((await get("/api/health")).ok){ready=true;break;}}catch{}if(child.exitCode!==null)throw Error(logs);await new Promise(resolve=>setTimeout(resolve,30));}assert(ready,logs);
    await check("All invoice PDF/prepare/complete routes require authentication and GET never allocates",async()=>{
      for(const route of ["/api/admin/invoices/print?tag="+day,`/api/admin/invoices/${id}.pdf`])assert.equal((await get(route)).status,401);
      assert.equal((await post("/api/admin/invoices/prepare",{day},{})).status,401);
      assert.equal((await get("/api/admin/invoices/print?tag="+day,auth)).status,404);
      await assert.rejects(fs.stat(path.join(data,"salesLedger.json")),{code:"ENOENT"});
    });
    let cookie;
    await check("Cross-origin browser session cannot allocate invoice numbers",async()=>{
      const login=await fetch(base+"/api/admin/login",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded",Origin:origin},body:new URLSearchParams({key}).toString(),redirect:"manual"});
      assert.equal(login.status,303);cookie=login.headers.get("set-cookie").split(";")[0];
      assert.equal((await post("/api/admin/invoices/prepare",{day},{Cookie:cookie,Origin:"https://evil.invalid"})).status,403);
      await assert.rejects(fs.stat(path.join(data,"salesLedger.json")),{code:"ENOENT"});
    });
    await check("Strict bodies reject forged payment/date/number and unsupported types",async()=>{
      for(const body of [null,[],{day,paid:true},{day,when:"2030-01-01"},{day:"2026-02-30"}])assert.equal((await post("/api/admin/invoices/prepare",body)).status,400);
      assert.equal((await post("/api/admin/invoices/prepare",{day},{...auth,"Content-Type":"text/plain"})).status,415);
      assert.equal((await post("/api/admin/invoices/prepare",{day:"2026-12-19"})).status,409);
      await assert.rejects(fs.stat(path.join(data,"salesLedger.json")),{code:"ENOENT"});
    });
    await check("Daily preparation persists number 19 once without sale/stock changes",async()=>{
      const results=await Promise.all([post("/api/admin/invoices/prepare",{day},{Cookie:cookie,Origin:origin}),post("/api/admin/invoices/prepare",{day})]);
      const values=await Promise.all(results.map(async r=>{assert.equal(r.status,200);return r.json();}));
      assert.equal(values.reduce((sum,v)=>sum+v.newCount,0),1);assert(values.every(v=>v.printUrl===`/api/admin/invoices/print?tag=${day}`));
      const saved=JSON.parse(await fs.readFile(path.join(data,"salesLedger.json"),"utf8"));assert.equal(saved.records[0].number,19);assert.equal(saved.records[0].state,"prepared");
      assert.equal(JSON.parse(await fs.readFile(path.join(data,"orders.json"),"utf8"))[0].status,"reserved");
      assert.equal(JSON.parse(await fs.readFile(path.join(data,"products.json"),"utf8"))[0].stock,7);
    });
    await check("Day packet and individual preparation return private real PDFs without writes",async()=>{
      const before=await fs.readFile(path.join(data,"salesLedger.json"),"utf8");
      for(const route of [`/api/admin/invoices/print?tag=${day}`,`/api/admin/invoices/${id}.pdf`]){
        const response=await get(route,auth);assert.equal(response.status,200);assert.equal(response.headers.get("content-type"),"application/pdf");
        assert.match(response.headers.get("cache-control"),/no-store/);assert.match(response.headers.get("x-robots-tag"),/noindex/);
        assert(Buffer.from(await response.arrayBuffer()).subarray(0,5).equals(Buffer.from("%PDF-")));
      }
      assert.equal(await fs.readFile(path.join(data,"salesLedger.json"),"utf8"),before);
    });
    await check("Complete endpoint rejects invented amount/time, wrong number, and unconfirmed payment",async()=>{
      for(const body of [{id,expectedNumber:19,confirm:"yes"},{id,expectedNumber:19,confirm:"CASH-RECEIVED",paidCents:0},{id,expectedNumber:19,confirm:"CASH-RECEIVED",when:"2030-01-01"}])assert.equal((await post("/api/admin/invoices/complete",body)).status,400);
      assert.equal((await post("/api/admin/invoices/complete",{id,expectedNumber:20,confirm:"CASH-RECEIVED"})).status,409);
    });
    await check("Confirmed payment creates immutable PDF once and repeat downloads match archived bytes",async()=>{
      const body={id,expectedNumber:19,confirm:"CASH-RECEIVED"};
      const first=await post("/api/admin/invoices/complete",body);assert.equal(first.status,200);assert.equal((await first.json()).record.state,"issued");
      const ledger=JSON.parse(await fs.readFile(path.join(data,"salesLedger.json"),"utf8"));const original=Buffer.from(ledger.records[0].finalPdfBase64,"base64");
      for(let i=0;i<2;i++){const pdf=await get(`/api/admin/invoices/${id}.pdf`,auth);assert.deepEqual(Buffer.from(await pdf.arrayBuffer()),original);}
      const retry=await post("/api/admin/invoices/complete",body);assert.equal((await retry.json()).alreadyIssued,true);
      const back=await get("/api/admin/backup",auth);const backup=await back.json();assert.equal(backup.schemaVersion,4);assert.equal(backup.data.salesLedger.lastNumber,19);
      const publicOrders=await get("/api/admin/orders?format=json",auth);assert.equal((await publicOrders.json()).orders[0].status,"purchased");
      assert.equal(JSON.parse(await fs.readFile(path.join(data,"products.json"),"utf8"))[0].stock,7);
    });
    await check("Tampered archived PDF fails closed and never regenerates a different issued invoice",async()=>{
      const ledger=JSON.parse(await fs.readFile(path.join(data,"salesLedger.json"),"utf8"));ledger.records[0].finalPdfSha256="0".repeat(64);
      await fs.writeFile(path.join(data,"salesLedger.json"),JSON.stringify(ledger));
      const response=await get(`/api/admin/invoices/${id}.pdf`,auth);assert.equal(response.status,500);assert.equal((await response.json()).error,"invoice_pdf_failed");
      const packet=await get(`/api/admin/invoices/print?tag=${day}`,auth);assert.equal(packet.status,500);assert.equal((await packet.json()).error,"invoice_pdf_failed");
    });
    assert(!logs.includes(key));console.log(JSON.stringify({passed:checks.length,checks},null,2));
  }finally{if(child.exitCode===null){child.kill();await new Promise(resolve=>child.once("exit",resolve));}}
})().catch(error=>{console.error(error);process.exitCode=1;});
