// Laboratório manual/automatizado da voz (usado por tests/harness/tts-lab.mjs via window.lab).
import * as tts from "../js/tts/index.js";
import * as piper from "../js/tts/piper.js";
import * as offline from "../js/io/offline.js";
import { parseWavHeader } from "../js/core/audio.js";

const $ = (id) => document.getElementById(id);
const log = (...a) => {
  $("log").textContent += a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ") + "\n";
};
const TEXT3 =
  "Hoje vamos testar a leitura em voz alta com acentuação e cedilha. " +
  "A síntese acontece no próprio navegador, sem enviar dados para a internet. " +
  "Se tudo der certo, você ouvirá três frases seguidas, sem pausas estranhas.";

const lab = {
  TEXT3,
  async downloadPiper() {
    const events = [];
    const t0 = performance.now();
    const st = await offline.download("piper", { onProgress: (p) => events.push(p) });
    return { ms: Math.round(performance.now() - t0), events: events.length, last: events.at(-1), st };
  },
  status: () => offline.status(),
  removePiper: () => offline.remove("piper"),
  async measure(strategy = "reuse", text = TEXT3) {
    piper.disposePiper();
    const t0 = performance.now();
    const info = await piper.loadPiper({ strategy });
    const loadMs = performance.now() - t0;
    const runs = [];
    for (let r = 0; r < 2; r++) {
      const s0 = performance.now();
      let first = null;
      const chunks = [];
      const res = await piper.synthesize(text, {
        onChunk: (c) => {
          first ??= performance.now() - s0;
          chunks.push({ index: c.index, samples: c.pcm.length, phonemeMs: c.phonemeMs, inferMs: c.inferMs });
        },
      });
      const synthMs = performance.now() - s0;
      const audioSec = res.chunks.reduce((s, c) => s + c.length, 0) / res.sampleRate;
      runs.push({
        firstChunkMs: Math.round(first),
        synthMs: Math.round(synthMs),
        audioSec: +audioSec.toFixed(2),
        rtf: +(synthMs / 1000 / audioSec).toFixed(3),
        chunks,
      });
    }
    return { strategy, workerLoadMs: info.loadMs, loadMs: Math.round(loadMs), runs };
  },
  async wav(text = TEXT3) {
    const t0 = performance.now();
    const blob = await tts.synthesizeWav(text, { speed: 1.25 });
    const header = parseWavHeader(await blob.arrayBuffer());
    return { ms: Math.round(performance.now() - t0), type: blob.type, size: blob.size, header };
  },
  async speakPiper(text = TEXT3) {
    const events = [];
    const t0 = performance.now();
    const res = await tts.speak(text, {
      engine: "piper",
      onStart: () => events.push(["start", Math.round(performance.now() - t0)]),
      onSentence: (s) => events.push(["sentence", s.index, Math.round(performance.now() - t0)]),
      onEnd: (e) => events.push(["end", e.cancelled, Math.round(performance.now() - t0)]),
    });
    return { res, events, speaking: tts.isSpeaking() };
  },
  async stopTest(text = TEXT3) {
    const events = [];
    const t0 = performance.now();
    const res = await tts.speak(text, {
      engine: "piper",
      onStart: () => {
        events.push(["start", Math.round(performance.now() - t0)]);
        setTimeout(() => {
          events.push(["stop-called", Math.round(performance.now() - t0)]);
          tts.stop();
          events.push(["after-stop-speaking", tts.isSpeaking()]);
        }, 400);
      },
      onEnd: (e) => events.push(["end", e.cancelled, Math.round(performance.now() - t0)]),
    });
    return { res, events, speakingAfter: tts.isSpeaking(), totalMs: Math.round(performance.now() - t0) };
  },
  async missingModel() {
    try {
      await tts.speak("teste", { engine: "piper" });
      return "sem erro";
    } catch (e) {
      return e.message;
    }
  },
  async voices() {
    return (await tts.listVoices()).map(
      (v) => `${v.engine}|${v.lang}|${v.name}|offline=${v.offline}|installed=${v.installed}`,
    );
  },
  piperStatus: () => tts.piperStatus(),
};
window.lab = lab;

$("dl").onclick = async () => log(await lab.downloadPiper());
$("piper").onclick = () => {
  tts.unlock();
  tts
    .speak($("text").value, { engine: "piper", onStart: () => log("início"), onEnd: (e) => log("fim", e) })
    .catch((e) => log("erro", e.message));
};
$("sys").onclick = () => {
  tts.unlock();
  tts
    .speak($("text").value, {
      engine: "system",
      onStart: () => log("início"),
      onEnd: (e) => log("fim", e),
      onSentence: (s) => log("frase", s.index),
    })
    .catch((e) => log("erro", e.message));
};
$("stop").onclick = () => tts.stop();
$("wav").onclick = async () => {
  const blob = await tts.synthesizeWav($("text").value);
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "ltts.wav";
  a.click();
};
window.labReady = true;
