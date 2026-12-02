// Cliente do worker de pré-processamento (OpenCV.js) e do corretor por dicionário.

let worker = null;
let seq = 0;
const pending = new Map();

function getWorker() {
  if (!worker) {
    worker = new Worker(new URL("./preprocess.worker.js", import.meta.url)); // worker clássico (importScripts)
    worker.onmessage = (ev) => {
      const { id, ok, result, error } = ev.data || {};
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      if (ok) p.resolve(result);
      else p.reject(new Error(error || "Falha no pré-processamento."));
    };
    worker.onerror = (ev) => {
      const err = new Error(ev?.message || "Falha no worker de pré-processamento.");
      for (const p of pending.values()) p.reject(err);
      pending.clear();
      worker?.terminate();
      worker = null;
    };
  }
  return worker;
}

function abortError() {
  return new DOMException("Operação cancelada.", "AbortError");
}

function call(message, transfer = [], signal) {
  if (signal?.aborted) return Promise.reject(abortError());
  const w = getWorker();
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      pending.delete(id);
      reject(abortError());
    };
    pending.set(id, {
      resolve: (v) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(v);
      },
      reject: (e) => {
        signal?.removeEventListener("abort", onAbort);
        reject(e);
      },
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    w.postMessage({ id, ...message }, transfer);
  });
}

async function toTransferable(image) {
  // ImageBitmap e ImageData são transferidos (sem cópia). Outros tipos viram ImageBitmap.
  if (typeof ImageBitmap !== "undefined" && image instanceof ImageBitmap) return { image, transfer: [image] };
  if (typeof ImageData !== "undefined" && image instanceof ImageData) return { image, transfer: [image.data.buffer] };
  if (image instanceof Blob) {
    const bmp = await createImageBitmap(image, { imageOrientation: "from-image" });
    return { image: bmp, transfer: [bmp] };
  }
  const bmp = await createImageBitmap(image);
  return { image: bmp, transfer: [bmp] };
}

/**
 * Pré-processa a imagem para OCR. ATENÇÃO: ImageBitmap/ImageData de entrada são transferidos
 * ao worker (ficam inutilizáveis aqui) — passe uma cópia se ainda precisar dela.
 * Em caso de falha do OpenCV devolve a imagem original como única variante.
 */
export async function preprocess(image, { pageDetection = true, variants = 3, maxSide = 3000, signal } = {}) {
  const t0 = performance.now();
  const { image: img, transfer } = await toTransferable(image);
  // guarda as dimensões/cópia mínima para o fallback antes de transferir
  let fallback = null;
  try {
    fallback = await createImageBitmap(img);
  } catch {
    fallback = null;
  }
  try {
    const result = await call(
      { type: "preprocess", image: img, options: { pageDetection, variants: Math.max(1, Math.min(3, variants | 0)), maxSide } },
      transfer,
      signal,
    );
    fallback?.close?.();
    return result;
  } catch (err) {
    if (err?.name === "AbortError" || !fallback) throw err;
    console.warn("[LTTS] pré-processamento falhou; usando a imagem original:", err);
    return {
      base: fallback,
      variants: [{ name: "original", image: fallback }],
      info: { pageFound: false, angle: 0, scale: 1, inverted: false, ms: Math.round(performance.now() - t0), error: String(err.message || err) },
    };
  }
}

/** Corrige palavras de baixa confiança com o dicionário pt-BR (construído no worker, uma vez). */
export async function correctLines(lines, { threshold = 75, lowConfidence = 75, signal } = {}) {
  const { lines: out } = await call({ type: "correct", lines, threshold, lowConfidence }, [], signal);
  return out;
}

/** Carrega o OpenCV e/ou o dicionário antecipadamente (opcional). */
export function warmup(what = "opencv") {
  return call({ type: "warmup", what });
}

export function terminatePreprocess() {
  worker?.terminate();
  worker = null;
  for (const p of pending.values()) p.reject(abortError());
  pending.clear();
}
