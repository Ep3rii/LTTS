// Painel de resultado (comum a todas as abas): texto editável, metadados, ações e prévia.
import { TEXT_TYPES, classifyText } from "../core/text.js";
import * as history from "../io/history.js";
import { loadImage, makeThumbnail } from "../io/image.js";
import * as tts from "../tts/index.js";
import {
  $, downloadBlob, formatConfidence, formatMs, isMobileUi, objectUrlSlot, timestamp,
} from "./dom.js";
import { onSpeechChange, speakNow, stopSpeech } from "./speech.js";
import { getPrefs, onPrefsChange } from "./store.js";
import { showError, toast } from "./toast.js";

const els = {};
const urls = { original: objectUrlSlot(), processed: objectUrlSlot() };
let piperInstalled = false;
let wavBusy = false;

const STAGE_LABELS = {
  load: "Carregando o OCR…",
  loading: "Carregando o OCR…",
  model: "Carregando o OCR…",
  init: "Preparando…",
  preprocess: "Preparando a imagem…",
  page: "Detectando a página…",
  recognize: "Reconhecendo o texto…",
  ocr: "Reconhecendo o texto…",
  pass: "Reconhecendo o texto…",
  vote: "Combinando os passes…",
  dictionary: "Corrigindo palavras…",
  dict: "Corrigindo palavras…",
};

export function initResult() {
  Object.assign(els, {
    panel: $("result-panel"),
    sheetToggle: $("sheet-toggle"),
    status: $("result-status"),
    progress: $("result-progress"),
    text: $("result-text"),
    type: $("result-type"),
    conf: $("result-conf"),
    passes: $("result-passes"),
    corrected: $("result-corrected"),
    time: $("result-time"),
    speak: $("speak-btn"),
    stop: $("stop-btn"),
    copy: $("copy-btn"),
    share: $("share-btn"),
    txt: $("download-txt"),
    wav: $("download-wav"),
    wavHint: $("wav-hint"),
    compare: $("compare"),
    compareOriginal: $("compare-original"),
    compareProcessed: $("compare-processed"),
    speechState: $("speech-state"),
  });

  els.share.hidden = typeof navigator.share !== "function";
  els.speak.addEventListener("click", speakCurrent);
  els.stop.addEventListener("click", stopSpeech);
  els.copy.addEventListener("click", copyText);
  els.share.addEventListener("click", shareText);
  els.txt.addEventListener("click", downloadTxt);
  els.wav.addEventListener("click", downloadWav);
  els.text.addEventListener("input", () => {
    els.panel.dataset.empty = String(!els.text.value.trim());
    updateButtons();
  });
  els.sheetToggle.addEventListener("click", () => setSheetExpanded(els.panel.dataset.expanded !== "true"));

  onSpeechChange((speaking) => {
    els.stop.disabled = !speaking;
    els.speechState.textContent = speaking ? "Falando…" : "";
    els.panel.dataset.speaking = String(speaking);
  });
  onPrefsChange((p, prev) => {
    if (p.ttsEngine !== prev.ttsEngine) refreshPiperStatus();
  });
  els.stop.disabled = true;
  refreshPiperStatus();
  updateButtons();
}

export async function refreshPiperStatus() {
  try {
    const st = await tts.piperStatus();
    piperInstalled = Boolean(st?.installed);
  } catch {
    piperInstalled = false;
  }
  updateButtons();
}

function wavAvailable() {
  return getPrefs().ttsEngine === "piper" && piperInstalled;
}

function updateButtons() {
  const hasText = Boolean(els.text.value.trim());
  for (const b of [els.speak, els.copy, els.share, els.txt]) b.disabled = !hasText;
  const wavOk = wavAvailable();
  // aria-disabled (e não disabled) para o toque/clique explicar o motivo.
  els.wav.setAttribute("aria-disabled", String(!wavOk || !hasText || wavBusy));
  els.wavHint.hidden = wavOk;
  els.wavHint.textContent =
    getPrefs().ttsEngine === "piper"
      ? "Baixar .wav: baixe a voz neural em Configurações → Dados offline."
      : "Baixar .wav só funciona com a voz neural (Piper): as vozes do sistema não permitem gravar o áudio.";
}

export function setSheetExpanded(expanded) {
  els.panel.dataset.expanded = String(expanded);
  els.sheetToggle.setAttribute("aria-expanded", String(expanded));
  els.sheetToggle.setAttribute("aria-label", expanded ? "Recolher o texto lido" : "Expandir o texto lido");
}

export function getText() {
  return els.text.value;
}

/** Indica leitura em andamento (status textual + barra). */
export function setBusy(busy, message = "Lendo…") {
  els.text.setAttribute("aria-busy", String(busy));
  els.panel.dataset.busy = String(busy);
  els.progress.hidden = !busy;
  if (busy) {
    els.progress.removeAttribute("value");
    setStatus(message);
  }
}

export function setStatus(message) {
  els.status.textContent = message ?? "";
}

export function setProgress(fraction) {
  if (fraction == null || !Number.isFinite(fraction)) els.progress.removeAttribute("value");
  else els.progress.value = Math.max(0, Math.min(1, fraction));
}

/** Converte o onProgress do pipeline em texto de status. */
export function describeProgress(p) {
  if (typeof p === "string") return STAGE_LABELS[p] ?? p;
  const stage = p?.stage ?? p?.status ?? "";
  const key = String(stage).toLowerCase();
  const label =
    p?.message ??
    STAGE_LABELS[key] ??
    Object.entries(STAGE_LABELS).find(([k]) => key.includes(k))?.[1] ??
    "Lendo…";
  if (Number.isFinite(p?.pass) && Number.isFinite(p?.passes) && p.passes > 1) {
    return `${label} (passe ${p.pass}/${p.passes})`;
  }
  return label;
}

function setMeta({ type = "—", conf = "—", passes = "—", corrected = "—", time = "—" } = {}) {
  els.type.textContent = type;
  els.conf.textContent = conf;
  els.passes.textContent = passes;
  els.corrected.textContent = corrected;
  els.time.textContent = time;
}

function typeLabel(text, textType) {
  const key = textType ?? safeClassify(text);
  return TEXT_TYPES?.[key] ?? "—";
}

function safeClassify(text) {
  try {
    return classifyText(text);
  } catch {
    return null;
  }
}

/** Texto parcial (PDF/lote em andamento). */
export function setText(text, origin = "reading") {
  els.panel.dataset.origin = origin;
  els.text.value = text;
  els.panel.dataset.empty = String(!text.trim());
  updateButtons();
}

/**
 * Mostra um resultado do OCR (ou texto pronto).
 * result: { text, textType?, confidence?, passes?, corrected?, ms?, preview? }
 * ctx: { original?: Blob|null, source, title, thumbSource?, save = true, announce = true, extra? }
 */
export async function showResult(result, ctx = {}) {
  const text = String(result.text ?? "");
  setText(text);
  setMeta({
    type: typeLabel(text, result.textType),
    conf: formatConfidence(result.confidence),
    passes: Number.isFinite(result.passes) ? String(result.passes) : "—",
    corrected: Number.isFinite(result.corrected) ? String(result.corrected) : "—",
    time: formatMs(result.ms),
  });
  showCompare(ctx.original ?? null, result.preview ?? null);
  if (ctx.announce !== false) {
    if (!text.trim()) setStatus("Nenhum texto encontrado.");
    else {
      const words = text.trim().split(/\s+/).length;
      const conf = Number.isFinite(result.confidence) ? ` · confiança ${formatConfidence(result.confidence)}` : "";
      setStatus(`Lido: ${typeLabel(text, result.textType)} · ${words} ${words === 1 ? "palavra" : "palavras"}${conf}.${ctx.extra ? ` ${ctx.extra}` : ""}`);
    }
  }
  if (text.trim() && ctx.save !== false && getPrefs().saveHistory) {
    saveToHistory(text, result.confidence, ctx).catch((err) => console.warn("Histórico:", err));
  }
}

/** Mostra um texto vindo do histórico (sem salvar de novo). */
export function showStoredText(item) {
  setText(item.text ?? "", "history");
  setMeta({ type: typeLabel(item.text ?? ""), conf: formatConfidence(item.confidence) });
  showCompare(null, null);
  setStatus(item.title ? `Aberto do histórico: ${item.title}` : "Aberto do histórico.");
}

async function saveToHistory(text, confidence, ctx) {
  let thumbnail = null;
  if (ctx.thumbSource) {
    try {
      const src = ctx.thumbSource instanceof Blob ? await loadImage(ctx.thumbSource) : ctx.thumbSource;
      thumbnail = await makeThumbnail(src);
      if (src !== ctx.thumbSource) src.close?.();
    } catch {
      thumbnail = null; // formato que o navegador não decodifica: salva sem miniatura
    }
  }
  await history.addReading({
    source: ctx.source ?? "image",
    title: ctx.title || text.trim().slice(0, 60),
    text,
    confidence: Number.isFinite(confidence) ? confidence : null,
    ...(thumbnail ? { thumbnail } : {}),
  });
  document.dispatchEvent(new CustomEvent("ltts:history-changed"));
}

function showCompare(original, processed) {
  const o = urls.original.set(original);
  const p = urls.processed.set(processed);
  els.compare.hidden = !(o || p);
  els.compareOriginal.parentElement.hidden = !o;
  els.compareProcessed.parentElement.hidden = !p;
  if (o) els.compareOriginal.src = o;
  else els.compareOriginal.removeAttribute("src");
  if (p) els.compareProcessed.src = p;
  else els.compareProcessed.removeAttribute("src");
}

export function clearResult() {
  setText("");
  setMeta();
  showCompare(null, null);
  setStatus("");
}

export function speakCurrent() {
  const text = els.text.value.trim();
  if (!text) {
    toast("Não há texto para ouvir.", { kind: "warn", timeout: 3000 });
    return;
  }
  speakNow(text);
}

async function copyText() {
  const text = els.text.value;
  try {
    await navigator.clipboard.writeText(text);
    toast("Texto copiado.", { kind: "ok", timeout: 2500 });
  } catch {
    els.text.focus();
    els.text.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    toast(ok ? "Texto copiado." : "Não foi possível copiar. Selecione o texto e copie manualmente.", {
      kind: ok ? "ok" : "warn",
    });
  }
}

async function shareText() {
  const text = els.text.value.trim();
  if (!text) return;
  try {
    await navigator.share({ title: "Texto lido — LTTS", text });
  } catch (err) {
    if (err?.name !== "AbortError") showError(err, "Não foi possível compartilhar.");
  }
}

function downloadTxt() {
  const text = els.text.value;
  if (!text.trim()) return;
  downloadBlob(new Blob([text.replace(/\r?\n/g, "\r\n")], { type: "text/plain;charset=utf-8" }), `ltts-${timestamp()}.txt`);
}

async function downloadWav() {
  if (!wavAvailable()) {
    toast(
      getPrefs().ttsEngine === "piper"
        ? "Para baixar o áudio, baixe primeiro a voz neural em Configurações → Dados offline."
        : "As vozes do sistema não permitem gravar o áudio. Escolha a voz neural (Piper) em Configurações para baixar .wav.",
      { kind: "info", timeout: 7000 },
    );
    return;
  }
  const text = els.text.value.trim();
  if (!text || wavBusy) return;
  wavBusy = true;
  updateButtons();
  const prev = els.status.textContent;
  setStatus("Gerando o áudio…");
  try {
    const blob = await tts.synthesizeWav(text, { speed: getPrefs().speed });
    downloadBlob(blob, `ltts-${timestamp()}.wav`);
    setStatus("Áudio gerado.");
  } catch (err) {
    setStatus(prev);
    showError(err, "Não foi possível gerar o áudio.");
  } finally {
    wavBusy = false;
    updateButtons();
  }
}

/** No celular, ao mostrar um resultado fora da câmera, rola até ele. */
export function revealResult() {
  if (isMobileUi() && document.body.dataset.tab !== "camera") {
    els.panel.scrollIntoView({ behavior: "smooth", block: "start" });
  }
}
