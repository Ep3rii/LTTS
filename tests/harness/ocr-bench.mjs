// Benchmark de OCR no navegador (Playwright + Edge/Chromium).
// Uso: node tests/harness/ocr-bench.mjs [--modes baseline,balanced,max] [--ids limpo,ruido]
//                                       [--port 8091] [--json saida.json] [--channel msedge|chromium] [--verbose]
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : def;
};
const PORT = Number(arg("port", 8091));
const modes = arg("modes", "baseline,balanced,max").split(",");
const ids = arg("ids", "") ? arg("ids").split(",") : undefined;
const channel = arg("channel", process.env.LTTS_E2E_CHANNEL || "msedge");
const verbose = process.argv.includes("--verbose");

const server = spawn(process.execPath, [resolve(ROOT, "scripts/serve.mjs"), "--port", String(PORT)], { stdio: "pipe" });
await new Promise((res, rej) => {
  server.stdout.on("data", (d) => String(d).includes("LTTS") && res());
  server.on("exit", (c) => rej(new Error(`servidor saiu (${c})`)));
  setTimeout(() => rej(new Error("servidor não respondeu")), 10000);
});

const browser = await chromium.launch(channel === "chromium" ? {} : { channel });
try {
  const page = await browser.newPage();
  page.on("console", (m) => {
    if (m.type() === "error" || m.type() === "warning" || verbose) console.log(`[browser:${m.type()}] ${m.text()}`);
  });
  page.on("pageerror", (e) => console.log(`[pageerror] ${e.message}`));
  await page.goto(`http://127.0.0.1:${PORT}/LTTS/__test__/ocr-bench.html`);
  await page.waitForFunction(() => window.benchReady === true, null, { timeout: 30000 });
  await page.exposeFunction("benchLog", (s) => console.log(s));
  const result = await page.evaluate(
    async ({ modes, ids }) => window.runBench({ modes, ids, log: (s) => window.benchLog(s) }),
    { modes, ids },
  );
  page.setDefaultTimeout(0);

  const { load, rows } = result;
  console.log(`\nCarga: Tesseract ${load.tesseractMs} ms · OpenCV ${load.opencvMs} ms · dicionário ${load.dictionaryMs} ms\n`);
  const scen = [...new Set(rows.map((r) => r.id))];
  const header = `| cenário | ${modes.map((m) => `${m} CER | ${m} ms`).join(" | ")} |`;
  console.log(header);
  console.log(`|${"---|".repeat(1 + modes.length * 2)}`);
  const sums = Object.fromEntries(modes.map((m) => [m, { cer: 0, ms: 0, n: 0 }]));
  for (const id of scen) {
    const cells = modes.map((m) => {
      const r = rows.find((x) => x.id === id && x.mode === m);
      sums[m].cer += r.cer;
      sums[m].ms += r.ms;
      sums[m].n++;
      return `${(r.cer * 100).toFixed(1)}% | ${r.ms}`;
    });
    console.log(`| ${id} | ${cells.join(" | ")} |`);
  }
  console.log(
    `| **média** | ${modes.map((m) => `**${((sums[m].cer / sums[m].n) * 100).toFixed(1)}%** | ${Math.round(sums[m].ms / sums[m].n)}`).join(" | ")} |`,
  );
  if (verbose) {
    for (const r of rows) {
      console.log(`\n--- ${r.id} / ${r.mode} (CER ${(r.cer * 100).toFixed(1)}%) info=${JSON.stringify(r.info)}\n${r.text}`);
    }
  }
  const json = arg("json", "");
  if (json) writeFileSync(json, JSON.stringify(result, null, 2));
} finally {
  await browser.close();
  server.kill();
}
