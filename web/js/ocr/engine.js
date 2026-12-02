// Cliente do Tesseract.js (v7). A interface roda na thread principal; o reconhecimento acontece
// no Web Worker do próprio tesseract.js. Modelos: tessdata_best (LSTM float) em models/tesseract/.

const BASE = new URL("../../", import.meta.url); // raiz do app (web/)
const VENDOR = new URL("vendor/tesseract/", BASE);

// Módulo WASM mínimo com instrução SIMD (v128) — o mesmo teste do wasm-feature-detect.
const SIMD_PROBE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
]);

export function supportsSimd() {
  try {
    return typeof WebAssembly === "object" && WebAssembly.validate(SIMD_PROBE);
  } catch {
    return false;
  }
}

// Parâmetros do Tesseract usados em todos os reconhecimentos.
export const DEFAULT_PARAMS = {
  tessedit_pageseg_mode: "3", // segmentação automática (colunas, blocos)
  preserve_interword_spaces: "1",
  user_defined_dpi: "300",
};

const engines = new Map();

function normalizeLangs(languages) {
  const list = String(languages || "por+eng")
    .split(/[+,\s]+/)
    .map((s) => s.trim())
    .filter((s) => s === "por" || s === "eng");
  return list.length ? [...new Set(list)] : ["por", "eng"];
}

function abortError() {
  return new DOMException("Operação cancelada.", "AbortError");
}

/** Converte a entrada em algo que o tesseract.js aceita (bytes PNM sem compressão, ou o Blob). */
async function toTesseractInput(image) {
  if (image instanceof Blob) return image;
  if (image instanceof Uint8Array) return image;
  let imageData = null;
  if (typeof ImageData !== "undefined" && image instanceof ImageData) imageData = image;
  else if (image && image.data && image.width && image.height && image.data.length === image.width * image.height * 4) {
    imageData = image; // objeto tipo ImageData vindo de um worker
  } else if (image && image.width && image.height) {
    // ImageBitmap, canvas, OffscreenCanvas, <img>, VideoFrame
    const w = image.width;
    const h = image.height;
    const canvas =
      typeof OffscreenCanvas !== "undefined"
        ? new OffscreenCanvas(w, h)
        : Object.assign(document.createElement("canvas"), { width: w, height: h });
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(image, 0, 0);
    imageData = ctx.getImageData(0, 0, w, h);
  }
  if (!imageData) throw new Error("Imagem inválida para o OCR.");
  return imageDataToPnm(imageData);
}

/** ImageData RGBA -> PGM (P5) se for cinza, senão PPM (P6). O Leptonica lê PNM sem bibliotecas extras. */
export function imageDataToPnm({ data, width, height }) {
  let gray = true;
  for (let i = 0; i < data.length; i += 4 * 97) {
    if (data[i] !== data[i + 1] || data[i] !== data[i + 2]) {
      gray = false;
      break;
    }
  }
  const header = new TextEncoder().encode(`${gray ? "P5" : "P6"}\n${width} ${height}\n255\n`);
  const channels = gray ? 1 : 3;
  const out = new Uint8Array(header.length + width * height * channels);
  out.set(header, 0);
  let o = header.length;
  const n = width * height * 4;
  if (gray) {
    for (let i = 0; i < n; i += 4) out[o++] = data[i];
  } else {
    for (let i = 0; i < n; i += 4) {
      // compõe transparência sobre branco
      const a = data[i + 3];
      if (a === 255) {
        out[o++] = data[i];
        out[o++] = data[i + 1];
        out[o++] = data[i + 2];
      } else {
        const k = a / 255;
        out[o++] = data[i] * k + 255 * (1 - k);
        out[o++] = data[i + 1] * k + 255 * (1 - k);
        out[o++] = data[i + 2] * k + 255 * (1 - k);
      }
    }
  }
  return out;
}

function flatten(blocks) {
  const lines = [];
  for (const [bi, block] of (blocks || []).entries()) {
    for (const [pi, par] of (block.paragraphs || []).entries()) {
      for (const line of par.lines || []) {
        const words = (line.words || [])
          .filter((w) => String(w.text ?? "").trim() !== "")
          .map((w) => ({ text: w.text.trim(), confidence: w.confidence, bbox: w.bbox }));
        const text = words.length ? words.map((w) => w.text).join(" ") : String(line.text ?? "").trim();
        if (!text) continue;
        lines.push({ text, confidence: line.confidence, bbox: line.bbox, words, block: bi, paragraph: pi });
      }
    }
  }
  return lines;
}

function weightedConfidence(lines) {
  let s = 0;
  let n = 0;
  for (const l of lines) {
    const len = l.text.replace(/\s+/g, "").length;
    s += (l.confidence || 0) * len;
    n += len;
  }
  return n ? s / n : 0;
}

class OcrEngine {
  constructor(langs) {
    this.langs = langs;
    this.worker = null;
    this.ready = null;
    this.queue = Promise.resolve();
    this.params = { ...DEFAULT_PARAMS };
    this.progressListeners = new Set();
  }

  async init() {
    if (!this.ready) {
      this.ready = (async () => {
        const { createWorker } = (await import(new URL("tesseract.esm.min.js", VENDOR).href)).default;
        const core = supportsSimd() ? "tesseract-core-simd-lstm.wasm.js" : "tesseract-core-lstm.wasm.js";
        const worker = await createWorker(this.langs, 1 /* OEM LSTM */, {
          workerPath: new URL("worker.min.js", VENDOR).href,
          corePath: new URL(`core/${core}`, VENDOR).href,
          langPath: new URL("models/tesseract/", BASE).href.replace(/\/$/, ""),
          gzip: true,
          cacheMethod: "none",
          workerBlobURL: false,
          logger: (m) => {
            const stage = m.status || "";
            const progress = typeof m.progress === "number" ? m.progress : 0;
            for (const fn of this.progressListeners) {
              try {
                fn({ stage, progress });
              } catch {
                /* ignora erro do ouvinte */
              }
            }
          },
          errorHandler: () => {},
        });
        await worker.setParameters(this.params);
        this.worker = worker;
        return this;
      })();
      this.ready.catch(() => {
        this.ready = null;
      });
    }
    return this.ready;
  }

  /** Altera parâmetros do Tesseract (ex.: { tessedit_pageseg_mode: "6" }) para os próximos reconhecimentos. */
  async setParameters(params) {
    await this.init();
    const diff = {};
    for (const [k, v] of Object.entries(params || {})) {
      if (this.params[k] !== String(v)) diff[k] = String(v);
    }
    if (!Object.keys(diff).length) return;
    const run = this.queue.then(() => this.worker.setParameters(diff));
    this.queue = run.catch(() => {});
    await run;
    Object.assign(this.params, diff);
  }

  /**
   * Reconhece uma imagem (ImageBitmap, ImageData, canvas, Blob...).
   * opções extras: psm (modo de segmentação, ex. 6 = bloco único) aplicado só neste reconhecimento.
   */
  async recognize(image, { signal, psm } = {}) {
    if (signal?.aborted) throw abortError();
    await this.init();
    const input = await toTesseractInput(image);
    if (signal?.aborted) throw abortError();
    const job = this.queue.then(async () => {
      if (signal?.aborted) throw abortError();
      const t0 = performance.now();
      const want = psm != null ? String(psm) : DEFAULT_PARAMS.tessedit_pageseg_mode;
      if (this.params.tessedit_pageseg_mode !== want) {
        await this.worker.setParameters({ tessedit_pageseg_mode: want });
        this.params.tessedit_pageseg_mode = want;
      }
      const { data } = await this.worker.recognize(input, {}, { text: true, blocks: true });
      const lines = flatten(data.blocks);
      return {
        text: lines.map((l) => l.text).join("\n"),
        confidence: lines.length ? weightedConfidence(lines) : 0,
        lines,
        ms: Math.round(performance.now() - t0),
      };
    });
    this.queue = job.catch(() => {});
    if (!signal) return job;
    // o Tesseract não interrompe um reconhecimento em andamento: a promessa rejeita já e o
    // resultado é descartado quando terminar.
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(abortError());
      signal.addEventListener("abort", onAbort, { once: true });
      job.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  }

  async terminate() {
    const w = this.worker;
    this.worker = null;
    this.ready = null;
    for (const [k, v] of engines) if (v === this) engines.delete(k);
    if (w) await w.terminate();
  }
}

/** Singleton por combinação de idiomas. onProgress({ stage, progress }) durante a carga. */
export async function getOcrEngine({ languages = "por+eng", onProgress } = {}) {
  const langs = normalizeLangs(languages);
  const key = langs.join("+");
  let engine = engines.get(key);
  if (!engine) {
    engine = new OcrEngine(langs);
    engines.set(key, engine);
  }
  if (onProgress) engine.progressListeners.add(onProgress);
  try {
    await engine.init();
  } catch (err) {
    engines.delete(key);
    throw new Error(`Não foi possível carregar o OCR: ${err?.message || err}`);
  } finally {
    if (onProgress) engine.progressListeners.delete(onProgress);
  }
  return engine;
}
