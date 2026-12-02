// Sobe o servidor de dev (se ainda não estiver no ar) e abre o navegador para os scripts de verificação.
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export async function startServer(port) {
  const base = `http://127.0.0.1:${port}/LTTS/`;
  try {
    if ((await fetch(base + "__test__/tts-lab.html")).ok) return { base, close() {} };
  } catch {
    /* não está rodando */
  }
  const child = spawn(process.execPath, [resolve(ROOT, "scripts/serve.mjs"), "--port", String(port)], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise((r) => child.stdout.once("data", r));
  return { base, close: () => child.kill() };
}

export async function launch() {
  const { chromium } = await import("@playwright/test");
  const channel = process.env.LTTS_E2E_CHANNEL ?? "msedge";
  return chromium.launch({
    channel: channel || undefined,
    args: ["--autoplay-policy=no-user-gesture-required"],
  });
}

export function checker() {
  return (cond, msg) => {
    console.log(`${cond ? "OK   " : "FALHA"} ${msg}`);
    if (!cond) process.exitCode = 1;
  };
}
