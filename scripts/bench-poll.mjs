import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { existsSync } from "node:fs";
import { join } from "node:path";
const [source, size, medium, dbPath=":memory:"] = process.argv.slice(2);
const n = Number(size);
assert(Number.isInteger(n) && n >= 2 && n <= 10000, "count must be 2..10000");
assert(["text", "mixed"].includes(medium), "scenario must be text or mixed");
assert(dbPath === ":memory:" || !existsSync(dbPath), "database file must be new");
const delayed = medium === "mixed";
const src = (name) => import(pathToFileURL(join(source,"packages/core/src",name+".ts")));
const [{ Inbox }, { Poller }] = await Promise.all([src("inbox"),src("poller")]);
const db = new DatabaseSync(dbPath);
db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000");
const stmts = new Map();
const stmt = q => {if(!stmts.has(q)) stmts.set(q,db.prepare(q)); return stmts.get(q);};
const sql = {all:(q,...p)=>stmt(q).all(...p),run:(q,...p)=>stmt(q).run(...p),transaction:fn=>{
  db.exec("BEGIN IMMEDIATE");
  try { const result=fn(); db.exec("COMMIT"); return result; }
  catch(e){db.exec("ROLLBACK");throw e;}
}};
const inbox = new Inbox(sql);
const samples=[];
const claims=[];
const ctl=new AbortController();
const delayMs=200;
const blobMiB=16;
const baselineRSS=process.memoryUsage.rss();
let gotAt, cursor=null, mediaN=0, mediaRSS=0;
const msgs=Array.from({length:n},(_,i)=>({message_id:String(i+1),from_user_id:"synthetic-owner",item_list:
  delayed && i===0 ? [{type:4,file_item:{file_name:"synthetic.bin",media:{}}}] :
  [{type:1,text_item:{text:"synthetic "+(i+1)}}]}));
const fakeClient={botId:"synthetic-bot",contextTokens:new Map(),tokens:()=>({}),
  getUpdates:async()=>{assert.equal(gotAt,undefined);gotAt=performance.now();return {msgs,get_updates_buf:"synthetic-cursor"};},
  downloadMedia:async()=>{mediaN++;await new Promise(r=>setTimeout(r,delayMs));return new Uint8Array(blobMiB*1024*1024).fill(42);}
};
const store={loadCursor:async()=>"",saveCursor:async c=>{cursor=c;ctl.abort();},saveTokens:async()=>{},markExpired:async()=>assert.fail("expired")};
const poller=new Poller({binding:"bench",client:fakeClient,store,inbox,allow:new Set(["synthetic-owner"]),media:async({data})=>{
  mediaRSS=process.memoryUsage.rss();assert.equal(data.length,blobMiB*1024*1024);return {path:"fixture.bin"};
},onQueued:ev=>{if(ev.text)samples.push(performance.now()-gotAt);}});
assert.equal(await poller.run(ctl.signal),"stopped");
const end=performance.now();
assert.equal(cursor,"synthetic-cursor");
assert.equal(mediaN,delayed?1:0);
assert.equal(samples.length,n-(delayed?1:0));
assert.equal(inbox.stats("bench").pending,n);
let received=0;
while(received<n){
  const t=performance.now();
  const batch=inbox.claim(["bench"],20,300000);
  claims.push(performance.now()-t);
  assert(batch.length>0);
  for(const item of batch)assert.equal(item.eventId,"bench:"+String(++received));
  assert.equal(inbox.ack(["bench"],batch.map(x=>x.eventId)),batch.length);
}
assert.equal(inbox.stats("bench").pending,0);
const summary = values => {
  const a=values.slice().sort((x,y)=>x-y);
  const at=f=>Number(a[Math.ceil(a.length*f)-1].toFixed(2));
  return {n:a.length,first:Math.round(values[0]*100)/100,p50:at(.5),p95:at(.95),p99:at(.99)};
};
const peakRSS = process.resourceUsage().maxRSS/1024;
console.log(JSON.stringify({n,medium,mode:dbPath===":memory:"?"memory":"disk",journal:db.prepare("PRAGMA journal_mode").get().journal_mode,
synchronous:db.prepare("PRAGMA synchronous").get().synchronous,sqlite:db.prepare("select sqlite_version() as v").get().v,batchTotalMs:Math.round((end-gotAt)*100)/100,
textVisibleAfterBatchArrivalMs:summary(samples),queueClaim20Ms:summary(claims),mediaFixtureDelayMs:delayed?delayMs:null,
mediaFixtureSizeMiB:delayed?blobMiB:null,mediaSinkRssMiB:delayed?Math.round(mediaRSS/1048576*100)/100:null,
baselineRssMiB:Math.round(baselineRSS/1048576*100)/100,peakRssMiB:Math.round(peakRSS*100)/100}));
db.close();
