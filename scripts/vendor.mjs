// Copia bibliotecas de node_modules para web/vendor e baixa os modelos para web/models.
// Uso (só em desenvolvimento, precisa de internet): npm run vendor
// O resultado é commitado: o app publicado não acessa nenhum servidor externo.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NM = join(ROOT, "node_modules");
const WEB = join(ROOT, "web");
const force = process.argv.includes("--force");

function copy(src, dst) {
  mkdirSync(dirname(join(WEB, dst)), { recursive: true });
  cpSync(join(NM, src), join(WEB, dst), { recursive: true });
  console.log(`copiado  ${dst}`);
}

async function download(url, dst, { gzip = false } = {}) {
  const out = join(WEB, dst);
  if (existsSync(out) && !force) return console.log(`existe   ${dst}`);
  mkdirSync(dirname(out), { recursive: true });
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  let buf = Buffer.from(await res.arrayBuffer());
  if (gzip) buf = gzipSync(buf, { level: 9 });
  writeFileSync(out, buf);
  console.log(`baixado  ${dst} (${(buf.length / 1e6).toFixed(1)} MB)`);
}

rmSync(join(WEB, "vendor"), { recursive: true, force: true });

// Tesseract.js (OCR) — núcleo WASM só LSTM (compatível com tessdata_best)
copy("tesseract.js/dist/tesseract.esm.min.js", "vendor/tesseract/tesseract.esm.min.js");
copy("tesseract.js/dist/worker.min.js", "vendor/tesseract/worker.min.js");
// Não usar o núcleo "relaxedsimd": ele não tem DotProductSSE (float), exigido pelo tessdata_best.
for (const f of ["tesseract-core-simd-lstm.wasm.js", "tesseract-core-lstm.wasm.js"]) {
  copy(`tesseract.js-core/${f}`, `vendor/tesseract/core/${f}`);
}

// pdf.js (build legacy: compatível com Safari/iOS mais antigos)
copy("pdfjs-dist/legacy/build/pdf.min.mjs", "vendor/pdfjs/pdf.min.mjs");
copy("pdfjs-dist/legacy/build/pdf.worker.min.mjs", "vendor/pdfjs/pdf.worker.min.mjs");
copy("pdfjs-dist/cmaps", "vendor/pdfjs/cmaps");
copy("pdfjs-dist/standard_fonts", "vendor/pdfjs/standard_fonts");
// Decodificadores WASM (JBIG2, JPEG2000/OpenJPEG, QCMS): comuns em PDFs escaneados
copy("pdfjs-dist/wasm", "vendor/pdfjs/wasm");
copy("pdfjs-dist/iccs", "vendor/pdfjs/iccs"); // perfis de cor ICC (CMYK)
// QuickJS só serve para executar JavaScript embutido em PDFs (desligado no LTTS): não publicar.
for (const f of ["quickjs-eval.js", "quickjs-eval.wasm", "LICENSE_QUICKJS", "LICENSE_PDFJS_QUICKJS"]) {
  rmSync(join(WEB, "vendor/pdfjs/wasm", f), { force: true });
}

// ONNX Runtime Web (voz Piper) — só o backend WASM
copy("onnxruntime-web/dist/ort.wasm.min.mjs", "vendor/ort/ort.wasm.min.mjs");
copy("onnxruntime-web/dist/ort-wasm-simd-threaded.mjs", "vendor/ort/ort-wasm-simd-threaded.mjs");
copy("onnxruntime-web/dist/ort-wasm-simd-threaded.wasm", "vendor/ort/ort-wasm-simd-threaded.wasm");

// OpenCV.js (detecção de página, perspectiva, binarização adaptativa)
copy("@techstark/opencv-js/dist/opencv.js", "vendor/opencv/opencv.js");

// piper_phonemize (espeak-ng em WASM, com dados de todos os idiomas) — fonemas para a voz Piper.
// O módulo ESM (exporta createPiperPhonemize) vem do @mintplex-labs/piper-tts-web e é
// compatível com o .wasm/.data do @diffusionstudio/piper-wasm@1.0.0.
copy("@mintplex-labs/piper-tts-web/dist/piper-o91UDS6e.js", "vendor/piper/piper_phonemize.mjs");
copy("@diffusionstudio/piper-wasm/build/piper_phonemize.wasm", "vendor/piper/piper_phonemize.wasm");
copy("@diffusionstudio/piper-wasm/build/piper_phonemize.data", "vendor/piper/piper_phonemize.data");

// Remove comentários sourceMappingURL dos JS copiados (os .map não são publicados:
// evitaria 404 no console quando o DevTools está aberto).
for (const f of [
  "vendor/tesseract/tesseract.esm.min.js",
  "vendor/tesseract/worker.min.js",
  "vendor/ort/ort.wasm.min.mjs",
  "vendor/pdfjs/pdf.min.mjs",
  "vendor/pdfjs/pdf.worker.min.mjs",
]) {
  const p = join(WEB, f);
  const src = readFileSync(p, "utf8");
  const out = src.replace(/\n?\/\/[#@] sourceMappingURL=\S+\s*$/, "\n");
  if (out !== src) writeFileSync(p, out);
}

// Modelos
const TESS = "https://raw.githubusercontent.com/tesseract-ocr/tessdata_best/main";
await download(`${TESS}/por.traineddata`, "models/tesseract/por.traineddata.gz", { gzip: true });
await download(`${TESS}/eng.traineddata`, "models/tesseract/eng.traineddata.gz", { gzip: true });

const PIPER = "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/pt/pt_BR/faber/medium";
await download(`${PIPER}/pt_BR-faber-medium.onnx`, "models/piper/pt_BR-faber-medium.onnx");
await download(`${PIPER}/pt_BR-faber-medium.onnx.json`, "models/piper/pt_BR-faber-medium.onnx.json");

const FREQ = "https://raw.githubusercontent.com/hermitdave/FrequencyWords/master/content/2018/pt_br";
await download(`${FREQ}/pt_br_50k.txt`, "models/dict/pt_br_50k.txt");

// Manifesto com tamanho e SHA-256 (usado pelo service worker e pela tela de "Dados offline")
const files = [
  "models/tesseract/por.traineddata.gz",
  "models/tesseract/eng.traineddata.gz",
  "models/piper/pt_BR-faber-medium.onnx",
  "models/piper/pt_BR-faber-medium.onnx.json",
  "models/dict/pt_br_50k.txt",
].map((p) => {
  const buf = readFileSync(join(WEB, p));
  return { path: p, bytes: statSync(join(WEB, p)).size, sha256: createHash("sha256").update(buf).digest("hex") };
});
writeFileSync(join(WEB, "models/manifest.json"), `${JSON.stringify({ files }, null, 2)}\n`);
console.log("ok: models/manifest.json");
