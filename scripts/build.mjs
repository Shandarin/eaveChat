import { mkdir, writeFile, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { build } from "vite";
await rm("build", { recursive: true, force: true });
await mkdir("build");
for (const name of ["chat"]) {
  const result = await build({
    configFile: false,
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: {
      write: false,
      target: "es2022",
      minify: "esbuild",
      cssCodeSplit: false,
      lib: { entry: "web/" + name + ".jsx", formats: ["iife"], name: "EaveUI" },
      rollupOptions: {
        output: { inlineDynamicImports: true },
        onwarn(warning, warn) {
          // The chat bundle runs entirely in the browser.
          if (warning.code === "MODULE_LEVEL_DIRECTIVE" && warning.message.includes('"use client"')) return;
          warn(warning);
        },
      },
    },
  });
  const output = (Array.isArray(result) ? result[0] : result).output;
  const css = output
    .filter((f) => f.type === "asset" && f.fileName.endsWith(".css"))
    .map((f) => f.source)
    .join("\n");
  const js = output.find((f) => f.type === "chunk" && f.isEntry).code;
  const icon = (await readFile("web/icon.png")).toString("base64");
  const touchIcon = (await readFile("web/apple-touch-icon.png")).toString("base64");
  const html =
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>EaveChat</title><link rel="icon" type="image/png" href="/icon.png"><link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png"><style>' +
    css +
    '</style></head><body><div id="root"></div><script defer src="/app.js"></script></body></html>';
  await writeFile(
    "build/" + name + "-page.mjs",
    "export const page=" + JSON.stringify({ html, js, icon, touchIcon }) + ";\n",
  );
}
const folder = path.resolve("build/tenant");
execFileSync(
  process.execPath,
  [
    "node_modules/wrangler/bin/wrangler.js",
    "deploy",
    "--dry-run",
    "--config",
    "chat/wrangler.jsonc",
    "--outdir",
    folder,
    "--minify",
  ],
  { stdio: "inherit" },
);
const modules = [];
async function walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(file);
      continue;
    }
    const types = {
      ".js": "application/javascript+module",
      ".mjs": "application/javascript+module",
      ".wasm": "application/wasm",
      ".bin": "application/octet-stream",
      ".txt": "text/plain",
    };
    const type = types[path.extname(file)];
    if (!type) continue;
    modules.push({
      name: path.relative(folder, file).split(path.sep).join("/"),
      type,
      data: (await readFile(file)).toString("base64"),
    });
  }
}
await walk(folder);
if (!modules.some((m) => m.name === "agent.js")) {
  const main = modules.find((m) => m.name === "agent.mjs");
  if (!main)
    throw Error("Wrangler did not emit the expected agent entry module");
  main.name = "agent.js";
}
await writeFile(
  "build/tenant-modules.mjs",
  "export const modules=" + JSON.stringify(modules) + ";\n",
);
console.log("EaveChat tenant and installer assets built.");
