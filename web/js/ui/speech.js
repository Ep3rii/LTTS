// Fila de fala sobre js/tts/index.js + destravamento de áudio/fala no iOS.
import * as tts from "../tts/index.js";
import { getPrefs } from "./store.js";
import { showError } from "./toast.js";

const MAX_QUEUE = 3; // leitura contínua: não acumula fala atrasada
const queue = [];
const listeners = new Set();
let running = false;
let ctrl = null;

function emit() {
  for (const fn of listeners) {
    try {
      fn(running);
    } catch (err) {
      console.error(err);
    }
  }
}

export function onSpeechChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function isSpeakingNow() {
  return running;
}

function speakOne(text, signal) {
  const prefs = getPrefs();
  const engine = prefs.ttsEngine;
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      if (err) reject(err);
      else resolve();
    };
    signal.addEventListener("abort", () => finish(), { once: true });
    let p;
    try {
      p = tts.speak(text, {
        engine,
        voiceId: engine === "system" ? prefs.systemVoice || undefined : undefined,
        speed: prefs.speed,
        signal,
        onEnd: () => finish(),
        onError: (e) => finish(e instanceof Error ? e : new Error(e?.message || "Falha ao falar o texto.")),
      });
    } catch (err) {
      finish(err);
      return;
    }
    // speak() pode resolver só no fim da fala ou já no início: se resolveu e não há mais fala
    // em andamento, considera concluído; senão espera onEnd.
    Promise.resolve(p).then(
      () => {
        let speaking = false;
        try {
          speaking = tts.isSpeaking();
        } catch {
          speaking = false;
        }
        if (!speaking) finish();
      },
      (err) => finish(err),
    );
  });
}

async function run() {
  running = true;
  emit();
  try {
    while (queue.length) {
      const text = queue.shift();
      ctrl = new AbortController();
      try {
        await speakOne(text, ctrl.signal);
      } catch (err) {
        if (!ctrl.signal.aborted) {
          queue.length = 0;
          showError(err, "Não foi possível falar o texto.");
        }
      }
    }
  } finally {
    ctrl = null;
    running = false;
    emit();
  }
}

/** Acrescenta um texto à fila (leitura contínua). */
export function enqueueSpeech(text) {
  const t = String(text ?? "").trim();
  if (!t) return;
  queue.push(t);
  while (queue.length > MAX_QUEUE) queue.shift();
  if (!running) run();
}

/** Fala agora (interrompe o que estiver falando). */
export function speakNow(text) {
  stopSpeech();
  enqueueSpeech(text);
}

export function stopSpeech() {
  queue.length = 0;
  ctrl?.abort();
  try {
    tts.stop();
  } catch {
    // motor não carregado
  }
}

// ---------------------------------------------------------------------------
// iOS: fala e áudio só funcionam depois de um gesto. No primeiro toque, "destrava" a
// speechSynthesis (fala vazia) e um AudioContext (buffer mudo). Sem `once`: só sai depois
// de um destravamento bem-sucedido.
// ---------------------------------------------------------------------------

const UNLOCK_EVENTS = ["touchend", "pointerup", "click", "keydown"];
let unlocked = false;

function unlock() {
  if (unlocked) return;
  unlocked = true;
  for (const type of UNLOCK_EVENTS) document.removeEventListener(type, unlock, true);
  try {
    if ("speechSynthesis" in window && !window.speechSynthesis.speaking) {
      const u = new SpeechSynthesisUtterance(" ");
      u.volume = 0;
      window.speechSynthesis.speak(u);
    }
  } catch {
    // sem Web Speech
  }
  // O AudioContext é destravado só pelo motor (tts.unlock → AudioContext único do Piper).
  // Um contexto extra descartável aqui fazia o WebKit lançar "Context is stopped" ao sair da página.
  try {
    tts.unlock?.(); // destrava a fala do sistema e o AudioContext do Piper
  } catch {
    // opcional
  }
}

export function installAudioUnlock() {
  for (const type of UNLOCK_EVENTS) document.addEventListener(type, unlock, true);
}
