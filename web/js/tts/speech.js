// Vozes do sistema (Web Speech API), com os contornos conhecidos:
// - getVoices() vazio até o evento "voiceschanged" (Chrome/Edge) ou polling (Safari);
// - Chrome corta falas longas (~15 s) -> fala frase a frase (splitSentences);
// - utterances podem ser coletadas pelo GC antes do "end" (Chrome) -> mantém referência;
// - iOS/Safari só fala após um gesto -> unlock() no primeiro toque.
import { splitSentences } from "../core/text.js";
import { pickVoice } from "../core/audio.js";

const synth = globalThis.speechSynthesis;
const isAndroid = /Android/i.test(globalThis.navigator?.userAgent || "");

export function isSystemSupported() {
  return !!synth && typeof globalThis.SpeechSynthesisUtterance === "function";
}

let voicesPromise = null;

/** Lista as vozes do sistema (espera o carregamento assíncrono, até `timeout` ms). */
export function getSystemVoices({ timeout = 3000 } = {}) {
  if (!isSystemSupported()) return Promise.resolve([]);
  const now = synth.getVoices();
  if (now.length) return Promise.resolve(now);
  voicesPromise ??= new Promise((resolve) => {
    let timer = 0;
    let poll = 0;
    const done = () => {
      const list = synth.getVoices();
      clearTimeout(timer);
      clearInterval(poll);
      synth.removeEventListener?.("voiceschanged", onChange);
      voicesPromise = null; // permite tentar de novo se veio vazio
      resolve(list);
    };
    const onChange = () => {
      if (synth.getVoices().length) done();
    };
    synth.addEventListener?.("voiceschanged", onChange);
    poll = setInterval(onChange, 250);
    timer = setTimeout(done, timeout);
  });
  return voicesPromise;
}

/** Atualiza a lista quando o sistema instalar/remover vozes. Retorna função para cancelar. */
export function onVoicesChanged(callback) {
  if (!isSystemSupported()) return () => {};
  const handler = () => callback(synth.getVoices());
  synth.addEventListener?.("voiceschanged", handler);
  return () => synth.removeEventListener?.("voiceschanged", handler);
}

/** A voz escolhida (voiceURI) ou a melhor pt-BR disponível (preferindo offline). */
export async function resolveVoice(voiceId = "", lang = "pt-BR") {
  const voices = await getSystemVoices();
  return pickVoice(voices, { voiceURI: voiceId, lang });
}

let unlocked = false;
/** Chamar dentro de um gesto do usuário (iOS exige para liberar speechSynthesis). */
export function unlock() {
  if (unlocked || !isSystemSupported()) return;
  unlocked = true;
  try {
    const u = new SpeechSynthesisUtterance(" ");
    u.volume = 0;
    u.rate = 10;
    synth.speak(u);
  } catch {
    /* ignore */
  }
}

let current = null; // { cancelled, utterance, finishOne, keepAlive }

export function isSystemSpeaking() {
  return !!current || (isSystemSupported() && (synth.speaking || synth.pending));
}

/** Para imediatamente. */
export function stopSystem() {
  const c = current;
  current = null;
  if (c) {
    c.cancelled = true;
    clearInterval(c.keepAlive);
    c.finishOne?.("cancel");
  }
  if (isSystemSupported()) synth.cancel();
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Fala `text` frase a frase. Resolve quando terminar (ou for parado) com { cancelled }.
 * Callbacks: onStart(), onSentence({ index, total, text }), onEnd({ cancelled }), onError(err).
 */
export async function speakSystem(
  text,
  { voiceId = "", speed = 1, lang = "pt-BR", signal, onStart, onEnd, onError, onSentence } = {},
) {
  if (!isSystemSupported()) throw new Error("Este navegador não oferece vozes do sistema. Use a voz neural (Piper).");
  stopSystem();
  // Chrome ignora às vezes um speak() logo após cancel(): dá um respiro.
  if (synth.speaking || synth.pending) await delay(60);
  const sentences = splitSentences(String(text ?? ""));
  const state = { cancelled: false, utterance: null, finishOne: null, keepAlive: 0 };
  current = state;
  const onAbort = () => {
    if (current === state) stopSystem();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();

  const voice = await resolveVoice(voiceId, lang);
  // Bug do Chrome desktop com vozes online: pausa após ~15 s. pause/resume periódico evita
  // (no Android pause() equivale a cancel, então não aplicar lá).
  if (voice && !voice.localService && !isAndroid) {
    state.keepAlive = setInterval(() => {
      if (synth.speaking && !synth.paused) {
        synth.pause();
        synth.resume();
      }
    }, 10000);
  }

  let started = false;
  try {
    for (let index = 0; index < sentences.length && !state.cancelled; index++) {
      const sentence = sentences[index];
      await new Promise((resolve, reject) => {
        const u = new SpeechSynthesisUtterance(sentence);
        state.utterance = u; // referência forte (bug de GC do Chrome)
        if (voice) u.voice = voice;
        u.lang = voice?.lang || lang;
        u.rate = Math.min(2, Math.max(0.5, Number(speed) || 1));
        let settled = false;
        // Vigia: alguns motores nunca disparam "end".
        const watchdog = setTimeout(
          () => finishOne("timeout"),
          15000 + (sentence.length * 180) / u.rate,
        );
        const finishOne = (reason, err) => {
          if (settled) return;
          settled = true;
          clearTimeout(watchdog);
          state.finishOne = null;
          if (err) reject(err);
          else resolve(reason);
        };
        state.finishOne = finishOne;
        u.onstart = () => {
          if (!started) {
            started = true;
            onStart?.();
          }
          onSentence?.({ index, total: sentences.length, text: sentence });
        };
        u.onend = () => finishOne("end");
        u.onerror = (e) => {
          const code = e?.error || "";
          if (code === "interrupted" || code === "canceled" || state.cancelled) return finishOne("cancel");
          if (code === "not-allowed") {
            return finishOne(null, new Error("O navegador bloqueou a fala. Toque em Ouvir novamente."));
          }
          if (code === "language-unavailable" || code === "voice-unavailable") {
            return finishOne(null, new Error("A voz escolhida não está disponível neste aparelho."));
          }
          finishOne(null, new Error(`Falha ao falar o texto (${code || "erro desconhecido"}).`));
        };
        if (state.cancelled) return finishOne("cancel");
        synth.speak(u);
        // Safari às vezes fica em pausa após troca de aba.
        if (synth.paused) synth.resume();
      });
    }
  } catch (err) {
    if (current === state) stopSystem();
    clearInterval(state.keepAlive);
    signal?.removeEventListener("abort", onAbort);
    onError?.(err);
    throw err;
  }
  clearInterval(state.keepAlive);
  signal?.removeEventListener("abort", onAbort);
  const cancelled = state.cancelled;
  if (current === state) current = null;
  onEnd?.({ cancelled });
  return { cancelled };
}
