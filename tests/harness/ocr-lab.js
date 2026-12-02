// Laboratório de OCR: mostra as variantes do pré-processamento e o resultado do pipeline.
import { readImage } from "../js/ocr/pipeline.js";
import { preprocess } from "../js/ocr/preprocess.js";
import { SCENARIOS, cer, makeImages } from "./ocr-bench.js";

const $ = (id) => document.getElementById(id);
let current = null; // { blob, truth? }

for (const s of SCENARIOS) $("scenario").append(new Option(s.label, s.id));

function figure(src, caption) {
  const f = document.createElement("figure");
  const img = document.createElement("img");
  img.src = src;
  img.alt = caption;
  const cap = document.createElement("figcaption");
  cap.textContent = caption;
  f.append(img, cap);
  $("images").append(f);
}

async function imageToUrl(image) {
  const c = new OffscreenCanvas(image.width, image.height);
  const ctx = c.getContext("2d");
  if (image instanceof ImageData) ctx.putImageData(image, 0, 0);
  else ctx.drawImage(image, 0, 0);
  return URL.createObjectURL(await c.convertToBlob({ type: "image/png" }));
}

/** Para testes automatizados: devolve PNGs (data URL) das variantes. */
window.labVariants = async (scenarioId, opts = {}) => {
  const [img] = await makeImages([scenarioId]);
  const pre = await preprocess(await createImageBitmap(img.blob), opts);
  const out = [];
  for (const v of pre.variants) {
    const blob = await (await fetch(await imageToUrl(v.image))).blob();
    out.push({ name: v.name, dataUrl: await new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(blob); }) });
  }
  return { info: pre.info, variants: out, original: await new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(img.blob); }) };
};

$("file").onchange = () => {
  const f = $("file").files[0];
  if (f) current = { blob: f };
  $("scenario").value = "";
};
$("scenario").onchange = async () => {
  if (!$("scenario").value) return;
  const [img] = await makeImages([$("scenario").value]);
  current = { blob: img.blob, truth: img.truth };
};

$("run").onclick = async () => {
  if (!current) return;
  $("images").textContent = "";
  $("info").textContent = "Lendo…";
  figure(URL.createObjectURL(current.blob), "original");
  const prefs = {
    quality: $("quality").value,
    pageDetection: $("page").checked,
    dictionary: $("dict").checked,
  };
  const variants = { fast: 1, balanced: 2, max: 3 }[prefs.quality];
  if (!$("fastPath").checked) {
    const pre = await preprocess(await createImageBitmap(current.blob), { pageDetection: prefs.pageDetection, variants });
    for (const v of pre.variants) figure(await imageToUrl(v.image), v.name);
  }
  const r = await readImage(current.blob, {
    prefs,
    fastPath: $("fastPath").checked,
    onProgress: (p) => ($("info").textContent = `${p.stage} ${Math.round(p.progress * 100)}%`),
  });
  $("text").value = r.text;
  const extra = current.truth ? `\nCER: ${(cer(current.truth, r.text) * 100).toFixed(1)}%` : "";
  $("info").textContent =
    `tipo: ${r.textType} · confiança: ${r.confidence} · passes: ${r.passes} · corrigidas: ${r.corrected} · ${r.ms} ms${extra}\n` +
    JSON.stringify(r.info, null, 2);
};
