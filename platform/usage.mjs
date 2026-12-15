import { z } from "zod";
import { hash, validKey, RUNPOD_MODEL } from "./core.mjs";
import { find, run } from "./job-store.mjs";
import { replyProblems } from "../chat/errors.mjs";
import { modalBills } from "./modal-deploy.mjs";

const number = z.number().finite().nullable().optional();
const summary = z.object({
  period:z.string().regex(/^\d{4}-\d{2}$/), requests:number, failed:number, measured:number,
  input:number, output:number, priced:number, estimate:number, billed:number, balance:number,
  workspaceBilled:number, budgetRemaining:number,
  updated:number, status:z.enum(["ok","failed","payment","quota","access","limited"]).optional(),
  endpoint:z.enum(["active","starting","unhealthy","idle","unknown"]).optional(),
});

async function readInstance(job) {
  const { id, name, provider, model, phase } = job;
  const item = { id, name, provider, model:model ?? RUNPOD_MODEL, phase };
  if (job.modal_state) item.managedModal = true;
  if (job.model_source) {
    const {repo, revision, file, hashes} = JSON.parse(job.model_source);
    item.health = {repo, revision, file, shards:hashes?.length, checked:job.checked,
      status: !job.checked || Date.now()-job.checked > 7*3600000 ? "stale" : job.health_status};
  }
  if (phase === "error") item.status = job.message === replyProblems.payment ? "payment" :
    job.message === replyProblems.quota ? "quota" : "failed";
  if (phase !== "ready" || !/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(job.url)) return item;
  try {
    const response = await fetch(job.url + (job.modal_state ? "/usage?local=1" : "/usage"), {
      headers:{ Authorization:"Bearer " + await hash("usage/" + job.access_hash) },
      redirect:"manual", signal:AbortSignal.timeout(7000),
    });
    if (response.ok) item.usage = summary.parse(await response.json());
  } catch { /* An old or offline instance must not hide the rest of the list. */ }
  return item;
}

export async function accountUsage(req, env, body, json) {
  const authorization = req.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) return json({},401);
  if (!env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY) return json({},503);
  const res = await fetch(env.SUPABASE_URL + "/auth/v1/user", {
    headers: { Authorization:authorization, apikey:env.SUPABASE_PUBLISHABLE_KEY },
    redirect:"manual", signal:AbortSignal.timeout(5000),
  });
  if (!res.ok) return json({},res.status >= 500 ? 503 : 401);
  const user = await res.json();
  if (!user.id || !user.email_confirmed_at || user.is_anonymous) return json({},403);
  const uid = await hash(env.SUPABASE_URL + "/" + user.id);
  if (req.method === "POST") {
    if (!/^[a-f0-9]{32}$/.test(body?.id)) return json({},400);
    if (body.unlink === true) {
      await run(env, "DELETE FROM usage_links WHERE user_id=? AND job_id=?", uid, body.id);
      return json({ok:true});
    }
    const job = await find(env,body.id);
    if (!job || !validKey(body.key) || await hash(body.key) !== job.access_hash) return json({},403);
    await run(env, "INSERT OR IGNORE INTO usage_links(job_id,user_id) VALUES (?,?)", job.id, uid);
    const link = await env.DB.prepare("SELECT user_id FROM usage_links WHERE job_id=?").bind(job.id).first();
    return link?.user_id === uid ? json({ok:true}) : json({},409);
  }
  const cursor = new URL(req.url).searchParams.get("after") || 0;
  const { results } = await env.DB.prepare(
    `SELECT j.*, l.rowid AS cursor, h.checked, h.status AS health_status
     FROM usage_links l JOIN jobs j ON l.job_id=j.id LEFT JOIN model_checks h ON h.source=j.model_source
     WHERE l.user_id=? AND l.rowid>? ORDER BY l.rowid LIMIT 9`
  ).bind(uid, Number(cursor)).all();
  const jobs = results.slice(0,8);
  const items = await Promise.all(jobs.map(readInstance));
  // Older chat Workers include their own bill even when local stats were requested.
  const bills = await modalBills(env, jobs.filter((job, i) => {
    const usage = items[i].usage;
    return job.modal_state && usage && usage.workspaceBilled == null && usage.billed == null;
  }));
  for (const item of items) if (bills.has(item.id)) Object.assign(item.usage, bills.get(item.id));
  return json({items, next: results.length > 8 ? results[7].cursor : null});
}
