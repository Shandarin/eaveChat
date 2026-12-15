// Run only the local suites. Never load live deployment credentials.
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const worker = fileURLToPath(new URL("../",import.meta.url));
const pages = resolve(worker,"../eaveChat-page");
const root = join(worker,"build","e2e",new Date().toISOString().replaceAll(":","-"));
const suites = [
  [pages,"deployment","部署与管理"], [pages,"auth","登录与账号"],
  [worker,"chat","聊天与隐私"], [worker,"chat-recovery","断线与恢复"],
  [worker,"health","模型与账户诊断"],
];
const env = {...process.env,E2E_HEADED:"1"};
function run(cwd,args) {
  const result = spawnSync(process.execPath,args,{cwd,env,stdio:"inherit"});
  if (result.error) throw result.error;
  return result.status === 0;
}
if (!run(pages,["node_modules/vite/bin/vite.js","build"]) || !run(worker,["scripts/build.mjs"])) process.exit(1);
console.log(root);
let html = `<!doctype html><html lang="zh"><meta charset="UTF-8"><meta name="viewport" content="width=device-width">
<title>EaveChat E2E</title><style>body{font:16px system-ui;background:#f3f5f8;color:#183143;margin:4%}
section{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(310px,100%),1fr));gap:16px}
a{background:white;padding:12px;border-radius:12px;color:inherit;text-decoration:none}
img{width:100%;height:290px;object-fit:contain;display:block;margin-bottom:12px}small{color:#47617a}</style>
<h1>EaveChat · E2E</h1><small>点击缩略图查看原图</small>`;
for (const [cwd,id,title] of suites) {
  env.E2E_DIR = join(root,id);
  mkdirSync(env.E2E_DIR,{recursive:true});
  const ok = run(cwd,["tests/"+id+".browser.mjs"]);
  const files = readdirSync(env.E2E_DIR).filter(f=>f.endsWith(".png")).sort();
  if (!ok || !files.length) process.exitCode = 1;
  html += `<h2>${title} · ${ok && files.length ? "通过" : "未通过"} · ${files.length} 张</h2><section>`;
  for (const file of files) {
    const url = id+"/"+encodeURIComponent(file);
    html += `<a href="${url}"><img loading="lazy" src="${url}">${file.slice(0,-4)}</a>`;
  }
  html += "</section>";
  writeFileSync(join(root,"index.html"),html);
}
