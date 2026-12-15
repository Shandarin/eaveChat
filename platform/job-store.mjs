import { unseal } from "./core.mjs";

export const find = (env, id) =>
  env.DB.prepare("SELECT * FROM jobs WHERE id=?").bind(id).first();
export const run = (env, sql, ...args) =>
  env.DB.prepare(sql)
    .bind(...args)
    .run();
// Keep cleanup failures distinct even when the workflow was terminated outside its catch block.
export const failJob = (env, id, attempt, message) =>
  run(env, `UPDATE jobs SET phase=CASE WHEN phase='cleaning' THEN 'cleanup_error' ELSE 'error' END,
    message=? WHERE id=? AND attempt=? AND phase IN ('creating','publishing','cleaning')`,
    message, id, attempt);
export async function secrets(env, j) {
  if (!j.envelope || j.expires <= Date.now())
    throw new Error("临时部署凭据已过期，请重新授权");
  return unseal(env.VAULT_KEY, j.id, j.envelope);
}

export async function stepJob(env, id) {
  const j = await find(env, id);
  const keys = await secrets(env, j);
  return [j, keys];
}
