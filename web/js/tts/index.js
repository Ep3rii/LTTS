// Fachada de voz: escolhe o motor (vozes do sistema ou Piper), fila de falas e WAV.
import * as system from "./speech.js";
import * as piper from "./piper.js";
import * as offline from "../io/offline.js";

export const PIPER_VOICE = Object.freeze({
  id: "piper:pt_BR-faber-medium",
  name: "Faber (voz neural, pt-BR)",
  lang: "pt-BR",
  engine: "piper",
  offline: true,
});

const PIPER_MISSING =
  "A voz neural (Piper) ainda não foi baixada. Baixe-a em Configurações → Dados offline.";

let active = null; // "system" | "piper" | null
let queue = []; // [{ text, opts }]
let queueRunning = false;

/** [{ id, name, lang, engine, offline, installed }] — vozes do sistema + Piper. */
export async function listVoices() {
  const voices = (await system.getSystemVoices()).map((v) => ({
    id: v.voiceURI,
    name: v.name,
    lang: v.lang,
    engine: "system",
    offline: !!v.localService,
    installed: true,
    default: !!v.default,
  }));
  const installed = await offline.isCached("piper").catch(() => false);
  voices.push({ ...PIPER_VOICE, installed });
  return voices;
}

function resolveEngine(engine, voiceId) {
  if (voiceId?.startsWith?.("piper:")) return "piper";
  return engine === "piper" ? "piper" : "system";
}

/**
 * Fala `text` (interrompe o que estiver falando). Resolve com { cancelled } ao terminar.
 * Rejeita em erro (e também chama onError). Para a voz Piper exige o modelo baixado.
 * Opções: engine ("system"|"piper"), voiceId, speed (0.5–2), onStart, onEnd, onError,
 * onSentence({ index, total, text }), signal.
 */
export async function speak(text, opts = {}) {
  queue = [];
  return speakNow(text, opts);
}

async function speakNow(text, { engine, voiceId = "", speed = 1, onStart, onEnd, onError, onSentence, signal } = {}) {
  stopCurrent();
  let which = resolveEngine(engine, voiceId);
  if (which === "system" && !system.isSystemSupported()) {
    if (await offline.isCached("piper").catch(() => false)) which = "piper";
    else {
      const err = new Error(
        "Este navegador não tem vozes do sistema. Baixe a voz neural em Configurações → Dados offline.",
      );
      onError?.(err);
      throw err;
    }
  }
  if (which === "piper" && !(await offline.isCached("piper").catch(() => false))) {
    const err = new Error(PIPER_MISSING);
    onError?.(err);
    throw err;
  }
  active = which;
  const cb = { speed, signal, onStart, onEnd, onError, onSentence };
  try {
    return which === "piper"
      ? await piper.speakPiper(text, cb)
      : await system.speakSystem(text, { ...cb, voiceId: voiceId.startsWith("piper:") ? "" : voiceId });
  } finally {
    if (active === which && !isEngineSpeaking(which)) active = null;
  }
}

/**
 * Enfileira uma fala (não interrompe a atual) — usado pela leitura contínua da câmera.
 * Resolve quando esta fala terminar.
 */
export function enqueue(text, opts = {}) {
  return new Promise((resolve, reject) => {
    queue.push({ text, opts, resolve, reject });
    if (!queueRunning) runQueue();
  });
}

async function runQueue() {
  queueRunning = true;
  while (queue.length) {
    const item = queue.shift();
    try {
      item.resolve(await speakNow(item.text, item.opts));
    } catch (err) {
      item.reject(err);
    }
  }
  queueRunning = false;
}

export function queueLength() {
  return queue.length;
}

function isEngineSpeaking(which) {
  return which === "piper" ? piper.isPiperSpeaking() : system.isSystemSpeaking();
}

function stopCurrent() {
  if (piper.isPiperSpeaking()) piper.stopPiper();
  if (system.isSystemSupported() && system.isSystemSpeaking()) system.stopSystem();
  active = null;
}

/** Para tudo imediatamente e esvazia a fila. */
export function stop() {
  const pending = queue;
  queue = [];
  for (const item of pending) item.resolve({ cancelled: true });
  stopCurrent();
}

export function isSpeaking() {
  return piper.isPiperSpeaking() || (system.isSystemSupported() && system.isSystemSpeaking()) || queue.length > 0;
}

/** WAV (PCM16 mono 22050 Hz) com a voz Piper. Web Speech não permite exportar áudio. */
export async function synthesizeWav(text, { speed = 1, signal, onProgress } = {}) {
  if (!(await offline.isCached("piper").catch(() => false))) throw new Error(PIPER_MISSING);
  return piper.synthesizeWav(text, { speed, signal, onProgress });
}

/** Pré-carrega o modelo Piper (útil logo após o download, para a 1ª fala sair rápido). */
export async function warmUpPiper() {
  if (!(await offline.isCached("piper").catch(() => false))) throw new Error(PIPER_MISSING);
  return piper.loadPiper();
}

/** { installed, bytes, downloading } */
export async function piperStatus() {
  const st = await offline.status();
  return { installed: st.piper.cached, bytes: st.piper.bytes, downloading: offline.isDownloading("piper") };
}

/** Chamar no primeiro toque/clique do usuário (iOS/Safari e política de autoplay). */
export function unlock() {
  system.unlock();
  piper.unlockAudio();
}

export { isSystemSupported, onVoicesChanged } from "./speech.js";
