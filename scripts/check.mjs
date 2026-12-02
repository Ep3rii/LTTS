// Verificações estáticas do PWA (sem navegador). Uso: npm run check
// Sai com código 1 se houver erro; avisos não falham.
//
//  1. ids usados pelo JS de web/js/ui (getElementById, querySelector("#id"), helpers de dom.js)
//     e por atributos do index.html (for, aria-*, href="#id") existem no index.html
//     (ou são criados pelo próprio JS: el.id = "x" / id="x" em templates).
//  2. Nenhuma URL http(s) externa em web/ fora de vendor/ e models/ (comentários são ignorados;
//     namespaces XML do W3C são permitidos).
//  3. vendor/: lista as URLs externas encontradas e garante que as que seriam carregadas em
//     runtime por padrão estão neutralizadas pela nossa configuração (ver VENDOR_GUARDS).
//  4. Tamanho: erro se arquivo > 100 MB (limite do GitHub); lista os > 50 MB (aviso no push).
//  5. manifest.webmanifest válido: campos, ícones existentes com o tamanho declarado,
//     maskable, share_target e shortcuts.
//  6. sw.js contém __BUILD__ e a lista SHELL bate com os arquivos reais de web/js e web/css;
//     todo item do SHELL existe.
//  7. Imports relativos dos módulos de web/js e src/href locais do index.html existem.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WEB = join(ROOT, "web");
const MB = 1024 * 1024;

const errors = [];
const warnings = [];
const notes = [];
const err = (m) => errors.push(m);
const warn = (m) => warnings.push(m);
const toPosix = (p) => p.split(sep).join("/");
const rel = (p) => toPosix(relative(ROOT, p));

function walk(dir, skip = () => false) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (skip(p, ent)) continue;
    if (ent.isDirectory()) out.push(...walk(p, skip));
    else out.push(p);
  }
  return out;
}
const read = (p) => readFileSync(p, "utf8");

// Remove comentários de JS/CSS (aproximado, mas respeita strings e template literals simples).
function stripJsComments(src) {
  let out = "";
  let i = 0;
  let quote = null;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (quote) {
      out += c;
      if (c === "\\") {
        out += n ?? "";
        i += 2;
        continue;
      }
      if (c === quote) quote = null;
      i++;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      out += c;
      i++;
      continue;
    }
    if (c === "/" && n === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
      continue;
    }
    if (c === "/" && n === "/" && src[i - 1] !== ":") {
      const end = src.indexOf("\n", i);
      i = end < 0 ? src.length : end;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}
const stripHtmlComments = (s) => s.replace(/<!--[\s\S]*?-->/g, "");

const webFiles = walk(WEB);
const appFiles = webFiles.filter((p) => {
  const r = toPosix(relative(WEB, p));
  return !r.startsWith("vendor/") && !r.startsWith("models/");
});
const indexPath = join(WEB, "index.html");
const indexHtml = existsSync(indexPath) ? read(indexPath) : null;
if (!indexHtml) err("web/index.html não existe");

// ---------------------------------------------------------------- 1. ids
{
  const jsFiles = appFiles.filter((p) => /\.(m?js)$/.test(p) && toPosix(relative(WEB, p)).startsWith("js/"));
  const uiFiles = jsFiles.filter((p) => toPosix(relative(WEB, p)).startsWith("js/ui/") || toPosix(relative(WEB, p)) === "js/main.js");
  const html = indexHtml ? stripHtmlComments(indexHtml) : "";
  const defined = new Set();
  for (const m of html.matchAll(/\sid\s*=\s*["']([^"']+)["']/g)) defined.add(m[1]);
  // ids criados pelo próprio JS
  for (const f of jsFiles) {
    const src = stripJsComments(read(f));
    for (const m of src.matchAll(/\.id\s*=\s*["'`]([\w-]+)["'`]/g)) defined.add(m[1]);
    for (const m of src.matchAll(/\bid\s*=\s*\\?["']([\w-]+)\\?["']/g)) defined.add(m[1]);
    for (const m of src.matchAll(/setAttribute\(\s*["']id["']\s*,\s*["'`]([\w-]+)["'`]/g)) defined.add(m[1]);
    for (const m of src.matchAll(/\bid\s*:\s*["']([\w-]+)["']/g)) defined.add(m[1]); // h("div", { id: "x" })
  }
  const used = new Map(); // id -> [arquivo]
  const addUse = (id, where) => {
    if (!used.has(id)) used.set(id, new Set());
    used.get(id).add(where);
  };
  // Nomes de helpers de dom.js que recebem um id (ex.: byId("x"), $id("x")).
  // dom.js do LTTS exporta $(id) — sem "#".
  const ID_HELPERS = ["getElementById", "byId", "\\$", "\\$id", "elById", "getById"];
  const helperRe = new RegExp(`(?<![\\w$])(?:${ID_HELPERS.join("|")})\\(\\s*["'\`]([\\w-]+)["'\`]`, "g");
  const isColor = (s) => /^[0-9a-f]{3,8}$/i.test(s);
  for (const f of uiFiles) {
    const src = stripJsComments(read(f));
    const where = rel(f);
    for (const m of src.matchAll(helperRe)) addUse(m[1], where);
    // Seletores literais começando com #id (querySelector, $, qs, closest, matches...)
    for (const m of src.matchAll(/\(\s*["'`]#([A-Za-z][\w-]*)(?=[\s"'`.,:\[>~+)])/g)) {
      if (!isColor(m[1])) addUse(m[1], where);
    }
  }
  // Atributos do HTML que apontam para ids
  for (const m of html.matchAll(/\s(for|aria-labelledby|aria-describedby|aria-controls|aria-owns|list|form|popovertarget|commandfor)\s*=\s*["']([^"']+)["']/g)) {
    for (const id of m[2].split(/\s+/).filter(Boolean)) addUse(id, `index.html [${m[1]}]`);
  }
  for (const m of html.matchAll(/\shref\s*=\s*["']#([\w-]+)["']/g)) addUse(m[1], "index.html [href]");
  let missing = 0;
  for (const [id, files] of [...used].sort()) {
    if (!defined.has(id)) {
      missing++;
      err(`id "${id}" usado em ${[...files].join(", ")} não existe no index.html`);
    }
  }
  notes.push(`ids: ${used.size} referenciados, ${defined.size} definidos, ${missing} faltando`);
  // ids duplicados no HTML
  const seen = new Map();
  for (const m of html.matchAll(/\sid\s*=\s*["']([^"']+)["']/g)) seen.set(m[1], (seen.get(m[1]) || 0) + 1);
  for (const [id, n] of seen) if (n > 1) err(`id "${id}" duplicado no index.html (${n}×)`);
}

// ---------------------------------------------------------------- 2. URLs externas no app
const URL_RE = /\bhttps?:\/\/[^\s"'`)<>\\]+/g;
const ALLOWED_URL = [/^https?:\/\/www\.w3\.org\//]; // namespaces XML (SVG, XHTML, XLink)
{
  for (const f of appFiles) {
    const ext = extname(f).toLowerCase();
    if (![".html", ".js", ".mjs", ".css", ".json", ".webmanifest", ".svg", ".txt"].includes(ext)) continue;
    let src = read(f);
    if (ext === ".html" || ext === ".svg") src = stripHtmlComments(src);
    if (ext === ".js" || ext === ".mjs" || ext === ".css") src = stripJsComments(src);
    if (ext === ".html") {
      // comentários dentro de <script>/<style> inline
      src = src.replace(/(<(script|style)\b[^>]*>)([\s\S]*?)(<\/\2>)/gi, (_, a, _t, body, b) => a + stripJsComments(body) + b);
    }
    for (const m of src.matchAll(URL_RE)) {
      if (ALLOWED_URL.some((re) => re.test(m[0]))) continue;
      err(`URL externa em ${rel(f)}: ${m[0]}`);
    }
  }
}

// ---------------------------------------------------------------- 3. URLs em vendor/
// Cada biblioteca com URL remota *padrão* precisa que o nosso código passe o caminho local.
// O guarda procura o padrão em todo web/js (o arquivo exato pode mudar).
const VENDOR_GUARDS = [
  {
    lib: "tesseract.js",
    why: "workerPath/corePath têm padrão em cdn.jsdelivr.net e langPath em tessdata (jsdelivr); passamos caminhos locais",
    patterns: [/\bworkerPath\b/, /\bcorePath\b/, /\blangPath\b/],
  },
  {
    lib: "tesseract.js",
    why: "workerBlobURL: false evita o importScripts de URL externa dentro de um blob",
    patterns: [/workerBlobURL\s*:\s*false/],
  },
  {
    lib: "pdf.js",
    why: "worker, cMaps e fontes padrão sempre locais (workerSrc, cMapUrl, standardFontDataUrl)",
    patterns: [/\bworkerSrc\b|\bworkerPort\b/, /\bcMapUrl\b/, /\bstandardFontDataUrl\b/],
  },
  {
    lib: "onnxruntime-web",
    why: "ort.env.wasm.wasmPaths aponta para vendor/ort/ (o padrão seria relativo ao módulo ou CDN)",
    patterns: [/\bwasmPaths\b/],
  },
  {
    lib: "piper_phonemize",
    why: "locateFile resolve .wasm/.data em vendor/piper/",
    patterns: [/\blocateFile\b/],
  },
];
{
  const vendorDir = join(WEB, "vendor");
  const vendorText = walk(vendorDir).filter((p) => /\.(m?js|json|css|html)$/.test(p));
  const summary = [];
  for (const f of vendorText) {
    const buf = readFileSync(f);
    const src = buf.toString("latin1");
    const found = new Map();
    for (const m of src.matchAll(URL_RE)) {
      const u = m[0].replace(/[^\x21-\x7e][\s\S]*$/, "").replace(/[.,;]+$/, "");
      found.set(u, (found.get(u) || 0) + 1);
    }
    if (found.size) summary.push({ file: rel(f), urls: [...found].sort((a, b) => b[1] - a[1]) });
  }
  const runtimeRisky = /cdn\.jsdelivr\.net|unpkg\.com|cdnjs|huggingface\.co|githubusercontent|tessdata\.projectnaptha\.com/;
  const ourJs = appFiles
    .filter((p) => /\.m?js$/.test(p) && toPosix(relative(WEB, p)).startsWith("js/"))
    .map((p) => stripJsComments(read(p)))
    .join("\n");
  const jsReady = ourJs.trim().length > 0;
  notes.push("URLs externas em web/vendor (informativo — só comentários/licenças/strings internas, exceto as marcadas [runtime]):");
  for (const { file, urls } of summary) {
    const shown = urls.slice(0, 6).map(([u, n]) => `${runtimeRisky.test(u) ? "[runtime] " : ""}${u}${n > 1 ? ` ×${n}` : ""}`);
    notes.push(`  ${file}: ${shown.join(" | ")}${urls.length > 6 ? ` (+${urls.length - 6})` : ""}`);
  }
  const needs = new Set();
  for (const { file, urls } of summary) {
    if (!urls.some(([u]) => runtimeRisky.test(u))) continue;
    if (file.includes("/tesseract/")) needs.add("tesseract.js");
  }
  needs.add("pdf.js").add("onnxruntime-web").add("piper_phonemize");
  for (const g of VENDOR_GUARDS) {
    if (!needs.has(g.lib)) continue;
    const ok = g.patterns.every((re) => re.test(ourJs));
    if (ok) notes.push(`  ok: ${g.lib} — ${g.why}`);
    else if (!jsReady) warn(`${g.lib}: web/js ainda vazio — não deu para conferir (${g.why})`);
    else err(`${g.lib}: configuração local ausente em web/js (${g.why}); esperado: ${g.patterns.map(String).join(", ")}`);
  }
}

// ---------------------------------------------------------------- 4. tamanhos
{
  // Arquivos que iriam para o repositório: versionados + não ignorados (git ls-files).
  let all;
  try {
    const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ROOT, maxBuffer: 64 * MB });
    all = out.toString("utf8").split("\0").filter(Boolean).map((r) => join(ROOT, r)).filter((p) => existsSync(p));
  } catch {
    const skipDirs = new Set(["node_modules", ".git", "test-results", "playwright-report", "blob-report", ".venv", "coverage"]);
    all = walk(ROOT, (p, ent) => ent.isDirectory() && skipDirs.has(ent.name));
  }
  const big = [];
  let webTotal = 0;
  for (const f of all) {
    const size = statSync(f).size;
    if (f.startsWith(WEB + sep)) webTotal += size;
    if (size > 100 * MB) err(`${rel(f)} tem ${(size / MB).toFixed(1)} MB (> 100 MB: o GitHub recusa o push)`);
    else if (size > 50 * MB) big.push(`${rel(f)} (${(size / MB).toFixed(1)} MB)`);
  }
  for (const b of big) warn(`arquivo > 50 MB (o GitHub avisa no push): ${b}`);
  notes.push(`web/ total: ${(webTotal / MB).toFixed(1)} MB (limite do Pages: 1 GB)`);
  if (webTotal > 1000 * MB) err("web/ passa de 1 GB (limite do GitHub Pages)");
}

// ---------------------------------------------------------------- 5. manifest
function pngSize(p) {
  const b = readFileSync(p);
  if (b.length < 24 || b.readUInt32BE(0) !== 0x89504e47) return null;
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
}
{
  const mp = join(WEB, "manifest.webmanifest");
  let m = null;
  try {
    m = JSON.parse(read(mp));
  } catch (e) {
    err(`manifest.webmanifest inválido: ${e.message}`);
  }
  if (m) {
    const expect = {
      name: "LTTS — Leitor de Texto",
      short_name: "LTTS",
      start_url: "./?source=pwa",
      scope: "./",
      id: "./",
      display: "standalone",
      lang: "pt-BR",
    };
    for (const [k, v] of Object.entries(expect)) if (m[k] !== v) err(`manifest.${k} deveria ser ${JSON.stringify(v)} (é ${JSON.stringify(m[k])})`);
    for (const k of ["theme_color", "background_color"]) if (!/^#[0-9a-f]{6}$/i.test(m[k] || "")) err(`manifest.${k} ausente/inválido`);
    const icons = Array.isArray(m.icons) ? m.icons : [];
    const has = (size, purpose) => icons.some((i) => i.sizes === size && (i.purpose || "any").split(/\s+/).includes(purpose) && i.type === "image/png");
    if (!has("192x192", "any")) err("manifest: falta ícone 192x192 PNG (any)");
    if (!has("512x512", "any")) err("manifest: falta ícone 512x512 PNG (any)");
    if (!has("512x512", "maskable")) err("manifest: falta ícone 512x512 PNG maskable");
    const checkIcon = (i, ctx) => {
      const f = join(WEB, i.src);
      if (/^[a-z]+:|^\//i.test(i.src)) return err(`${ctx}: src deve ser relativo (${i.src})`);
      if (!existsSync(f)) return err(`${ctx}: ${i.src} não existe`);
      if (i.type === "image/png") {
        const s = pngSize(f);
        const [w, h] = (i.sizes || "").split("x").map(Number);
        if (!s || s[0] !== w || s[1] !== h) err(`${ctx}: ${i.src} tem ${s ? s.join("x") : "?"}, declarado ${i.sizes}`);
      }
    };
    icons.forEach((i) => checkIcon(i, "manifest.icons"));
    const st = m.share_target;
    if (!st) err("manifest: falta share_target");
    else {
      if (st.action !== "./share-target") err('share_target.action deveria ser "./share-target"');
      if (st.method !== "POST") err("share_target.method deveria ser POST");
      if (st.enctype !== "multipart/form-data") err("share_target.enctype deveria ser multipart/form-data");
      const files = st.params?.files;
      const f0 = Array.isArray(files) ? files[0] : files;
      if (!f0 || f0.name !== "files") err('share_target.params.files[0].name deveria ser "files"');
      else {
        const acc = [].concat(f0.accept || []);
        for (const a of ["image/*", "application/pdf"]) if (!acc.includes(a)) err(`share_target aceita ${a}?`);
      }
    }
    const sc = Array.isArray(m.shortcuts) ? m.shortcuts : [];
    for (const tab of ["camera", "images", "pdf", "history"]) {
      if (!sc.some((s) => s.url === `./?tab=${tab}` && s.name)) err(`manifest.shortcuts: falta ./?tab=${tab}`);
    }
    sc.forEach((s, i) => (s.icons || []).forEach((ic) => checkIcon(ic, `shortcuts[${i}].icons`)));
    for (const f of ["icons/apple-touch-icon.png", "icons/icon.svg"]) if (!existsSync(join(WEB, f))) err(`web/${f} não existe`);
    const at = join(WEB, "icons/apple-touch-icon.png");
    if (existsSync(at)) {
      const s = pngSize(at);
      if (!s || s[0] !== 180 || s[1] !== 180) err("apple-touch-icon.png deveria ter 180x180");
    }
  }
  if (indexHtml && !/<link[^>]+rel=["']manifest["'][^>]+href=["']\.?\/?manifest\.webmanifest["']|<link[^>]+href=["']\.?\/?manifest\.webmanifest["'][^>]+rel=["']manifest["']/.test(indexHtml)) {
    err('index.html não tem <link rel="manifest" href="manifest.webmanifest">');
  }
}

// ---------------------------------------------------------------- 6. sw.js
{
  const swp = join(WEB, "sw.js");
  if (!existsSync(swp)) err("web/sw.js não existe");
  else {
    const sw = read(swp);
    if (!/const VERSION = "__BUILD__"/.test(sw)) err('sw.js deve conter const VERSION = "__BUILD__" (o deploy substitui)');
    const listSrc = sw.match(/const SHELL = \[([\s\S]*?)\];/);
    if (!listSrc) err("sw.js: lista SHELL não encontrada");
    else {
      const entries = [...stripJsComments(listSrc[1]).matchAll(/["']([^"']+)["']/g)].map((x) => x[1]);
      const dup = entries.filter((e, i) => entries.indexOf(e) !== i);
      if (dup.length) err(`sw.js SHELL com itens repetidos: ${dup.join(", ")}`);
      for (const e of entries) {
        const p = e === "./" ? "index.html" : posix.normalize(e.replace(/^\.\//, ""));
        if (!existsSync(join(WEB, p))) err(`sw.js SHELL: ${e} não existe em web/`);
      }
      const actual = appFiles
        .map((p) => toPosix(relative(WEB, p)))
        .filter((r) => (r.startsWith("js/") && /\.m?js$/.test(r)) || (r.startsWith("css/") && r.endsWith(".css")))
        .map((r) => `./${r}`);
      for (const a of actual) if (!entries.includes(a)) err(`sw.js SHELL não inclui ${a} (adicione entre SHELL-FILES-BEGIN/END)`);
      notes.push(`sw.js SHELL: ${entries.length} itens; web/js+css: ${actual.length} arquivos`);
    }
  }
}

// ---------------------------------------------------------------- 7. referências locais
{
  const jsFiles = appFiles.filter((p) => /\.m?js$/.test(p));
  for (const f of jsFiles) {
    const src = stripJsComments(read(f));
    const specs = [
      ...src.matchAll(/\bimport\s+(?:[\w*{}\s,$]+\s+from\s+)?["'](\.{1,2}\/[^"']+)["']/g),
      ...src.matchAll(/\bexport\s+[\w*{}\s,$]+\s+from\s+["'](\.{1,2}\/[^"']+)["']/g),
      ...src.matchAll(/\bimport\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g),
      ...src.matchAll(/new URL\(\s*["'](\.{1,2}\/[^"'?#]+)["']\s*,\s*import\.meta\.url\s*\)/g),
    ].map((m) => m[1]);
    for (const s of specs) {
      if (s.endsWith("/")) continue;
      const target = resolve(dirname(f), s);
      if (!existsSync(target)) err(`${rel(f)}: referência "${s}" não existe`);
    }
  }
  if (indexHtml) {
    const html = stripHtmlComments(indexHtml);
    for (const m of html.matchAll(/\s(?:src|href)\s*=\s*["']([^"'#]+)["']/g)) {
      const u = m[1].split(/[?#]/)[0];
      if (!u || /^[a-z][a-z0-9+.-]*:/i.test(u) || u === "./" || u === ".") continue;
      if (u.startsWith("/")) {
        err(`index.html: caminho absoluto "${m[1]}" (use relativo — o site vive em /LTTS/)`);
        continue;
      }
      if (!existsSync(join(WEB, u))) err(`index.html: "${m[1]}" não existe`);
    }
  }
}

// ---------------------------------------------------------------- saída
for (const n of notes) console.log(n);
for (const w of warnings) console.warn(`AVISO: ${w}`);
for (const e of errors) console.error(`ERRO: ${e}`);
console.log(`\ncheck: ${errors.length} erro(s), ${warnings.length} aviso(s)`);
process.exit(errors.length ? 1 : 0);
