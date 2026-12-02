// Cliente da voz neural Piper: conversa com piper.worker.js, toca o PCM frase a frase com
// AudioContext (agendamento contínuo, sem lacunas) e gera WAV.
import { splitSentences } from "../core/text.js";
import { encodeWav } from "../core/audio.js";

let worker = null;
let readyPromise = null;
let sampleRate = 22050;
let loadInfo = null;
let seq = 0;
const jobs = new Map(); // id -> { onChunk, resolve, reject, chunks }

function failAll(err) {
  for (const job of jobs.values()) job.reject(err);
  jobs.clear();
}

function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL("./piper.worker.js", import.meta.url), { type: "module", name: "piper" });
  worker.onmessage = (event) => {
    const msg = event.data;
    if (msg.type === "ready") {
      sampleRate = msg.sampleRate;
      loadInfo = msg;
      readyResolve?.(msg);
    } else if (msg.type === "chunk") {
      const job = jobs.get(msg.id);
      if (!job) return;
      job.chunks.push(msg.pcm);
      try {
        job.onChunk?.(msg);
      } catch (e) {
        console.error(e);
      }
    } else if (msg.type === "done") {
      const job = jobs.get(msg.id);
      if (!job) return;
      jobs.delete(msg.id);
      job.resolve({ chunks: job.chunks, sampleRate, cancelled: msg.cancelled });
    } else if (msg.type === "error") {
      const err = new Error(`Erro na voz neural: ${msg.message}`);
      if (msg.id != null) {
        const job = jobs.get(msg.id);
        jobs.delete(msg.id);
        job?.reject(err);
      } else {
        readyReject?.(err);
        readyPromise = null;
      }
    }
  };
  worker.onerror = (event) => {
    event.preventDefault?.();
    const err = new Error(`Erro na voz neural: ${event.message || "o worker falhou ao iniciar"}`);
    readyReject?.(err);
    failAll(err);
    worker?.terminate();
    worker = null;
    readyPromise = null;
  };
  return worker;
}

let readyResolve = null;
let readyReject = null;

/** Carrega o modelo no worker (uma vez). Resolve com { sampleRate, loadMs, strategy }. */
export function loadPiper({ strategy } = {}) {
  if (readyPromise) return readyPromise;
  readyPromise = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  getWorker().postMessage({ type: "init", strategy });
  return readyPromise;
}

export function piperLoadInfo() {
  return loadInfo;
}

/**
 * Sintetiza `text` frase a frase. `onChunk({ index, total, text, pcm, inferMs })` é chamado à
 * medida que cada frase fica pronta. Resolve com { chunks: Float32Array[], sampleRate, cancelled }.
 */
export async function synthesize(text, { speed = 1, signal, onChunk } = {}) {
  const sentences = splitSentences(String(text ?? ""));
  if (!sentences.length) return { chunks: [], sampleRate, cancelled: false };
  if (signal?.aborted) return { chunks: [], sampleRate, cancelled: true };
  await loadPiper();
  const id = ++seq;
  const w = getWorker();
  const done = new Promise((resolve, reject) => {
    jobs.set(id, { onChunk, resolve, reject, chunks: [] });
  });
  const onAbort = () => w.postMessage({ type: "cancel", id });
  signal?.addEventListener("abort", onAbort, { once: true });
  w.postMessage({ type: "synth", id, sentences, speed });
  try {
    return await done;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/** WAV PCM16 mono (22050 Hz) do texto inteiro. */
export async function synthesizeWav(text, { speed = 1, signal, onProgress } = {}) {
  const { chunks, sampleRate: sr } = await synthesize(text, {
    speed,
    signal,
    onChunk: (c) => onProgress?.({ done: c.index + 1, total: c.total }),
  });
  return new Blob([encodeWav(chunks, sr)], { type: "audio/wav" });
}

// ---------------------------------------------------------------- reprodução

let ctx = null;
let playback = null; // { sources:Set, controller, finished:Promise }

function getAudioContext() {
  if (!ctx) {
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AC) throw new Error("Este navegador não suporta reprodução de áudio (Web Audio).");
    ctx = new AC({ latencyHint: "playback" });
  }
  return ctx;
}

/** Chamar num gesto do usuário (toque/clique): libera o áudio no iOS/Safari e no Chrome. */
export function unlockAudio() {
  try {
    const c = getAudioContext();
    // .catch: no WebKit, resume() rejeita ("Context is stopped") se a página está saindo.
    if (c.state !== "running") c.resume().catch(() => {});
    const buf = c.createBuffer(1, 1, 22050);
    const src = c.createBufferSource();
    src.buffer = buf;
    src.connect(c.destination);
    src.start(0);
  } catch {
    /* sem Web Audio */
  }
}

export function isPiperSpeaking() {
  return !!playback;
}

/** Para a fala imediatamente (cancela a síntese pendente e silencia o que já foi agendado). */
export function stopPiper() {
  const p = playback;
  if (!p) return;
  p.stop(null);
}

/**
 * Fala `text` com a voz Piper. Resolve quando terminar (ou for parada).
 * Callbacks: onStart(), onSentence({ index, total, text }), onEnd({ cancelled }), onError(err).
 */
export async function speakPiper(text, { speed = 1, signal, onStart, onEnd, onError, onSentence } = {}) {
  stopPiper();
  const c = getAudioContext();
  if (c.state === "suspended") {
    try {
      await c.resume();
    } catch {
      /* segue: alguns navegadores só retomam após gesto */
    }
  }
  const controller = new AbortController();
  const sources = new Set();
  let nextTime = 0;
  let started = false;
  let synthDone = false;
  let finished = false;
  let resolveFinished;
  let rejectFinished;
  const finishedPromise = new Promise((res, rej) => {
    resolveFinished = res;
    rejectFinished = rej;
  });

  const finish = (cancelled, error = null) => {
    if (finished) return;
    finished = true;
    if (playback === state) playback = null;
    if (state.onAbort) signal?.removeEventListener("abort", state.onAbort);
    if (error) {
      try {
        onError?.(error);
      } catch (e) {
        console.error(e);
      }
      rejectFinished(error);
      return;
    }
    try {
      onEnd?.({ cancelled });
    } catch (e) {
      console.error(e);
    }
    resolveFinished({ cancelled });
  };

  const state = {
    sources,
    stop: (error = null) => {
      controller.abort();
      for (const s of sources) {
        try {
          s.onended = null;
          s.stop();
        } catch {
          /* já parado */
        }
      }
      sources.clear();
      finish(true, error instanceof Error ? error : null);
    },
  };
  playback = state;
  if (signal?.aborted) {
    state.stop(null);
    return finishedPromise;
  }
  const onAbort = () => state.stop(null);
  state.onAbort = onAbort;
  signal?.addEventListener("abort", onAbort, { once: true });

  const schedule = (chunk) => {
    if (finished) return;
    const buffer = c.createBuffer(1, chunk.pcm.length, sampleRate);
    buffer.copyToChannel(chunk.pcm, 0);
    const src = c.createBufferSource();
    src.buffer = buffer;
    src.connect(c.destination);
    // Agenda logo após o fim do trecho anterior; se a síntese atrasou, começa "agora" + margem.
    const at = Math.max(nextTime, c.currentTime + 0.05);
    nextTime = at + buffer.duration;
    src.onended = () => {
      sources.delete(src);
      if (synthDone && sources.size === 0) finish(false);
    };
    sources.add(src);
    src.start(at);
    const delayMs = Math.max(0, (at - c.currentTime) * 1000);
    setTimeout(() => {
      if (finished) return;
      if (!started) {
        started = true;
        try {
          onStart?.();
        } catch (e) {
          console.error(e);
        }
      }
      onSentence?.({ index: chunk.index, total: chunk.total, text: chunk.text });
    }, delayMs);
  };

  synthesize(text, { speed, signal: controller.signal, onChunk: schedule }).then(
    () => {
      synthDone = true;
      if (!finished && sources.size === 0) finish(controller.signal.aborted);
    },
    (err) => {
      synthDone = true;
      if (!finished) state.stop(err);
    },
  );
  return finishedPromise;
}

/** Libera o worker e o modelo da memória. */
export function disposePiper() {
  stopPiper();
  failAll(new Error("Voz neural descarregada."));
  worker?.terminate();
  worker = null;
  readyPromise = null;
  loadInfo = null;
}
