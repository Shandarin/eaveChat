import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { checkSource } from "../platform/huggingface.mjs";
import { saveCheck } from "../platform/model-health.mjs";
import { healthLabel } from "../chat/usage-lines.mjs";

const source = {repo:"demo/model",revision:"a".repeat(40),file:"v2/m-00001-of-00002.gguf",
  hashes:["b".repeat(64),"c".repeat(64)]};
const files = source.hashes.map((sha256,i)=>({
  rfilename:source.file.replace("00001","0000"+(i+1)),lfs:{sha256},
}));
const moved = files.map(f=>({...f,rfilename:f.rfilename.replace("v2/","old/")}));
const info = {id:source.repo,sha:source.revision,siblings:files};
for (const [name,result,status] of [
  ["preferred copy still present",{...info,siblings:[...moved,...files]},"ok"],
  ["canonical repo renamed",{...info,id:"demo/renamed"},"moved"],
  ["both files relocated",{...info,siblings:moved},"moved"],
  ["different directories",{...info,siblings:[files[0],moved[1]]},"weights"],
  ["hashes in reverse order",{...info,siblings:files.map((f,i)=>({...f,lfs:files[1-i].lfs}))},"weights"],
  ["missing digest",{...info,siblings:[files[0],{rfilename:files[1].rfilename}]},"weights"],
  ["wrong revision",{...info,sha:"d".repeat(40)},"unknown"],
  ["gated",{...info,gated:"manual"},"restricted"],
  ["private",{...info,private:true},"restricted"],
  ["forbidden",403,"restricted"],["deleted",404,"missing"],["rate limited",429,"unknown"],
  ["malformed JSON",null,"unknown"],["timeout","timeout","unknown"],
]) test("model health: "+name,async t=>{
  const request = t.mock.method(globalThis,"fetch",async ()=>{
    if (result==="timeout") throw new DOMException("private detail","TimeoutError");
    if (typeof result==="number") return new Response(null,{status:result});
    return result ? Response.json(result) : new Response("not json");
  });
  const start = Date.now();
  const report = await checkSource(source);
  assert.deepEqual(report,{status,checked:report.checked});
  assert.ok(report.checked>=start && report.checked<=Date.now());
  assert.equal(request.mock.callCount(),result===404 ? 2 : 1);
  assert.notEqual(healthLabel(status),healthLabel(status,true));
});

test("upgrade an existing database and reject late results for the same snapshot",async t=>{
  const db = new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec("CREATE TABLE jobs(id TEXT PRIMARY KEY,endpoint TEXT); INSERT INTO jobs VALUES('old','gpu')");
  db.exec(readFileSync(new URL("../platform/add-model-source.sql",import.meta.url),"utf8"));
  assert.deepEqual({...db.prepare("SELECT * FROM jobs").get()},{id:"old",endpoint:"gpu",model_source:null});
  const env = {DB:{prepare:sql=>({bind:(...args)=>({run:()=>db.prepare(sql).run(...args)})})}};
  const key = JSON.stringify(source);
  await saveCheck(env,key,{status:"moved",checked:200});
  await saveCheck(env,key,{status:"ok",checked:100});
  assert.equal(db.prepare("SELECT status FROM model_checks").get().status,"moved");
  await saveCheck(env,key,{status:"ok",checked:300});
  assert.equal(db.prepare("SELECT status FROM model_checks").get().status,"ok");
});
