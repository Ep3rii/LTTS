// Dados offline (bibliotecas grandes + modelos) no Cache Storage "ltts-models-v1".
// O service worker serve esse cache com estratégia cache-first; este módulo baixa, verifica,
// mede e remove os grupos "ocr" e "piper". Funciona também sem SW (contexto seguro/localhost).

export const MODELS_CACHE = "ltts-models-v1";

// Raiz publicada (web/): este arquivo fica em web/js/io/. Usar import.meta.url (e não
// document.baseURI) mantém as URLs certas também em workers e páginas de teste.
const BASE = new URL("../../", import.meta.url);

export const OCR_ASSETS = [
  "vendor/tesseract/tesseract.esm.min.js",
  "vendor/tesseract/worker.min.js",
  "vendor/tesseract/core/tesseract-core-simd-lstm.wasm.js",
  "vendor/tesseract/core/tesseract-core-lstm.wasm.js",
  "vendor/opencv/opencv.js",
  "models/tesseract/por.traineddata.gz",
  "models/tesseract/eng.traineddata.gz",
  "models/dict/pt_br_50k.txt",
];

export const PIPER_ASSETS = [
  "vendor/ort/ort.wasm.min.mjs",
  "vendor/ort/ort-wasm-simd-threaded.mjs",
  "vendor/ort/ort-wasm-simd-threaded.wasm",
  "vendor/piper/piper_phonemize.mjs",
  "vendor/piper/piper_phonemize.wasm",
  "vendor/piper/piper_phonemize.data",
  "models/piper/pt_BR-faber-medium.onnx",
  "models/piper/pt_BR-faber-medium.onnx.json",
];

const GROUPS = { ocr: OCR_ASSETS, piper: PIPER_ASSETS };

/** URL absoluta de um asset (chave no cache). */
export function assetUrl(path) {
  return new URL(path, BASE).href;
}

function groupAssets(group) {
  const list = GROUPS[group];
  if (!list) throw new Error(`Grupo de dados offline desconhecido: ${group}`);
  return list;
}

function hasCaches() {
  return typeof globalThis.caches !== "undefined";
}

function requireCaches() {
  if (!hasCaches()) {
    throw new Error("Este navegador não permite guardar dados offline (é preciso HTTPS ou localhost).");
  }
}

let manifestPromise = null;
/** Map path -> bytes do web/models/manifest.json (vazio se indisponível). */
async function expectedSizes() {
  manifestPromise ??= fetch(assetUrl("models/manifest.json"))
    .then((r) => (r.ok ? r.json() : { files: [] }))
    .then((m) => new Map((m.files || []).map((f) => [f.path, f.bytes])))
    .catch(() => {
      manifestPromise = null;
      return new Map();
    });
  return manifestPromise;
}

async function cachedSize(res) {
  const len = Number(res.headers.get("Content-Length"));
  if (len > 0) return len;
  return (await res.clone().blob()).size;
}

/** Verdadeiro se todos os arquivos do grupo estão no cache. */
export async function isCached(group) {
  if (!hasCaches()) return false;
  const cache = await caches.open(MODELS_CACHE);
  for (const path of groupAssets(group)) {
    if (!(await cache.match(assetUrl(path)))) return false;
  }
  return true;
}

async function groupStatus(cache, group) {
  let bytes = 0;
  let count = 0;
  const list = groupAssets(group);
  for (const path of list) {
    const res = await cache.match(assetUrl(path));
    if (res) {
      count++;
      bytes += await cachedSize(res);
    }
  }
  return { cached: count === list.length, files: count, total: list.length, bytes, downloading: downloads.has(group) };
}

/**
 * { ocr: { cached, bytes, files, total, downloading }, piper: {...}, usage, quota, persisted }
 */
export async function status() {
  const empty = (g) => ({ cached: false, bytes: 0, files: 0, total: GROUPS[g].length, downloading: downloads.has(g) });
  let ocr = empty("ocr");
  let piper = empty("piper");
  if (hasCaches()) {
    const cache = await caches.open(MODELS_CACHE);
    [ocr, piper] = await Promise.all([groupStatus(cache, "ocr"), groupStatus(cache, "piper")]);
  }
  let usage = null;
  let quota = null;
  let persisted = false;
  try {
    const est = await navigator.storage?.estimate?.();
    usage = est?.usage ?? null;
    quota = est?.quota ?? null;
    persisted = (await navigator.storage?.persisted?.()) ?? false;
  } catch {
    /* sem StorageManager */
  }
  return { ocr, piper, usage, quota, persisted };
}

const downloads = new Map(); // group -> { promise, listeners:Set }

export function isDownloading(group) {
  return downloads.has(group);
}

function abortError() {
  return new DOMException("Download cancelado.", "AbortError");
}

/**
 * Baixa (o que faltar de) um grupo para o cache. Progresso por bytes:
 * onProgress({ group, loaded, total, file, done, files }).
 * Chamadas simultâneas do mesmo grupo compartilham o mesmo download.
 */
export function download(group, { onProgress, signal } = {}) {
  groupAssets(group);
  const existing = downloads.get(group);
  if (existing) {
    if (onProgress) existing.listeners.add(onProgress);
    return existing.promise;
  }
  const listeners = new Set(onProgress ? [onProgress] : []);
  const entry = { listeners, promise: null };
  entry.promise = runDownload(group, listeners, signal).finally(() => downloads.delete(group));
  downloads.set(group, entry);
  return entry.promise;
}

async function runDownload(group, listeners, signal) {
  requireCaches();
  const emit = (p) => {
    for (const fn of listeners) {
      try {
        fn(p);
      } catch (e) {
        console.error(e);
      }
    }
  };
  const cache = await caches.open(MODELS_CACHE);
  const sizes = await expectedSizes();
  const list = groupAssets(group);

  // Descobre o que falta e o tamanho total (manifest para modelos; HEAD para o resto).
  const pending = [];
  let loaded = 0;
  let total = 0;
  for (const path of list) {
    const url = assetUrl(path);
    const hit = await cache.match(url);
    const expected = sizes.get(path);
    if (hit) {
      const size = await cachedSize(hit);
      if (!expected || size === expected) {
        loaded += size;
        total += size;
        continue;
      }
      await cache.delete(url); // incompleto/corrompido: baixa de novo
    }
    pending.push({ path, url, expected, estimate: expected || 0 });
  }
  await Promise.all(
    pending
      .filter((p) => !p.expected)
      .map(async (p) => {
        try {
          const r = await fetch(p.url, { method: "HEAD", signal });
          p.estimate = Number(r.headers.get("Content-Length")) || 0;
        } catch (e) {
          if (signal?.aborted) throw abortError();
        }
      }),
  );
  total += pending.reduce((s, p) => s + p.estimate, 0);
  let done = list.length - pending.length;
  emit({ group, loaded, total, file: null, done, files: list.length });

  for (const p of pending) {
    if (signal?.aborted) throw abortError();
    let res;
    try {
      res = await fetch(p.url, { signal, cache: "no-cache" });
    } catch (e) {
      if (signal?.aborted) throw abortError();
      throw new Error(`Sem conexão para baixar ${p.path}. Verifique a internet e tente de novo.`);
    }
    if (!res.ok) throw new Error(`Falha ao baixar ${p.path} (HTTP ${res.status}).`);
    const encoded = !!res.headers.get("Content-Encoding");
    const parts = [];
    let fileLoaded = 0;
    if (res.body?.getReader) {
      const reader = res.body.getReader();
      for (;;) {
        let step;
        try {
          step = await reader.read();
        } catch (e) {
          if (signal?.aborted) throw abortError();
          throw new Error(`O download de ${p.path} foi interrompido. Tente de novo.`);
        }
        if (step.done) break;
        parts.push(step.value);
        fileLoaded += step.value.byteLength;
        // Corpo descomprimido pode passar da estimativa (gzip no servidor): ajusta o total.
        if (fileLoaded > p.estimate) {
          total += fileLoaded - p.estimate;
          p.estimate = fileLoaded;
        }
        emit({ group, loaded: loaded + fileLoaded, total, file: p.path, done, files: list.length });
      }
    } else {
      const buf = await res.arrayBuffer();
      parts.push(new Uint8Array(buf));
      fileLoaded = buf.byteLength;
    }
    const expected = p.expected ?? (!encoded ? Number(res.headers.get("Content-Length")) || 0 : 0);
    if (expected && fileLoaded !== expected) {
      throw new Error(
        `Arquivo incompleto: ${p.path} (${fileLoaded} de ${expected} bytes). Tente baixar de novo.`,
      );
    }
    total += fileLoaded - p.estimate;
    const type = res.headers.get("Content-Type") || "application/octet-stream";
    const blob = new Blob(parts, { type });
    try {
      await cache.put(
        p.url,
        new Response(blob, { headers: { "Content-Type": type, "Content-Length": String(blob.size) } }),
      );
    } catch (e) {
      if (e?.name === "QuotaExceededError") {
        throw new Error("Sem espaço no aparelho para guardar os dados offline. Libere espaço e tente de novo.");
      }
      throw e;
    }
    loaded += fileLoaded;
    done++;
    emit({ group, loaded, total, file: p.path, done, files: list.length });
  }
  return { ...(await groupStatus(cache, group)), downloading: false };
}

/** Remove os arquivos do grupo do cache. */
export async function remove(group) {
  if (!hasCaches()) return;
  const cache = await caches.open(MODELS_CACHE);
  await Promise.all(groupAssets(group).map((p) => cache.delete(assetUrl(p))));
}

/** Pede armazenamento persistente (o navegador não apaga sob pressão de espaço). */
export async function requestPersist() {
  try {
    if (await navigator.storage?.persisted?.()) return true;
    return (await navigator.storage?.persist?.()) ?? false;
  } catch {
    return false;
  }
}
