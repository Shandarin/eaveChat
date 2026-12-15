import { checkSource, pins } from "./huggingface.mjs";
import { MODEL_GPUS } from "./runpod-catalog.mjs";
import { run } from "./job-store.mjs";

export function saveCheck(env, source, {status, checked}) {
  return run(env, `INSERT INTO model_checks(source,status,checked) VALUES(?,?,?)
    ON CONFLICT(source) DO UPDATE SET status=excluded.status, checked=excluded.checked
    WHERE excluded.checked >= model_checks.checked`, source, status, checked);
}

export async function refreshModels(env) {
  const sources = new Set(Object.entries(pins).map(([model, pin]) => JSON.stringify({
    repo: pin.repo ?? model, revision: pin.revision, file: MODEL_GPUS[model].file, hashes: pin.hashes,
  })));
  const { results } = await env.DB.prepare(
    "SELECT DISTINCT model_source FROM jobs WHERE model_source IS NOT NULL AND endpoint IS NOT NULL AND phase!='removed'"
  ).bind().all();
  for (const row of results) sources.add(row.model_source);
  for (const source of sources) {
    await saveCheck(env, source, await checkSource(JSON.parse(source)));
  }
}
