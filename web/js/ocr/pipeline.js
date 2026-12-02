// Orquestra o OCR: pré-processamento -> N passes do Tesseract -> votação -> dicionário pt-BR.

import { classifyText, normalizeWhitespace } from "../core/text.js";
import { linesToText, voteLines } from "../core/vote.js";
import { validatePrefs } from "../core/prefs.js";
import { getOcrEngine } from "./engine.js";
import { correctLines, preprocess } from "./preprocess.js";

const QUALITY = {
  fast: { variants: 1, passes: 1 },
  balanced: { variants: 2, passes: 2, secondIfBelow: 85 },
  max: { variants: 3, passes: 3 },
};

const MIN_LINE_CONFIDENCE = 30;
// O corretor só troca palavras que NÃO estão no dicionário (ou erros comuns como "voce"), então
// dá para ser mais generoso que o padrão (75): o LSTM costuma dar 80–89 a trocas como "próxinia".
const DICTIONARY_THRESHOLD = 90;

function weightedConfidence(lines) {
  let s = 0;
  let n = 0;
  for (const l of lines) {
    const len = String(l.text || "").replace(/\s+/g, "").length;
    s += (l.confidence || 0) * len;
    n += len;
  }
  return n ? s / n : 0;
}

/** Fração dos caracteres em palavras de confiança < 70 (indica trechos ruins mesmo com média alta). */
function weakShare(result) {
  let weak = 0;
  let total = 0;
  for (const l of result.lines || []) {
    for (const w of l.words || []) {
      const n = String(w.text || "").length;
      total += n;
      if ((w.confidence ?? 0) < 70) weak += n;
    }
  }
  return total ? weak / total : 1;
}

function abortError() {
  return new DOMException("Operação cancelada.", "AbortError");
}
function checkAbort(signal) {
  if (signal?.aborted) throw abortError();
}

async function toBitmap(source) {
  if (typeof ImageBitmap !== "undefined" && source instanceof ImageBitmap) return createImageBitmap(source); // cópia: o original continua do chamador
  if (source instanceof Blob) return createImageBitmap(source, { imageOrientation: "from-image" });
  return createImageBitmap(source); // canvas, ImageData, <img>, VideoFrame
}

async function previewPng(image, maxSide = 1600) {
  try {
    const w0 = image.width;
    const h0 = image.height;
    const s = Math.min(1, maxSide / Math.max(w0, h0));
    const w = Math.max(1, Math.round(w0 * s));
    const h = Math.max(1, Math.round(h0 * s));
    const isImageData = typeof ImageData !== "undefined" && image instanceof ImageData;
    if (typeof OffscreenCanvas !== "undefined") {
      const src = isImageData ? await createImageBitmap(image) : image;
      const canvas = new OffscreenCanvas(w, h);
      canvas.getContext("2d").drawImage(src, 0, 0, w, h);
      if (src !== image) src.close?.();
      return await canvas.convertToBlob({ type: "image/png" });
    }
    if (typeof document === "undefined") return null;
    // sem OffscreenCanvas (WebKit antigo / iOS < 16.4): canvas comum na thread principal
    let src = image;
    if (isImageData) {
      src = document.createElement("canvas");
      src.width = w0;
      src.height = h0;
      src.getContext("2d").putImageData(image, 0, 0);
    }
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    canvas.getContext("2d").drawImage(src, 0, 0, w, h);
    return await new Promise((resolve) => canvas.toBlob((b) => resolve(b), "image/png"));
  } catch {
    return null;
  }
}

/**
 * Lê o texto de uma imagem.
 * @returns {Promise<{ text, textType, confidence, lines, passes, corrected, preview, info, ms }>}
 */
export async function readImage(source, { prefs, signal, onProgress, fastPath = false } = {}) {
  const t0 = performance.now();
  const p = validatePrefs(prefs);
  const q = fastPath ? QUALITY.fast : QUALITY[p.quality] || QUALITY.balanced;
  const report = (stage, progress) => {
    try {
      onProgress?.({ stage, progress });
    } catch {
      /* ignora */
    }
  };
  checkAbort(signal);

  const enginePromise = getOcrEngine({
    languages: p.ocrLanguages,
    onProgress: (e) => report(`ocr:${e.stage}`, e.progress),
  });
  enginePromise.catch(() => {});

  // pré-processamento (OpenCV só quando há detecção de página ou mais de uma variante)
  const pageDetection = !fastPath && p.pageDetection;
  let pre;
  report("preprocess", 0);
  if (pageDetection || q.variants > 1) {
    const bmp = await toBitmap(source);
    pre = await preprocess(bmp, { pageDetection, variants: q.variants, signal });
  } else {
    const bmp = await toBitmap(source);
    pre = { base: bmp, variants: [{ name: "original", image: bmp }], info: { pageFound: false, angle: 0, scale: 1, inverted: false, ms: 0 } };
  }
  report("preprocess", 1);
  checkAbort(signal);

  const engine = await enginePromise;
  checkAbort(signal);

  const results = [];
  const maxPasses = Math.min(q.passes, pre.variants.length);
  for (let i = 0; i < maxPasses; i++) {
    checkAbort(signal);
    if (i === 1 && q.secondIfBelow != null && results[0].confidence >= q.secondIfBelow && weakShare(results[0]) <= 0.03) break;
    report("recognize", i / maxPasses);
    const r = await engine.recognize(pre.variants[i].image, { signal });
    r.variant = pre.variants[i].name;
    results.push(r);
  }
  report("recognize", 1);

  // passes muito piores que o melhor (variante inadequada para a imagem) não votam
  const bestConf = Math.max(...results.map((r) => r.confidence));
  const voters = results.filter((r, i) => i === 0 || r.confidence >= bestConf - 15);
  let { lines, confidence } =
    voters.length > 1 ? voteLines(voters) : { lines: results[0].lines, confidence: results[0].confidence };
  // passe único: descarta linhas-lixo (bordas, manchas) quando há texto confiável na imagem
  if (voters.length === 1 && lines.some((l) => l.confidence >= 60)) {
    const kept = lines.filter((l) => l.confidence >= MIN_LINE_CONFIDENCE);
    if (kept.length !== lines.length) {
      lines = kept;
      confidence = weightedConfidence(kept);
    }
  }

  // dicionário pt-BR nas palavras de baixa confiança
  let corrected = 0;
  if (p.dictionary && p.ocrLanguages.includes("por") && lines.length) {
    checkAbort(signal);
    report("dictionary", 0);
    try {
      lines = await correctLines(lines, { threshold: DICTIONARY_THRESHOLD, signal });
      for (const l of lines) for (const w of l.words || []) if (w.corrected) corrected++;
    } catch (err) {
      if (err?.name === "AbortError") throw err;
      console.warn("[LTTS] dicionário indisponível:", err);
    }
    report("dictionary", 1);
  }

  const text = normalizeWhitespace(linesToText(lines));
  const preview = await previewPng(pre.variants[0].image);
  for (const v of pre.variants) v.image?.close?.();

  return {
    text,
    textType: classifyText(text),
    confidence: Math.round(confidence * 10) / 10,
    lines,
    passes: results.length,
    corrected,
    preview,
    info: { ...pre.info, variants: results.map((r) => ({ name: r.variant, confidence: r.confidence, ms: r.ms })) },
    ms: Math.round(performance.now() - t0),
  };
}
