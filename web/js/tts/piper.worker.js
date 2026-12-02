// Worker (módulo) da voz neural Piper: piper_phonemize (espeak-ng em WASM) + onnxruntime-web.
// Protocolo (postMessage):
//   -> { type: "init", strategy?: "reuse"|"recreate" }
//   <- { type: "ready", sampleRate, loadMs, strategy }
//   -> { type: "synth", id, sentences: string[], speed }
//   <- { type: "chunk", id, index, total, text, pcm: Float32Array (transferido), phonemeMs, inferMs }
//   <- { type: "done", id, cancelled }
//   -> { type: "cancel", id }
//   <- { type: "error", id?, message }
// Os arquivos vêm primeiro do cache "ltts-models-v1" (offline.js); se não estiverem lá, da rede
// (o service worker também atende). O .wasm/.data do phonemizer ficam em memória no worker.

import { InferenceSession, Tensor, env } from "../../vendor/ort/ort.wasm.min.mjs";
import { createPiperPhonemize } from "../../vendor/piper/piper_phonemize.mjs";

const BASE = new URL("../../", import.meta.url);
const MODELS_CACHE = "ltts-models-v1";
const VOICE = "models/piper/pt_BR-faber-medium";
const SENTENCE_SILENCE = 0.2; // s (padrão do Piper)

let config = null;
let session = null;
let phonWasm = null; // ArrayBuffer do piper_phonemize.wasm
let phonData = null; // ArrayBuffer do piper_phonemize.data (~18 MB)
let phon = null; // { mod, sink }
let strategy = "reuse";
let initPromise = null;
const cancelled = new Set();
let queue = Promise.resolve();

async function getBuffer(rel) {
  const url = new URL(rel, BASE).href;
  try {
    if (self.caches) {
      const cache = await caches.open(MODELS_CACHE);
      const hit = await cache.match(url);
      if (hit) return await hit.arrayBuffer();
    }
  } catch {
    /* Cache Storage indisponível: cai para a rede */
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Falha ao carregar ${rel} (HTTP ${res.status}).`);
  return res.arrayBuffer();
}

async function createPhonemizer() {
  const holder = { sink: null };
  const mod = await createPiperPhonemize({
    print: (line) => holder.sink?.out.push(line),
    printErr: (msg) => holder.sink?.err.push(msg),
    locateFile: (file) => new URL(`vendor/piper/${file}`, BASE).href,
    wasmBinary: phonWasm,
    // Evita baixar/reprocessar o .data a cada módulo: entrega o ArrayBuffer já em memória.
    getPreloadedPackage: () => phonData,
    noInitialRun: true,
  });
  holder.mod = mod;
  return holder;
}

function runPhonemizer(p, text) {
  p.sink = { out: [], err: [] };
  try {
    p.mod.callMain([
      "-l",
      config.espeak.voice,
      "--input",
      JSON.stringify([{ text }]),
      "--espeak_data",
      "/espeak-ng-data",
    ]);
  } catch (e) {
    if (!(e && e.name === "ExitStatus")) throw e;
  }
  const ids = [];
  for (const line of p.sink.out) {
    const t = String(line).trim();
    if (!t.startsWith("{")) continue;
    const parsed = JSON.parse(t);
    if (Array.isArray(parsed.phoneme_ids)) ids.push(...parsed.phoneme_ids);
  }
  return ids;
}

async function phonemize(text) {
  if (!phon || strategy === "recreate") phon = await createPhonemizer();
  let ids = runPhonemizer(phon, text);
  if (!ids.length && strategy === "reuse") {
    // O módulo pode ter ficado inutilizável: recria uma vez.
    phon = await createPhonemizer();
    ids = runPhonemizer(phon, text);
  }
  return ids;
}

async function init(opts = {}) {
  if (opts.strategy) strategy = opts.strategy;
  const t0 = performance.now();
  const [cfgBuf, onnx, ortWasm, pw, pd] = await Promise.all([
    getBuffer(`${VOICE}.onnx.json`),
    getBuffer(`${VOICE}.onnx`),
    getBuffer("vendor/ort/ort-wasm-simd-threaded.wasm"),
    getBuffer("vendor/piper/piper_phonemize.wasm"),
    getBuffer("vendor/piper/piper_phonemize.data"),
  ]);
  config = JSON.parse(new TextDecoder().decode(cfgBuf));
  phonWasm = pw;
  phonData = pd;
  env.wasm.wasmPaths = new URL("vendor/ort/", BASE).href;
  env.wasm.numThreads = 1; // sem cross-origin isolation no GitHub Pages
  env.wasm.proxy = false;
  env.wasm.wasmBinary = ortWasm;
  session = await InferenceSession.create(new Uint8Array(onnx), {
    executionProviders: ["wasm"],
    graphOptimizationLevel: "all",
  });
  phon = await createPhonemizer();
  return { sampleRate: config.audio?.sample_rate || 22050, loadMs: Math.round(performance.now() - t0), strategy };
}

async function infer(ids, speed) {
  const inf = config.inference || {};
  const lengthScale = (inf.length_scale ?? 1) / Math.min(3, Math.max(0.3, speed || 1));
  const feeds = {
    input: new Tensor("int64", BigInt64Array.from(ids, (x) => BigInt(x)), [1, ids.length]),
    input_lengths: new Tensor("int64", BigInt64Array.from([BigInt(ids.length)]), [1]),
    scales: new Tensor("float32", Float32Array.from([inf.noise_scale ?? 0.667, lengthScale, inf.noise_w ?? 0.8]), [3]),
  };
  const out = await session.run(feeds);
  const data = out.output.data;
  // Normaliza o pico (como o Piper) e acrescenta o silêncio entre frases.
  let peak = 0;
  for (let i = 0; i < data.length; i++) {
    const a = Math.abs(data[i]);
    if (a > peak) peak = a;
  }
  const gain = 0.95 / Math.max(0.01, peak);
  const sr = config.audio?.sample_rate || 22050;
  const pcm = new Float32Array(data.length + Math.round(SENTENCE_SILENCE * sr));
  for (let i = 0; i < data.length; i++) pcm[i] = data[i] * gain;
  const fade = Math.min(64, data.length >> 1);
  for (let i = 0; i < fade; i++) {
    pcm[i] *= i / fade;
    pcm[data.length - 1 - i] *= i / fade;
  }
  out.output.dispose?.();
  return pcm;
}

async function synth({ id, sentences, speed }) {
  const total = sentences.length;
  for (let index = 0; index < total; index++) {
    if (cancelled.has(id)) break;
    const text = sentences[index];
    const t0 = performance.now();
    const ids = await phonemize(text);
    const t1 = performance.now();
    if (!ids.length || cancelled.has(id)) continue;
    const pcm = await infer(ids, speed);
    const t2 = performance.now();
    if (cancelled.has(id)) break;
    self.postMessage(
      { type: "chunk", id, index, total, text, pcm, phonemeMs: Math.round(t1 - t0), inferMs: Math.round(t2 - t1) },
      [pcm.buffer],
    );
    // Cede o laço de eventos para receber "cancel" entre frases.
    await new Promise((r) => setTimeout(r, 0));
  }
  const wasCancelled = cancelled.delete(id);
  self.postMessage({ type: "done", id, cancelled: wasCancelled });
}

self.onmessage = (event) => {
  const msg = event.data || {};
  if (msg.type === "init") {
    initPromise ??= init(msg);
    initPromise.then(
      (info) => self.postMessage({ type: "ready", ...info }),
      (err) => {
        initPromise = null;
        self.postMessage({ type: "error", message: errorMessage(err) });
      },
    );
  } else if (msg.type === "cancel") {
    cancelled.add(msg.id);
  } else if (msg.type === "synth") {
    queue = queue
      .then(() => initPromise ?? (initPromise = init({})))
      .then(() => synth(msg))
      .catch((err) => {
        cancelled.delete(msg.id);
        self.postMessage({ type: "error", id: msg.id, message: errorMessage(err) });
      });
  }
};

function errorMessage(err) {
  const m = err?.message || String(err);
  if (/memory|out of bounds|allocation/i.test(m)) return `Memória insuficiente para a voz neural: ${m}`;
  return m;
}
