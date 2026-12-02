// Configurações (diálogo): OCR, voz, comportamento, tema e dados offline.
import * as offline from "../io/offline.js";
import * as tts from "../tts/index.js";
import { $, formatBytes, h, progressFraction } from "./dom.js";
import * as result from "./result.js";
import { speakNow } from "./speech.js";
import { getPrefs, onPrefsChange, setPrefs } from "./store.js";
import { showError, toast } from "./toast.js";

const els = {};
const downloads = { ocr: null, piper: null }; // AbortController por grupo
let voicesLoaded = false;

export function applyTheme(theme) {
  const root = document.documentElement;
  if (theme === "light" || theme === "dark") root.dataset.theme = theme;
  else delete root.dataset.theme;
  const dark = theme === "dark" || (theme !== "light" && window.matchMedia?.("(prefers-color-scheme: dark)").matches);
  document.querySelector('meta[name="theme-color"]:not([media])')?.setAttribute("content", dark ? "#11151c" : "#1d4ed8");
}

export function initSettings() {
  Object.assign(els, {
    dialog: $("settings-dialog"),
    open: $("settings-btn"),
    close: $("settings-close"),
    langs: $("pref-langs"),
    quality: $("pref-quality"),
    pageDetection: $("pref-page-detection"),
    dictionary: $("pref-dictionary"),
    engine: $("pref-engine"),
    engineHint: $("pref-engine-hint"),
    voiceWrap: $("pref-voice-wrap"),
    voice: $("pref-voice"),
    voiceHint: $("pref-voice-hint"),
    speed: $("pref-speed"),
    speedValue: $("pref-speed-value"),
    testVoice: $("pref-test-voice"),
    autoSpeak: $("pref-auto-speak"),
    saveHistory: $("pref-save-history"),
    theme: $("pref-theme"),
    ocrState: $("offline-ocr-state"),
    ocrDownload: $("offline-ocr-download"),
    ocrRemove: $("offline-ocr-remove"),
    ocrProgress: $("offline-ocr-progress"),
    piperState: $("offline-piper-state"),
    piperDownload: $("offline-piper-download"),
    piperRemove: $("offline-piper-remove"),
    piperProgress: $("offline-piper-progress"),
    usage: $("offline-usage"),
    persist: $("offline-persist"),
  });

  els.open.addEventListener("click", openSettings);
  els.close.addEventListener("click", () => els.dialog.close());
  // Clique no fundo (fora do conteúdo) fecha.
  els.dialog.addEventListener("click", (ev) => {
    if (ev.target === els.dialog) els.dialog.close();
  });
  els.dialog.addEventListener("close", () => {
    els.open.setAttribute("aria-expanded", "false");
    els.open.focus();
  });

  const bind = (el, key, read = (e) => e.value) => el.addEventListener("change", () => setPrefs({ [key]: read(el) }));
  bind(els.langs, "ocrLanguages");
  bind(els.quality, "quality");
  bind(els.pageDetection, "pageDetection", (e) => e.checked);
  bind(els.dictionary, "dictionary", (e) => e.checked);
  bind(els.engine, "ttsEngine");
  bind(els.voice, "systemVoice");
  bind(els.autoSpeak, "autoSpeak", (e) => e.checked);
  bind(els.saveHistory, "saveHistory", (e) => e.checked);
  bind(els.theme, "theme");
  els.speed.addEventListener("input", () => {
    els.speedValue.textContent = formatSpeed(Number(els.speed.value));
  });
  bind(els.speed, "speed", (e) => Number(e.value));
  els.testVoice.addEventListener("click", () => speakNow("Olá! Esta é a voz que o LTTS vai usar para ler os textos."));

  els.ocrDownload.addEventListener("click", () => downloadGroup("ocr"));
  els.piperDownload.addEventListener("click", () => downloadGroup("piper"));
  els.ocrRemove.addEventListener("click", () => removeGroup("ocr"));
  els.piperRemove.addEventListener("click", () => removeGroup("piper"));
  els.persist.addEventListener("click", requestPersist);

  onPrefsChange((p, prev) => {
    fillForm(p);
    if (p.theme !== prev.theme) applyTheme(p.theme);
  });
  window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener?.("change", () => applyTheme(getPrefs().theme));
  if ("speechSynthesis" in window) {
    window.speechSynthesis.addEventListener?.("voiceschanged", () => {
      if (voicesLoaded) loadVoices();
    });
  }
  fillForm(getPrefs());
}

function formatSpeed(v) {
  return `${v.toFixed(1).replace(".", ",")}×`;
}

function fillForm(p) {
  els.langs.value = p.ocrLanguages;
  els.quality.value = p.quality;
  els.pageDetection.checked = p.pageDetection;
  els.dictionary.checked = p.dictionary;
  els.engine.value = p.ttsEngine;
  els.speed.value = String(p.speed);
  els.speedValue.textContent = formatSpeed(Number(p.speed));
  els.autoSpeak.checked = p.autoSpeak;
  els.saveHistory.checked = p.saveHistory;
  els.theme.value = p.theme;
  els.voiceWrap.hidden = p.ttsEngine !== "system";
  els.dictionary.disabled = !String(p.ocrLanguages).includes("por");
  if (voicesLoaded && els.voice.value !== (p.systemVoice || "")) els.voice.value = p.systemVoice || "";
  updateEngineHint();
}

export function openSettings() {
  if (els.dialog.open) return;
  els.dialog.showModal();
  els.open.setAttribute("aria-expanded", "true");
  els.close.focus();
  loadVoices();
  refreshOffline();
}

export function isSettingsOpen() {
  return els.dialog?.open ?? false;
}

async function loadVoices() {
  let voices = [];
  try {
    voices = (await tts.listVoices()).filter((v) => v.engine === "system");
  } catch {
    voices = [];
  }
  voicesLoaded = true;
  const pref = getPrefs().systemVoice || "";
  const isPt = (v) => /^pt/i.test(v.lang ?? "");
  const pt = voices.filter(isPt);
  const others = voices.filter((v) => !isPt(v));
  const label = (v) => `${v.name}${v.lang ? ` (${v.lang})` : ""}${v.offline ? " · offline" : ""}`;
  els.voice.replaceChildren(h("option", { value: "", text: "Automática (melhor voz em português)" }));
  if (pt.length) {
    els.voice.append(h("optgroup", { label: "Português" }, pt.map((v) => h("option", { value: v.id, text: label(v) }))));
  }
  if (others.length) {
    els.voice.append(h("optgroup", { label: "Outros idiomas" }, others.map((v) => h("option", { value: v.id, text: label(v) }))));
  }
  els.voice.value = voices.some((v) => v.id === pref) ? pref : "";
  els.voiceHint.hidden = voices.length > 0 && pt.length > 0;
  els.voiceHint.textContent =
    voices.length === 0
      ? "Este navegador não oferece vozes do sistema. Use a voz neural (Piper)."
      : "Nenhuma voz em português no sistema. Instale uma voz pt-BR no aparelho ou use a voz neural (Piper).";
}

let piperInstalled = false;

function updateEngineHint() {
  const p = getPrefs();
  els.engineHint.textContent =
    p.ttsEngine === "piper"
      ? piperInstalled
        ? "Voz neural Faber (pt-BR), funciona offline e permite baixar o áudio (.wav)."
        : "A voz neural precisa ser baixada uma vez (~93 MB). Use “Baixar voz neural” abaixo."
      : "Usa as vozes instaladas no aparelho. Algumas vozes do sistema precisam de internet.";
}

async function refreshOffline() {
  let st;
  try {
    st = await offline.status();
  } catch (err) {
    els.usage.textContent = "Não foi possível consultar o armazenamento.";
    console.warn(err);
    return;
  }
  renderGroup("ocr", st?.ocr);
  renderGroup("piper", st?.piper);
  piperInstalled = Boolean(st?.piper?.cached);
  updateEngineHint();
  const parts = [];
  if (Number.isFinite(st?.usage)) {
    parts.push(`Em uso: ${formatBytes(st.usage)}${Number.isFinite(st?.quota) && st.quota > 0 ? ` de ${formatBytes(st.quota)}` : ""}.`);
  }
  parts.push(st?.persisted ? "Dados protegidos contra limpeza automática." : "O navegador pode apagar os dados se faltar espaço.");
  els.usage.textContent = parts.join(" ");
  els.persist.hidden = Boolean(st?.persisted) || !navigator.storage?.persist;
}

function renderGroup(group, info) {
  const g = groupEls(group);
  const busy = Boolean(downloads[group]);
  const cached = Boolean(info?.cached);
  if (!busy) {
    g.state.textContent = cached
      ? `Pronto para uso offline${info?.bytes ? ` (${formatBytes(info.bytes)})` : ""}.`
      : group === "ocr"
        ? "Não baixado. O OCR baixa sozinho no primeiro uso (~40 MB)."
        : "Não baixada.";
    g.state.dataset.ok = String(cached);
  }
  g.download.hidden = cached && !busy;
  g.remove.hidden = !cached || busy;
  g.download.textContent = busy ? "Cancelar download" : group === "ocr" ? "Baixar dados do OCR" : "Baixar voz neural (~93 MB)";
}

function groupEls(group) {
  return group === "ocr"
    ? { state: els.ocrState, download: els.ocrDownload, remove: els.ocrRemove, progress: els.ocrProgress }
    : { state: els.piperState, download: els.piperDownload, remove: els.piperRemove, progress: els.piperProgress };
}

/** Baixa um grupo de dados offline. Também usado pelo primeiro uso (OCR). */
export async function downloadGroup(group, { onProgress } = {}) {
  if (downloads[group]) {
    downloads[group].abort();
    return false;
  }
  if (!navigator.onLine) {
    toast("Sem internet: conecte-se para baixar os dados.", { kind: "warn" });
    return false;
  }
  const ctrl = new AbortController();
  downloads[group] = ctrl;
  const g = groupEls(group);
  g.progress.hidden = false;
  g.progress.removeAttribute("value");
  g.state.textContent = "Baixando…";
  renderGroup(group, { cached: false });
  try {
    await offline.download(group, {
      signal: ctrl.signal,
      onProgress: (p) => {
        const f = progressFraction(p);
        if (f != null) {
          g.progress.value = f;
          g.state.textContent = `Baixando… ${Math.round(f * 100)}%`;
        }
        onProgress?.(p);
      },
    });
    offline.requestPersist?.().catch?.(() => {});
    if (group === "piper") {
      toast("Voz neural pronta para uso offline.", { kind: "ok" });
      if (getPrefs().ttsEngine !== "piper") setPrefs({ ttsEngine: "piper" });
    }
    return true;
  } catch (err) {
    if (err?.name === "AbortError") toast("Download cancelado.", { timeout: 3000 });
    else showError(err, "Não foi possível baixar os dados.");
    return false;
  } finally {
    downloads[group] = null;
    g.progress.hidden = true;
    await refreshOffline();
    result.refreshPiperStatus();
  }
}

export function isDownloading(group) {
  return Boolean(downloads[group]);
}

async function removeGroup(group) {
  try {
    await offline.remove(group);
    if (group === "piper" && getPrefs().ttsEngine === "piper") setPrefs({ ttsEngine: "system" });
    toast(group === "ocr" ? "Dados do OCR removidos deste aparelho." : "Voz neural removida deste aparelho.", { timeout: 3000 });
  } catch (err) {
    showError(err, "Não foi possível remover.");
  }
  await refreshOffline();
  result.refreshPiperStatus();
}

async function requestPersist() {
  try {
    const ok = await offline.requestPersist();
    toast(ok ? "Dados protegidos." : "O navegador não permitiu proteger os dados agora.", { kind: ok ? "ok" : "info" });
  } catch (err) {
    showError(err);
  }
  refreshOffline();
}
