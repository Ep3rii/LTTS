// Servidor estático mínimo para desenvolvimento e testes E2E.
// Simula o GitHub Pages: serve web/ sob o prefixo /LTTS/ (mesmo caminho do site publicado),
// sem cabeçalhos especiais (o Pages não permite COOP/COEP).
// Uso: node scripts/serve.mjs [--port 8080]
import { createReadStream, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "web");
const HARNESS = resolve(dirname(fileURLToPath(import.meta.url)), "..", "tests", "harness");
const BASE = "/LTTS/";
const portArg = process.argv.indexOf("--port");
const PORT = Number(portArg > -1 ? process.argv[portArg + 1] : process.env.PORT || 8080);

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".onnx": "application/octet-stream",
  ".data": "application/octet-stream",
  ".gz": "application/gzip",
  ".txt": "text/plain; charset=utf-8",
  ".bcmap": "application/octet-stream",
  ".pfb": "application/octet-stream",
  ".ttf": "font/ttf",
};

createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/" || url.pathname === "/LTTS") {
    res.writeHead(301, { Location: BASE }).end();
    return;
  }
  if (!url.pathname.startsWith(BASE)) {
    res.writeHead(404).end("404");
    return;
  }
  let rel = decodeURIComponent(url.pathname.slice(BASE.length));
  if (rel === "" || rel.endsWith("/")) rel += "index.html";
  // Páginas de teste (só em dev/E2E, nunca publicadas): /LTTS/__test__/* -> tests/harness/*
  const root = rel.startsWith("__test__/") ? HARNESS : ROOT;
  if (root === HARNESS) rel = rel.slice("__test__/".length);
  const file = normalize(join(root, rel));
  if (!file.startsWith(root)) {
    res.writeHead(403).end("403");
    return;
  }
  let st;
  try {
    st = statSync(file);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain" }).end("404");
    return;
  }
  if (st.isDirectory()) {
    res.writeHead(301, { Location: `${url.pathname}/` }).end();
    return;
  }
  res.writeHead(200, {
    "Content-Type": TYPES[extname(file).toLowerCase()] || "application/octet-stream",
    "Content-Length": st.size,
    "Cache-Control": "no-cache",
  });
  if (req.method === "HEAD") return res.end();
  createReadStream(file).pipe(res);
}).listen(PORT, "127.0.0.1", () => {
  console.log(`LTTS (dev) em http://127.0.0.1:${PORT}${BASE}`);
});
