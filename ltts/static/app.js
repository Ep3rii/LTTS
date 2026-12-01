// LTTS 2.0 — frontend (JS puro, sem dependências, sem acesso à rede externa).
// Todas as requisições vão para a própria origem (servidor local FastAPI).

const PREFS_KEY = "ltts.prefs.v1";
const CAMERA_TICK_MS = 200;
const STABLE_DIFF = 6; // diferença média (0–255) abaixo da qual o quadro é "parado"
const CHANGE_DIFF = 16; // diferença mínima vs último quadro enviado para nova leitura
const STABLE_MS = 800;
const SIMILARITY_LIMIT = 0.85;
const PREVIEW_DEBOUNCE_MS = 250;
const SMALL_W = 64;
const SMALL_H = 36;
const AUDIO_TARGET_KEY = "ltts.audioTarget.v1";
const MAX_UPLOAD_SIDE = 2560; // maior lado das imagens enviadas (câmera, foto, upload)
const JPEG_QUALITY = 0.9;
const MOBILE_QUERY = "(max-width: 760px) and (pointer: coarse)";

const $ = (id) => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Elemento #${id} não encontrado`);
  return el;
};

const els = {
  appStatus: $("app-status"),
  banner: $("banner"),
  langList: $("lang-list"),
  voiceSelect: $("voice-select"),
  voiceHint: $("voice-hint"),
  speed: $("speed"),
  speedValue: $("speed-value"),
  autoSpeak: $("auto-speak"),
  advanced: $("advanced"),
  mode: $("mode"),
  alpha: $("alpha"),
  alphaValue: $("alpha-value"),
  beta: $("beta"),
  betaValue: $("beta-value"),
  binarize: $("binarize"),
  threshold: $("threshold"),
  deskew: $("deskew"),
  minConfidence: $("min-confidence"),
  minConfidenceValue: $("min-confidence-value"),
  livePreview: $("live-preview"),
  livePreviewEmpty: $("live-preview-empty"),
  video: $("video"),
  cameraPlaceholder: $("camera-placeholder"),
  cameraState: $("camera-state"),
  cameraToggle: $("camera-toggle"),
  captureBtn: $("capture-btn"),
  continuous: $("continuous"),
  cameraSelectWrap: $("camera-select-wrap"),
  cameraSelect: $("camera-select"),
  dropzone: $("dropzone"),
  fileInput: $("file-input"),
  compare: $("compare"),
  compareOriginal: $("compare-original"),
  compareProcessed: $("compare-processed"),
  batch: $("batch"),
  batchSummary: $("batch-summary"),
  batchProgress: $("batch-progress"),
  batchList: $("batch-list"),
  pdfInput: $("pdf-input"),
  pdfForceOcr: $("pdf-force-ocr"),
  pdfCancel: $("pdf-cancel"),
  batchCancel: $("batch-cancel"),
  pdfStatus: $("pdf-status"),
  pdfProgressLabel: $("pdf-progress-label"),
  pdfProgress: $("pdf-progress"),
  resultText: $("result-text"),
  resultType: $("result-type"),
  resultTime: $("result-time"),
  resultConf: $("result-conf"),
  speakBtn: $("speak-btn"),
  stopBtn: $("stop-btn"),
  copyBtn: $("copy-btn"),
  downloadTxt: $("download-txt"),
  downloadWav: $("download-wav"),
  speechState: $("speech-state"),
  player: $("player"),
  toasts: $("toasts"),
  // Modo celular
  pairBtn: $("pair-btn"),
  settingsBtn: $("settings-btn"),
  settingsClose: $("settings-close"),
  audioTargetWrap: $("audio-target-wrap"),
  audioTarget: $("audio-target"),
  cameraPlaceholderText: $("camera-placeholder-text"),
  cameraStart: $("camera-start"),
  photoInput: $("photo-input"),
  torchBtn: $("torch-btn"),
  cameraOffFab: $("camera-off-fab"),
  camFabs: $("cam-fabs"),
  switchCamera: $("switch-camera"),
  fabCapture: $("fab-capture"),
  fabContinuous: $("fab-continuous"),
  secureWarning: $("secure-warning"),
  resultPanel: $("result-panel"),
  sheetToggle: $("sheet-toggle"),
  pairDialog: $("pair-dialog"),
  pairClose: $("pair-close"),
  pairLoading: $("pair-loading"),
  pairDisabled: $("pair-disabled"),
  pairEnabled: $("pair-enabled"),
  pairQr: $("pair-qr"),
  pairIpWrap: $("pair-ip-wrap"),
  pairIp: $("pair-ip"),
  pairPin: $("pair-pin"),
  pairUrls: $("pair-urls"),
  pairSessions: $("pair-sessions"),
  pairReset: $("pair-reset"),
};

const state = {
  config: null,
  tab: "camera",
  lastImage: null, // Blob da última imagem (câmera ou upload) para a prévia ao vivo
  objectUrls: { original: null, preview: null, audio: null },
  previewTimer: 0,
  previewAbort: null,
  speech: { queue: [], speaking: false, generation: 0, abort: null, hostTimer: 0, hostUsed: false },
  health: null, // resposta de /api/health (client_is_local, lan, host_audio, paired...)
  tabTouched: false, // o usuário já escolheu uma aba nesta visita
  audioUnlocked: false,
  audioUnlocking: false,
  redirecting: false, // indo para /pair (401): sem avisos de erro
  pairing: null, // última resposta de /api/pairing
  camera: {
    stream: null,
    timer: 0,
    small: null,
    prevFrame: null,
    lastSentFrame: null,
    stableSince: 0,
    inFlight: false,
    lastText: "",
    startId: 0, // invalida aberturas de câmera pendentes (getUserMedia em andamento)
    torchOn: false,
    wakeLock: null,
    wakeLockPending: false,
    resumeOnVisible: false,
  },
  // Leitura atual (imagem, lote, PDF ou câmera): só a mais recente escreve no resultado.
  reading: { id: 0, kind: null, abort: null },
  prefsReady: false, // só grava preferências depois de carregar /api/config
};

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

function isAbort(err) {
  return err?.name === "AbortError";
}

async function errorFromResponse(res) {
  let detail = "";
  try {
    const data = await res.json();
    if (typeof data?.detail === "string") detail = data.detail;
    else if (Array.isArray(data?.detail)) {
      detail = data.detail.map((d) => d?.msg ?? String(d)).join("; ");
    }
  } catch {
    // corpo não é JSON
  }
  if (!detail) {
    const fallback = {
      400: "Requisição inválida.",
      403: "Acesso recusado pelo servidor local.",
      404: "Recurso não encontrado.",
      413: "Arquivo grande demais.",
      503: "Modelos não instalados. Rode install.bat.",
    };
    detail = fallback[res.status] ?? `Erro ${res.status} no servidor local.`;
  }
  return new ApiError(detail, res.status);
}

async function apiFetch(url, options = {}) {
  let res;
  try {
    res = await fetch(url, options);
  } catch (err) {
    if (isAbort(err)) throw err;
    throw new ApiError("Não foi possível falar com o servidor local do LTTS. Ele está rodando?", 0);
  }
  if (res.status === 401) {
    // Aparelho não pareado (ou sessão expirada/revogada): volta para a tela do PIN.
    if (!state.redirecting) {
      state.redirecting = true;
      location.assign("/pair");
    }
    throw new ApiError("Este aparelho não está pareado.", 401);
  }
  if (!res.ok) throw await errorFromResponse(res);
  return res;
}

async function* readNdjson(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  const parse = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return null;
    try {
      return JSON.parse(trimmed);
    } catch {
      console.warn("Linha NDJSON inválida ignorada:", trimmed);
      return null;
    }
  };
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const event = parse(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        if (event) yield event;
        nl = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    const last = parse(buffer);
    if (last) yield last;
  } finally {
    reader.releaseLock();
  }
}

function setObjectUrl(slot, blob) {
  if (state.objectUrls[slot]) URL.revokeObjectURL(state.objectUrls[slot]);
  state.objectUrls[slot] = blob ? URL.createObjectURL(blob) : null;
  return state.objectUrls[slot];
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function formatMs(ms) {
  if (!Number.isFinite(ms)) return "—";
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function isMobileUi() {
  try {
    return window.matchMedia(MOBILE_QUERY).matches;
  } catch {
    return false;
  }
}

function isRemoteClient() {
  return state.health?.client_is_local === false;
}

// ---------------------------------------------------------------------------
// Redução de imagens no cliente (economiza Wi-Fi no celular)
// ---------------------------------------------------------------------------

function fitSize(width, height, max = MAX_UPLOAD_SIDE) {
  const scale = Math.min(1, max / Math.max(width, height));
  return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
}

function drawToJpeg(source, width, height) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d").drawImage(source, 0, 0, width, height);
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", JPEG_QUALITY));
}

async function decodeBitmap(blob) {
  if (typeof createImageBitmap !== "function") return null;
  try {
    // Respeita a orientação EXIF (foto "deitada" do celular).
    return await createImageBitmap(blob, { imageOrientation: "from-image" });
  } catch {
    try {
      return await createImageBitmap(blob); // navegador sem suporte à opção
    } catch {
      return null; // formato que o navegador não decodifica (ex.: HEIC): envia o original
    }
  }
}

// Reduz a imagem para ≤ MAX_UPLOAD_SIDE no maior lado (JPEG 0,9). Imagens menores vão
// como estão (o servidor já aplica a orientação EXIF). Mantém o nome do arquivo.
async function shrinkImage(file) {
  if (!(file instanceof Blob) || isPdf(file)) return file;
  const bmp = await decodeBitmap(file);
  if (!bmp) return file;
  try {
    if (Math.max(bmp.width, bmp.height) <= MAX_UPLOAD_SIDE) return file;
    const [w, h] = fitSize(bmp.width, bmp.height);
    const blob = await drawToJpeg(bmp, w, h);
    if (!blob) return file;
    const name = file instanceof File && file.name ? file.name : "foto.jpg";
    return new File([blob], name, { type: "image/jpeg", lastModified: Date.now() });
  } catch {
    return file;
  } finally {
    bmp.close?.();
  }
}

async function prepareUploads(files) {
  const out = [];
  for (const f of files) out.push(isPdf(f) ? f : await shrinkImage(f)); // um por vez: pouca memória
  return out;
}

// WAV PCM 8 bits mudo e curtinho, usado para "destravar" o áudio no iOS.
function silentWav() {
  const samples = 800; // 0,1 s a 8 kHz
  const buf = new ArrayBuffer(44 + samples);
  const v = new DataView(buf);
  const str = (off, s) => [...s].forEach((c, i) => v.setUint8(off + i, c.charCodeAt(0)));
  str(0, "RIFF");
  v.setUint32(4, 36 + samples, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, 8000, true);
  v.setUint32(28, 8000, true);
  v.setUint16(32, 1, true);
  v.setUint16(34, 8, true);
  str(36, "data");
  v.setUint32(40, samples, true);
  for (let i = 0; i < samples; i++) v.setUint8(44 + i, 128);
  return new Blob([buf], { type: "audio/wav" });
}

const UNLOCK_EVENTS = ["touchend", "pointerup", "click", "keydown"];

function removeUnlockListeners() {
  for (const type of UNLOCK_EVENTS) document.removeEventListener(type, unlockAudio, { capture: true });
}

// iOS só deixa tocar áudio sem toque depois de um play() que deu certo num gesto do usuário.
// O flag só vira true quando o play() resolve; um toque que não conta como gesto (ex.: fim
// de uma rolagem) é rejeitado e o próximo toque tenta de novo.
function unlockAudio() {
  if (state.audioUnlocked || state.audioUnlocking) return;
  const player = els.player;
  if (state.speech.speaking && !player.paused) return; // já está tocando algo de verdade
  if (player.getAttribute("src") && player.paused && !state.speech.speaking) {
    // src preso de um play() rejeitado antes: limpa e destrava com o WAV mudo.
    player.removeAttribute("src");
    player.load();
  }
  if (player.getAttribute("src")) {
    // Fala pendente (play rejeitado fora do gesto): tenta tocá-la agora, dentro do toque.
    state.audioUnlocking = true;
    Promise.resolve(player.play())
      .then(() => {
        state.audioUnlocked = true;
        removeUnlockListeners();
      })
      .catch(() => {})
      .finally(() => {
        state.audioUnlocking = false;
      });
    return;
  }
  const url = URL.createObjectURL(silentWav());
  player.src = url;
  state.audioUnlocking = true;
  const cleanup = () => {
    state.audioUnlocking = false;
    if (player.src === url) {
      player.pause();
      player.removeAttribute("src");
      player.load();
    }
    URL.revokeObjectURL(url);
  };
  let p;
  try {
    p = player.play();
  } catch {
    cleanup();
    return;
  }
  Promise.resolve(p).then(
    () => {
      state.audioUnlocked = true;
      removeUnlockListeners();
      cleanup();
    },
    cleanup,
  );
}

function isTextField(el) {
  if (!el) return false;
  if (el.isContentEditable) return true;
  if (el.tagName === "TEXTAREA" || el.tagName === "SELECT") return true;
  if (el.tagName !== "INPUT") return false;
  return !["checkbox", "radio", "range", "button", "submit", "file"].includes(el.type);
}

// Elementos em que o Espaço tem função própria (acionar botão, aba, link, caixa de
// seleção...) e não deve ser sequestrado pelo atalho de captura da câmera.
const INTERACTIVE_SELECTOR = [
  "button", "a[href]", "summary", "select", "textarea", "input", "audio", "video[controls]",
  "[role=tab]", "[role=button]", "[role=link]", "[role=checkbox]", "[role=menuitem]",
  "[contenteditable]",
].join(",");

function spaceHasOwnMeaning(el) {
  if (!el || el === document.body || el === document.documentElement) return false;
  if (el.isContentEditable) return true;
  return typeof el.matches === "function" && el.matches(INTERACTIVE_SELECTOR);
}

// ---------------------------------------------------------------------------
// Similaridade de texto (coeficiente de Dice sobre bigramas)
// ---------------------------------------------------------------------------

function normalizeForCompare(text) {
  return text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function bigrams(text) {
  const map = new Map();
  for (let i = 0; i < text.length - 1; i++) {
    const bg = text.slice(i, i + 2);
    map.set(bg, (map.get(bg) ?? 0) + 1);
  }
  return map;
}

function similarity(a, b) {
  const x = normalizeForCompare(a);
  const y = normalizeForCompare(b);
  if (x === y) return 1;
  if (x.length < 2 || y.length < 2) return 0;
  const bx = bigrams(x);
  const by = bigrams(y);
  let inter = 0;
  for (const [bg, n] of bx) inter += Math.min(n, by.get(bg) ?? 0);
  return (2 * inter) / (x.length - 1 + (y.length - 1));
}

// ---------------------------------------------------------------------------
// Avisos acessíveis
// ---------------------------------------------------------------------------

function toast(message, kind = "info", timeoutMs = 6000) {
  const box = document.createElement("div");
  box.className = "toast";
  box.dataset.kind = kind;
  box.setAttribute("role", kind === "error" ? "alert" : "status");
  const p = document.createElement("p");
  p.textContent = message;
  const close = document.createElement("button");
  close.type = "button";
  close.setAttribute("aria-label", "Fechar aviso");
  close.textContent = "×";
  close.addEventListener("click", () => box.remove());
  box.append(p, close);
  els.toasts.append(box);
  while (els.toasts.children.length > 4) els.toasts.firstElementChild.remove();
  if (timeoutMs > 0) setTimeout(() => box.remove(), kind === "error" ? timeoutMs * 1.5 : timeoutMs);
}

function showError(err) {
  if (isAbort(err) || state.redirecting) return;
  console.error(err);
  toast(err instanceof ApiError ? err.message : `Erro inesperado: ${err?.message ?? err}`, "error");
}

// ---------------------------------------------------------------------------
// Preferências (localStorage protegido)
// ---------------------------------------------------------------------------

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    const data = raw ? JSON.parse(raw) : null;
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

function savePrefs() {
  if (!state.prefsReady) return;
  const prefs = {
    voice: els.voiceSelect.value,
    speed: Number(els.speed.value),
    languages: selectedLanguages(),
    autoSpeak: els.autoSpeak.checked,
    tab: state.tab,
    advanced: {
      open: els.advanced.open,
      mode: els.mode.value,
      alpha: els.alpha.value,
      beta: els.beta.value,
      binarize: els.binarize.checked,
      threshold: els.threshold.value,
      deskew: els.deskew.checked,
      minConfidence: els.minConfidence.value,
    },
  };
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // armazenamento indisponível (modo privado, bloqueado): segue sem salvar
  }
}

function applyAdvancedPrefs(adv) {
  if (!adv || typeof adv !== "object") return;
  if (["auto", "manual", "none"].includes(adv.mode)) els.mode.value = adv.mode;
  if (adv.alpha != null) els.alpha.value = adv.alpha;
  if (adv.beta != null) els.beta.value = adv.beta;
  if (typeof adv.binarize === "boolean") els.binarize.checked = adv.binarize;
  if (typeof adv.threshold === "string") els.threshold.value = adv.threshold;
  if (typeof adv.deskew === "boolean") els.deskew.checked = adv.deskew;
  if (adv.minConfidence != null) els.minConfidence.value = adv.minConfidence;
  if (typeof adv.open === "boolean") els.advanced.open = adv.open;
}

// ---------------------------------------------------------------------------
// Configuração e saúde
// ---------------------------------------------------------------------------

function selectedLanguages() {
  return [...els.langList.querySelectorAll("input[type=checkbox]:checked")].map((i) => i.value);
}

function renderLanguages(languages, selected) {
  els.langList.replaceChildren();
  for (const { code, name } of languages) {
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = code;
    input.checked = selected.includes(code);
    input.addEventListener("change", onLanguagesChange);
    const span = document.createElement("span");
    span.textContent = name;
    label.append(input, span);
    els.langList.append(label);
  }
}

function renderVoices(voices, preferred) {
  els.voiceSelect.replaceChildren();
  for (const v of voices) {
    const opt = document.createElement("option");
    opt.value = v.id;
    opt.textContent = v.available ? v.name : `${v.name} (não instalada)`;
    opt.disabled = !v.available;
    opt.dataset.lang = v.lang;
    els.voiceSelect.append(opt);
  }
  const available = voices.filter((v) => v.available);
  const pick = available.find((v) => v.id === preferred) ?? available[0];
  if (pick) els.voiceSelect.value = pick.id;
  els.voiceSelect.disabled = available.length === 0;
  els.voiceHint.hidden = available.length > 0;
  els.voiceHint.textContent = "Nenhuma voz instalada. Rode install.bat para baixar as vozes.";
}

function voiceAvailable() {
  const opt = els.voiceSelect.selectedOptions[0];
  return Boolean(opt && !opt.disabled);
}

function onLanguagesChange() {
  const langs = selectedLanguages();
  if (langs.length === 0) {
    toast("Selecione ao menos um idioma. Usando o padrão do servidor.", "warn", 4000);
  } else {
    suggestVoiceFor(langs[0], langs);
  }
  savePrefs();
}

function suggestVoiceFor(firstLang, langs) {
  const current = els.voiceSelect.selectedOptions[0];
  if (current && !current.disabled && langs.includes(current.dataset.lang)) return;
  const match = [...els.voiceSelect.options].find((o) => !o.disabled && o.dataset.lang === firstLang);
  if (match && match !== current) {
    els.voiceSelect.value = match.value;
    toast(`Voz ajustada para ${match.textContent}.`, "info", 3000);
  }
}

function renderBanner(health) {
  const messages = [];
  if (health && health.ocr_models === false) {
    messages.push("Os modelos de OCR não estão instalados — a leitura de imagens não vai funcionar.");
  }
  if (health && Array.isArray(health.voices_available) && health.voices_available.length === 0) {
    messages.push("Nenhuma voz está instalada — não será possível ouvir o texto.");
  }
  els.banner.replaceChildren();
  if (messages.length === 0) {
    els.banner.hidden = true;
    return;
  }
  for (const m of messages) {
    const p = document.createElement("p");
    p.textContent = m;
    els.banner.append(p);
  }
  const how = document.createElement("p");
  how.append("Para instalar, rode ");
  const code = document.createElement("code");
  code.textContent = "install.bat";
  how.append(code, " (uma única vez, com internet) e reinicie o LTTS.");
  els.banner.append(how);
  els.banner.hidden = false;
}

async function loadConfigAndHealth(prefs) {
  const [cfgRes, healthRes] = await Promise.allSettled([
    apiFetch("/api/config").then((r) => r.json()),
    apiFetch("/api/health").then((r) => r.json()),
  ]);
  if (cfgRes.status === "fulfilled") {
    const cfg = cfgRes.value;
    state.config = cfg;
    const known = new Set((cfg.ocr_languages ?? []).map((l) => l.code));
    const prefLangs = Array.isArray(prefs.languages) ? prefs.languages.filter((c) => known.has(c)) : [];
    renderLanguages(cfg.ocr_languages ?? [], prefLangs.length ? prefLangs : cfg.default_ocr_languages ?? []);
    renderVoices(cfg.voices ?? [], prefs.voice ?? cfg.default_voice);
    state.prefsReady = true;
  } else {
    showError(cfgRes.reason);
  }
  if (healthRes.status === "fulfilled") {
    const h = healthRes.value;
    state.health = h && typeof h === "object" ? h : null;
    renderBanner(h);
    const ok = h.ocr_models && (h.voices_available?.length ?? 0) > 0;
    const where = isRemoteClient() ? "Conectado ao PC" : "Pronto";
    els.appStatus.textContent = ok ? `${where} · v${h.version}` : `Instalação incompleta · v${h.version}`;
    els.appStatus.dataset.ok = String(Boolean(ok));
    applyClientMode();
  } else {
    els.appStatus.textContent = "Servidor indisponível";
    els.appStatus.dataset.ok = "false";
  }
}

// Ajusta a interface ao tipo de cliente: PC (local) ou celular pareado (remoto).
function applyClientMode() {
  const h = state.health;
  els.pairBtn.hidden = h?.client_is_local !== true; // "Conectar celular" só no próprio PC
  els.audioTargetWrap.hidden = !hostAudioOffered();
  if (isRemoteClient() && !state.tabTouched && state.tab !== "camera") selectTab("camera");
  if (isRemoteClient() && h?.paired === false && !state.redirecting) {
    state.redirecting = true;
    location.assign("/pair");
  }
}

// ---------------------------------------------------------------------------
// Conectar celular (diálogo com QR code e PIN; só no PC)
// ---------------------------------------------------------------------------

const pairUi = { pollTimer: 0, ipIndex: 0, busy: false };

function formatPin(pin) {
  const s = String(pin ?? "").replace(/\D/g, "");
  return s.length === 6 ? `${s.slice(0, 3)} ${s.slice(3)}` : s;
}

function safeOrigin(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? `${u.origin}/` : "";
  } catch {
    return "";
  }
}

// Converte o SVG do servidor em <img src="data:...">: um SVG dentro de <img> não executa
// scripts nem carrega nada, e o texto nunca vira HTML da página.
function qrDataUrl(svgText) {
  if (typeof svgText !== "string" || !svgText.includes("<svg")) return "";
  const doc = new DOMParser().parseFromString(svgText, "image/svg+xml");
  const root = doc.documentElement;
  if (!root || root.localName !== "svg" || doc.getElementsByTagName("parsererror").length) return "";
  const xml = new XMLSerializer().serializeToString(root);
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`;
}

function showPairQr() {
  const urls = Array.isArray(state.pairing?.urls) ? state.pairing.urls : [];
  const entry = urls[pairUi.ipIndex] ?? urls[0];
  const src = entry ? qrDataUrl(entry.qr_svg) : "";
  if (src) {
    els.pairQr.src = src;
    els.pairQr.alt = `QR code para abrir o LTTS no celular (${safeOrigin(entry.url) || entry.ip})`;
    els.pairQr.hidden = false;
  } else {
    els.pairQr.removeAttribute("src");
    els.pairQr.hidden = true;
  }
}

function renderPairing(data) {
  state.pairing = data && typeof data === "object" ? data : null;
  els.pairLoading.hidden = true;
  const enabled = Boolean(state.pairing?.enabled);
  els.pairDisabled.hidden = enabled;
  els.pairEnabled.hidden = !enabled;
  if (!enabled) return;
  const d = state.pairing;
  const urls = Array.isArray(d.urls) ? d.urls : [];
  const prevIp = urls.length ? els.pairIp.selectedOptions[0]?.textContent : null;
  els.pairIp.replaceChildren();
  urls.forEach((u, i) => {
    const opt = document.createElement("option");
    opt.value = String(i);
    opt.textContent = String(u.ip ?? `Endereço ${i + 1}`);
    els.pairIp.append(opt);
  });
  const keep = urls.findIndex((u) => String(u.ip) === prevIp);
  pairUi.ipIndex = keep >= 0 ? keep : 0;
  if (urls.length) els.pairIp.value = String(pairUi.ipIndex);
  els.pairIpWrap.hidden = urls.length <= 1;
  showPairQr();

  els.pairPin.textContent = formatPin(d.pin) || "—";
  els.pairUrls.replaceChildren();
  for (const u of urls) {
    const origin = safeOrigin(u.url);
    if (!origin) continue;
    const li = document.createElement("li");
    const code = document.createElement("code");
    code.textContent = origin;
    li.append(code);
    els.pairUrls.append(li);
  }
  if (!urls.length) {
    const li = document.createElement("li");
    li.textContent = "Nenhum endereço de rede encontrado. Confira se o PC está conectado à Wi-Fi.";
    els.pairUrls.append(li);
  }
  const n = Number(d.sessions) || 0;
  els.pairSessions.textContent =
    n === 0 ? "Nenhum aparelho pareado ainda." : n === 1 ? "1 aparelho pareado." : `${n} aparelhos pareados.`;
}

async function loadPairing({ quiet = false } = {}) {
  try {
    const res = await apiFetch("/api/pairing");
    renderPairing(await res.json());
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      renderPairing({ enabled: false }); // servidor sem o modo celular
      return;
    }
    if (quiet) return;
    els.pairLoading.hidden = false;
    els.pairLoading.textContent = err instanceof ApiError ? err.message : "Não foi possível carregar os dados de pareamento.";
    els.pairEnabled.hidden = true;
    els.pairDisabled.hidden = state.health?.lan !== false;
  }
}

function openPairDialog() {
  els.pairLoading.hidden = false;
  els.pairLoading.textContent = "Carregando…";
  els.pairDisabled.hidden = true;
  els.pairEnabled.hidden = true;
  if (!els.pairDialog.open) {
    if (typeof els.pairDialog.showModal === "function") els.pairDialog.showModal();
    else els.pairDialog.setAttribute("open", "");
  }
  loadPairing();
  clearInterval(pairUi.pollTimer);
  // Atualiza o nº de aparelhos pareados enquanto o diálogo está aberto.
  pairUi.pollTimer = setInterval(() => {
    if (!els.pairDialog.open) {
      clearInterval(pairUi.pollTimer);
      return;
    }
    if (!pairUi.busy && state.pairing?.enabled) loadPairing({ quiet: true });
  }, 5000);
}

function closePairDialog() {
  clearInterval(pairUi.pollTimer);
  if (typeof els.pairDialog.close === "function") els.pairDialog.close();
  else els.pairDialog.removeAttribute("open");
}

async function resetPairing() {
  if (!window.confirm("Gerar novo PIN e QR code? Os aparelhos já pareados serão desconectados.")) return;
  pairUi.busy = true;
  els.pairReset.disabled = true;
  try {
    const res = await apiFetch("/api/pairing/reset", { method: "POST" });
    renderPairing(await res.json());
    toast("Novo PIN e QR code gerados.", "success", 3000);
  } catch (err) {
    showError(err);
  } finally {
    pairUi.busy = false;
    els.pairReset.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Ajustes no celular (painel lateral vira uma tela sobreposta)
// ---------------------------------------------------------------------------

function setSettingsOpen(open) {
  document.body.classList.toggle("settings-open", open);
  els.settingsBtn.setAttribute("aria-expanded", String(open));
  if (open) els.settingsClose.focus();
  else if (document.activeElement && $("sidebar").contains(document.activeElement)) els.settingsBtn.focus();
}

function setSheetExpanded(expanded) {
  els.resultPanel.dataset.expanded = String(expanded);
  els.sheetToggle.setAttribute("aria-expanded", String(expanded));
  els.sheetToggle.setAttribute("aria-label", expanded ? "Recolher o texto lido" : "Expandir o texto lido");
}

// ---------------------------------------------------------------------------
// Formulários para a API
// ---------------------------------------------------------------------------

function appendOptions(fd) {
  const langs = selectedLanguages();
  if (langs.length) fd.append("languages", langs.join(","));
  fd.append("mode", els.mode.value);
  fd.append("alpha", els.alpha.value);
  fd.append("beta", els.beta.value);
  fd.append("binarize", String(els.binarize.checked));
  fd.append("threshold", els.threshold.value.trim());
  fd.append("deskew", String(els.deskew.checked));
  fd.append("min_confidence", els.minConfidence.value);
  return fd;
}

function fileName(blob, fallback) {
  return blob instanceof File && blob.name ? blob.name : fallback;
}

// ---------------------------------------------------------------------------
// Resultado
// ---------------------------------------------------------------------------

function setBusy(busy) {
  els.resultText.setAttribute("aria-busy", String(busy));
}

// ---------------------------------------------------------------------------
// Leitura atual: cada nova leitura (imagem, lote, PDF, câmera) cancela a anterior, e
// só a mais recente pode escrever no resultado, mexer nos indicadores ou falar.
// ---------------------------------------------------------------------------

function beginReading(kind) {
  const prev = state.reading;
  if (prev.abort) {
    prev.abort.abort();
    if (prev.kind === "pdf") els.pdfProgressLabel.textContent = "Leitura cancelada.";
    if (prev.kind === "batch") els.batchSummary.textContent = "Lote cancelado.";
  }
  els.pdfCancel.hidden = true;
  els.batchCancel.hidden = true;
  const ctrl = new AbortController();
  state.reading = { id: prev.id + 1, kind, abort: ctrl };
  return { id: state.reading.id, kind, signal: ctrl.signal };
}

// A leitura ainda é a mais recente (pode ter sido cancelada pelo usuário).
function isLatest(token) {
  return state.reading.id === token.id;
}

// A leitura é a mais recente e não foi cancelada: pode escrever o resultado e falar.
function isCurrent(token) {
  return isLatest(token) && !token.signal.aborted;
}

function endReading(token) {
  if (!isLatest(token)) return false;
  state.reading.abort = null;
  return true;
}

function cancelReading(kind) {
  if (state.reading.kind === kind) state.reading.abort?.abort();
}

function setResultText(text) {
  els.resultText.value = text;
}

function setMeta({ type = "—", time = "—", conf = "—" } = {}) {
  els.resultType.textContent = type;
  els.resultTime.textContent = time;
  els.resultConf.textContent = conf;
}

function averageConfidence(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return null;
  const sum = lines.reduce((acc, l) => acc + (Number(l.confidence) || 0), 0);
  return sum / lines.length;
}

function showOcrResult(result) {
  setResultText(result.text ?? "");
  const conf = averageConfidence(result.lines);
  setMeta({
    type: result.text_type_label ?? "—",
    time: formatMs(result.elapsed_ms),
    conf: conf == null ? "—" : `${Math.round(conf * 100)}%`,
  });
}

async function requestOcr(blob, { preview = false, signal } = {}) {
  const fd = appendOptions(new FormData());
  fd.append("file", blob, fileName(blob, "captura.jpg"));
  fd.append("preview", String(preview));
  const res = await apiFetch("/api/ocr", { method: "POST", body: fd, signal });
  return res.json();
}

// ---------------------------------------------------------------------------
// Fala (TTS) com fila
// ---------------------------------------------------------------------------

function ttsPayload(text) {
  return JSON.stringify({ text, voice: els.voiceSelect.value || undefined, speed: Number(els.speed.value) });
}

function checkTtsLimit(text) {
  const limit = state.config?.limits?.max_tts_chars;
  if (limit && text.length > limit) {
    throw new ApiError(`Texto longo demais para a voz (máximo ${limit} caracteres).`, 400);
  }
}

// "Tocar em": só existe para o celular (cliente remoto) quando o PC sabe tocar áudio.
function hostAudioOffered() {
  const h = state.health;
  return Boolean(h && h.client_is_local === false && h.host_audio);
}

function audioTarget() {
  if (!hostAudioOffered()) return "device";
  const v = els.audioTarget.value;
  return ["device", "host", "both"].includes(v) ? v : "device";
}

function loadAudioTarget() {
  try {
    const v = localStorage.getItem(AUDIO_TARGET_KEY);
    if (["device", "host", "both"].includes(v)) els.audioTarget.value = v;
  } catch {
    // armazenamento indisponível
  }
}

function saveAudioTarget() {
  try {
    localStorage.setItem(AUDIO_TARGET_KEY, els.audioTarget.value);
  } catch {
    // armazenamento indisponível
  }
}

// Sintetiza no servidor e toca nos alto-falantes do PC. Devolve a duração em segundos.
async function hostPlay(text, signal) {
  checkTtsLimit(text);
  state.speech.hostUsed = true;
  const res = await apiFetch("/api/host-audio/play", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: ttsPayload(text),
    signal,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    // sem corpo JSON: estima a duração abaixo
  }
  if (data?.cancelled) return 0; // um "Parar" chegou ao PC antes do fim da síntese
  const d = Number(data?.duration_s);
  if (Number.isFinite(d) && d > 0) return d;
  return (text.length * 0.07) / Math.max(0.5, Number(els.speed.value) || 1);
}

function hostStop() {
  if (!state.speech.hostUsed) return;
  state.speech.hostUsed = false;
  apiFetch("/api/host-audio/stop", { method: "POST" }).catch(() => {});
}

async function fetchTts(text, signal) {
  checkTtsLimit(text);
  const res = await apiFetch("/api/tts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: ttsPayload(text),
    signal,
  });
  return res.blob();
}

function setSpeechState(text) {
  els.speechState.textContent = text;
  updateCameraState();
}

function enqueueSpeech(text) {
  const clean = text.trim();
  if (!clean) return;
  if (!voiceAvailable()) {
    toast("Nenhuma voz disponível para falar o texto.", "warn");
    return;
  }
  state.speech.queue.push(clean);
  if (!state.speech.speaking) playNext();
}

async function playNext() {
  const sp = state.speech;
  clearTimeout(sp.hostTimer);
  sp.hostTimer = 0;
  const text = sp.queue.shift();
  if (text == null) {
    sp.speaking = false;
    setSpeechState("");
    return;
  }
  sp.speaking = true;
  const gen = sp.generation;
  sp.abort = new AbortController();
  const { signal } = sp.abort;
  const target = audioTarget();
  try {
    if (target === "host") {
      setSpeechState("Gerando voz no computador…");
      const seconds = await hostPlay(text, signal);
      if (gen !== sp.generation) return;
      setSpeechState(sp.queue.length ? `Falando no computador… (${sp.queue.length} na fila)` : "Falando no computador…");
      sp.hostTimer = setTimeout(() => {
        if (gen === sp.generation) playNext();
      }, seconds * 1000 + 200);
      return;
    }
    if (target === "both") {
      hostPlay(text, signal).catch((err) => {
        if (gen === sp.generation) showError(err);
      });
    }
    setSpeechState("Gerando voz…");
    const blob = await fetchTts(text, signal);
    if (gen !== sp.generation) return;
    els.player.src = setObjectUrl("audio", blob);
    setSpeechState(sp.queue.length ? `Falando… (${sp.queue.length} na fila)` : "Falando…");
    try {
      await els.player.play();
      if (!state.audioUnlocked) {
        state.audioUnlocked = true; // tocou: o áudio já está liberado
        removeUnlockListeners();
      }
    } catch (err) {
      if (err?.name !== "NotAllowedError" || gen !== sp.generation) throw err;
      // iOS: áudio ainda não liberado. O próximo toque na tela toca esta fala (unlockAudio).
      state.audioUnlocked = false;
      setSpeechState("Toque na tela para liberar o som");
      toast("Toque na tela para liberar o som.", "warn", 4000);
    }
  } catch (err) {
    if (gen !== sp.generation) return;
    showError(err);
    playNext();
  }
}

function onPlayerEnded() {
  if (state.speech.speaking) playNext();
}

function stopSpeech() {
  const sp = state.speech;
  sp.generation += 1;
  sp.queue.length = 0;
  sp.abort?.abort();
  sp.abort = null;
  sp.speaking = false;
  clearTimeout(sp.hostTimer);
  sp.hostTimer = 0;
  hostStop(); // "Parar" também cala o computador
  els.player.pause();
  els.player.removeAttribute("src");
  els.player.load();
  setObjectUrl("audio", null);
  setSpeechState("");
}

function speakCurrent() {
  const text = els.resultText.value.trim();
  if (!text) {
    toast("Não há texto para ouvir.", "warn", 3000);
    return;
  }
  stopSpeech();
  enqueueSpeech(text);
}

async function downloadWav() {
  const text = els.resultText.value.trim();
  if (!text) {
    toast("Não há texto para converter em áudio.", "warn", 3000);
    return;
  }
  els.downloadWav.disabled = true;
  const original = els.downloadWav.textContent;
  els.downloadWav.textContent = "Gerando…";
  try {
    const blob = await fetchTts(text);
    downloadBlob(blob, `ltts-${timestamp()}.wav`);
  } catch (err) {
    showError(err);
  } finally {
    els.downloadWav.disabled = false;
    els.downloadWav.textContent = original;
  }
}

function downloadTxt() {
  const text = els.resultText.value;
  if (!text.trim()) {
    toast("Não há texto para baixar.", "warn", 3000);
    return;
  }
  downloadBlob(new Blob([text], { type: "text/plain;charset=utf-8" }), `ltts-${timestamp()}.txt`);
}

async function copyText() {
  const text = els.resultText.value;
  if (!text) {
    toast("Não há texto para copiar.", "warn", 3000);
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = els.resultText;
    const { selectionStart, selectionEnd } = ta;
    ta.select();
    const ok = document.execCommand?.("copy");
    ta.setSelectionRange(selectionStart, selectionEnd);
    if (!ok) {
      toast("Não foi possível copiar. Selecione o texto e use Ctrl+C.", "error");
      return;
    }
  }
  toast("Texto copiado.", "success", 2500);
}

// ---------------------------------------------------------------------------
// Prévia ao vivo do pré-processamento
// ---------------------------------------------------------------------------

function updateManualFields() {
  const manual = els.mode.value === "manual";
  for (const el of [els.alpha, els.beta, els.binarize, els.threshold]) el.disabled = !manual;
  els.deskew.disabled = els.mode.value === "none";
  els.threshold.disabled = !manual || !els.binarize.checked;
  els.alphaValue.textContent = Number(els.alpha.value).toFixed(1);
  els.betaValue.textContent = els.beta.value;
  els.minConfidenceValue.textContent = Number(els.minConfidence.value).toFixed(2);
}

function setLastImage(blob) {
  state.lastImage = blob;
  schedulePreview();
}

function schedulePreview() {
  clearTimeout(state.previewTimer);
  if (!state.lastImage || !els.advanced.open) return;
  state.previewTimer = setTimeout(refreshPreview, PREVIEW_DEBOUNCE_MS);
}

async function refreshPreview() {
  if (!state.lastImage) return;
  state.previewAbort?.abort();
  const ctrl = new AbortController();
  state.previewAbort = ctrl;
  const fd = appendOptions(new FormData());
  fd.append("file", state.lastImage, fileName(state.lastImage, "imagem.jpg"));
  try {
    const res = await apiFetch("/api/preview", { method: "POST", body: fd, signal: ctrl.signal });
    const blob = await res.blob();
    if (ctrl.signal.aborted) return;
    els.livePreview.src = setObjectUrl("preview", blob);
    els.livePreview.hidden = false;
    els.livePreviewEmpty.hidden = true;
  } catch (err) {
    showError(err);
  }
}

function onAdvancedChange() {
  updateManualFields();
  savePrefs();
  schedulePreview();
}

// ---------------------------------------------------------------------------
// Abas
// ---------------------------------------------------------------------------

const TABS = ["camera", "images", "pdf"];

function selectTab(name, { focus = false } = {}) {
  if (!TABS.includes(name)) name = "camera";
  if (state.tab === "camera" && name !== "camera") stopCamera();
  state.tab = name;
  document.body.dataset.tab = name; // o layout de celular usa a câmera em tela cheia
  for (const t of TABS) {
    const tab = $(`tab-${t}`);
    const active = t === name;
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
    $(`panel-${t}`).hidden = !active;
    if (active && focus) tab.focus();
  }
  savePrefs();
}

function onTabKeydown(ev) {
  const idx = TABS.indexOf(ev.currentTarget.dataset.tab);
  let next = null;
  if (ev.key === "ArrowRight") next = TABS[(idx + 1) % TABS.length];
  else if (ev.key === "ArrowLeft") next = TABS[(idx - 1 + TABS.length) % TABS.length];
  else if (ev.key === "Home") next = TABS[0];
  else if (ev.key === "End") next = TABS[TABS.length - 1];
  if (next) {
    ev.preventDefault();
    state.tabTouched = true;
    selectTab(next, { focus: true });
  }
}

// ---------------------------------------------------------------------------
// Câmera
// ---------------------------------------------------------------------------

function cameraSupported() {
  return Boolean(navigator.mediaDevices?.getUserMedia);
}

function setCameraState(kind, label) {
  els.cameraState.dataset.state = kind;
  els.cameraState.textContent = label;
}

// Botões flutuantes (celular), lanterna e estado da leitura contínua.
function updateCameraControls() {
  const on = Boolean(state.camera.stream);
  els.camFabs.hidden = !on;
  els.cameraOffFab.hidden = !on;
  if (!on) els.torchBtn.hidden = true;
  els.fabContinuous.setAttribute("aria-pressed", String(els.continuous.checked));
}

function setTorchUi(on) {
  state.camera.torchOn = on;
  els.torchBtn.setAttribute("aria-pressed", String(on));
  els.torchBtn.setAttribute("aria-label", on ? "Desligar lanterna" : "Ligar lanterna");
  els.torchBtn.title = on ? "Desligar lanterna" : "Ligar lanterna";
}

function setupTrackExtras(stream) {
  const track = stream.getVideoTracks()[0];
  let caps = {};
  try {
    caps = track?.getCapabilities?.() ?? {};
  } catch {
    caps = {};
  }
  setTorchUi(false);
  els.torchBtn.hidden = !caps.torch; // iOS e a maioria das webcams não têm lanterna
  if (Array.isArray(caps.focusMode) && caps.focusMode.includes("continuous")) {
    track.applyConstraints({ advanced: [{ focusMode: "continuous" }] }).catch(() => {});
  }
}

async function toggleTorch() {
  const track = state.camera.stream?.getVideoTracks()[0];
  if (!track) return;
  const on = !state.camera.torchOn;
  try {
    await track.applyConstraints({ advanced: [{ torch: on }] });
    setTorchUi(on);
  } catch {
    toast("Não foi possível controlar a lanterna desta câmera.", "error");
  }
}

function switchCamera() {
  const opts = [...els.cameraSelect.options];
  if (opts.length < 2) return;
  const i = opts.findIndex((o) => o.value === els.cameraSelect.value);
  els.cameraSelect.value = opts[(i + 1) % opts.length].value;
  startCamera();
}

// Wake Lock: a tela não apaga durante a leitura contínua.
function wakeLockWanted() {
  return Boolean(state.camera.stream && els.continuous.checked && !document.hidden);
}

function releaseWakeLock() {
  const lock = state.camera.wakeLock;
  state.camera.wakeLock = null;
  lock?.release().catch(() => {});
}

async function syncWakeLock() {
  const cam = state.camera;
  if (!wakeLockWanted()) {
    releaseWakeLock();
    return;
  }
  if (cam.wakeLock || cam.wakeLockPending || !navigator.wakeLock?.request) return;
  cam.wakeLockPending = true;
  try {
    const lock = await navigator.wakeLock.request("screen");
    if (!wakeLockWanted()) {
      lock.release().catch(() => {});
      return;
    }
    cam.wakeLock = lock;
    lock.addEventListener("release", () => {
      if (cam.wakeLock === lock) cam.wakeLock = null;
    });
  } catch {
    // sem permissão ou bateria fraca: segue sem manter a tela acesa
  } finally {
    cam.wakeLockPending = false;
  }
}

function updateCameraState() {
  const cam = state.camera;
  if (!cam.stream) return setCameraState("off", "Desligada");
  if (cam.inFlight) return setCameraState("reading", "Lendo…");
  if (state.speech.speaking) return setCameraState("speaking", "Falando…");
  if (!els.continuous.checked) return setCameraState("ready", "Pronta");
  const stable = cam.stableSince && performance.now() - cam.stableSince >= STABLE_MS;
  if (!stable) return setCameraState("waiting", "Aguardando estabilidade…");
  return setCameraState("ready", "Cena lida — mova para outro texto");
}

function videoConstraints() {
  const base = { width: { ideal: 1920 }, height: { ideal: 1080 } };
  const id = els.cameraSelect.value;
  return id ? { ...base, deviceId: { exact: id } } : { ...base, facingMode: { ideal: "environment" } };
}

async function startCamera() {
  if (!cameraSupported()) {
    toast("Este navegador não permite acesso à câmera.", "error");
    return;
  }
  stopCamera();
  const cam = state.camera;
  const startId = ++cam.startId;
  // Abertura ainda válida? (não foi desligada, a aba não mudou, a página está visível)
  const stillWanted = () => startId === cam.startId && state.tab === "camera" && !document.hidden;
  els.cameraToggle.disabled = true; // evita dois getUserMedia em paralelo
  els.cameraStart.disabled = true;
  setCameraState("waiting", "Abrindo câmera…");
  let stream = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: videoConstraints(), audio: false });
    if (!stillWanted()) {
      for (const t of stream.getTracks()) t.stop();
      return;
    }
    cam.stream = stream;
    els.video.srcObject = stream;
    await els.video.play().catch(() => {});
    if (!stillWanted() || cam.stream !== stream) {
      // stopCamera rodou durante o play(): não liga timer nem habilita a captura.
      for (const t of stream.getTracks()) t.stop();
      return;
    }
    els.cameraPlaceholder.hidden = true;
    els.cameraToggle.textContent = "Desligar câmera";
    els.captureBtn.disabled = false;
    setupTrackExtras(stream);
    updateCameraControls();
    resetMotion();
    clearInterval(cam.timer);
    cam.timer = setInterval(cameraTick, CAMERA_TICK_MS);
    updateCameraState();
    syncWakeLock();
    await populateCameras(stream);
  } catch (err) {
    if (stream) for (const t of stream.getTracks()) t.stop();
    if (startId !== cam.startId) return; // abertura cancelada: sem aviso
    if (cam.stream === stream) cam.stream = null;
    updateCameraState();
    const messages = {
      NotAllowedError: "Permissão para usar a câmera foi negada.",
      NotFoundError: "Nenhuma câmera encontrada.",
      NotReadableError: "A câmera está em uso por outro programa.",
      OverconstrainedError: "A câmera selecionada não está disponível.",
    };
    toast(messages[err?.name] ?? `Não foi possível abrir a câmera: ${err?.message ?? err}`, "error");
    if (err?.name === "OverconstrainedError") els.cameraSelect.value = "";
  } finally {
    if (startId === cam.startId) {
      els.cameraToggle.disabled = !cameraSupported();
      els.cameraStart.disabled = !cameraSupported();
    }
    updateCameraState();
  }
}

function stopCamera() {
  const cam = state.camera;
  cam.startId += 1; // cancela uma abertura pendente
  els.cameraToggle.disabled = !cameraSupported();
  els.cameraStart.disabled = !cameraSupported();
  cancelReading("camera"); // captura em andamento não escreve mais no resultado
  clearInterval(cam.timer);
  cam.timer = 0;
  if (cam.stream) for (const t of cam.stream.getTracks()) t.stop();
  cam.stream = null;
  els.video.srcObject = null;
  els.cameraPlaceholder.hidden = false;
  els.cameraToggle.textContent = "Ligar câmera";
  els.captureBtn.disabled = true;
  setTorchUi(false); // a lanterna apaga junto com a trilha
  releaseWakeLock();
  updateCameraControls();
  updateCameraState();
}

async function populateCameras(stream) {
  let devices = [];
  try {
    devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput");
  } catch {
    return;
  }
  const currentId = stream.getVideoTracks()[0]?.getSettings?.().deviceId ?? "";
  els.cameraSelect.replaceChildren();
  devices.forEach((d, i) => {
    const opt = document.createElement("option");
    opt.value = d.deviceId;
    opt.textContent = d.label || `Câmera ${i + 1}`;
    els.cameraSelect.append(opt);
  });
  if (currentId) els.cameraSelect.value = currentId;
  els.cameraSelectWrap.hidden = devices.length <= 1;
  els.switchCamera.hidden = devices.length <= 1;
}

function resetMotion() {
  const cam = state.camera;
  cam.prevFrame = null;
  cam.lastSentFrame = null;
  cam.stableSince = 0;
}

function smallGrayFrame() {
  const v = els.video;
  if (v.readyState < 2 || !v.videoWidth) return null;
  if (!state.camera.small) {
    const c = document.createElement("canvas");
    c.width = SMALL_W;
    c.height = SMALL_H;
    state.camera.small = c.getContext("2d", { willReadFrequently: true });
  }
  const ctx = state.camera.small;
  const r = visibleVideoRect(v);
  ctx.drawImage(v, r.x, r.y, r.w, r.h, 0, 0, SMALL_W, SMALL_H);
  const { data } = ctx.getImageData(0, 0, SMALL_W, SMALL_H);
  const gray = new Uint8Array(SMALL_W * SMALL_H);
  for (let i = 0, j = 0; j < gray.length; i += 4, j++) {
    gray[j] = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
  }
  return gray;
}

function frameDiff(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}

function cameraTick() {
  const cam = state.camera;
  if (!els.continuous.checked) {
    updateCameraState();
    return;
  }
  const frame = smallGrayFrame();
  if (!frame) return;
  const now = performance.now();
  if (cam.prevFrame && frameDiff(frame, cam.prevFrame) < STABLE_DIFF) {
    if (!cam.stableSince) cam.stableSince = now;
  } else {
    cam.stableSince = 0;
  }
  cam.prevFrame = frame;
  const stable = cam.stableSince && now - cam.stableSince >= STABLE_MS;
  const changed = !cam.lastSentFrame || frameDiff(frame, cam.lastSentFrame) > CHANGE_DIFF;
  if (stable && changed && !cam.inFlight) {
    cam.lastSentFrame = frame;
    captureAndRead({ auto: true });
  }
  updateCameraState();
}

// Parte do quadro que aparece na tela. No celular o vídeo usa object-fit: cover, que corta
// as bordas: a captura e a detecção de estabilidade usam só o que o usuário está vendo.
function visibleVideoRect(v) {
  const vw = v.videoWidth;
  const vh = v.videoHeight;
  const full = { x: 0, y: 0, w: vw, h: vh };
  const cw = v.clientWidth;
  const ch = v.clientHeight;
  if (!vw || !vh || !cw || !ch || getComputedStyle(v).objectFit !== "cover") return full;
  const scale = Math.max(cw / vw, ch / vh);
  const w = Math.min(vw, Math.round(cw / scale));
  const h = Math.min(vh, Math.round(ch / scale));
  return { x: Math.floor((vw - w) / 2), y: Math.floor((vh - h) / 2), w, h };
}

function grabFrameBlob() {
  const v = els.video;
  if (!v.videoWidth) return Promise.resolve(null);
  const r = visibleVideoRect(v);
  const [w, h] = fitSize(r.w, r.h);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  canvas.getContext("2d").drawImage(v, r.x, r.y, r.w, r.h, 0, 0, w, h);
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", JPEG_QUALITY));
}

async function captureAndRead({ auto = false } = {}) {
  const cam = state.camera;
  if (!cam.stream || cam.inFlight) return;
  cam.inFlight = true;
  updateCameraState();
  const token = beginReading("camera");
  setBusy(true);
  try {
    const blob = await grabFrameBlob();
    if (!blob) throw new ApiError("A câmera ainda não está pronta.", 0);
    if (!isCurrent(token)) return;
    setLastImage(blob);
    const result = await requestOcr(blob, { signal: token.signal });
    if (!isCurrent(token)) return; // outra leitura começou ou a câmera foi desligada
    handleCameraResult(result, auto);
  } catch (err) {
    if (!isCurrent(token)) return;
    showError(err);
    if (auto && err instanceof ApiError && err.status === 503) {
      els.continuous.checked = false;
      updateCameraControls();
      syncWakeLock();
    }
  } finally {
    cam.inFlight = false;
    if (endReading(token)) setBusy(false);
    updateCameraState();
  }
}

function handleCameraResult(result, auto) {
  const cam = state.camera;
  const text = (result.text ?? "").trim();
  if (auto) {
    if (!text) return;
    if (cam.lastText && similarity(text, cam.lastText) >= SIMILARITY_LIMIT) {
      els.speechState.textContent = "Texto repetido ignorado.";
      return;
    }
  }
  cam.lastText = text;
  showOcrResult(result);
  if (!text) {
    toast("Nenhum texto encontrado na imagem.", "info", 3000);
    return;
  }
  if (els.autoSpeak.checked) enqueueSpeech(text);
}

// ---------------------------------------------------------------------------
// Imagens (uma ou várias)
// ---------------------------------------------------------------------------

function isPdf(file) {
  return file.type === "application/pdf" || /\.pdf$/i.test(file.name);
}

let uploadSeq = 0; // só o envio de arquivos mais recente continua depois da redução

async function handleFiles(fileList) {
  const picked = [...fileList];
  if (picked.length === 0) return;
  const max = state.config?.limits?.max_batch_files;
  if (max && picked.length > max) {
    toast(`Selecione no máximo ${max} arquivos por vez.`, "error");
    return;
  }
  if (picked.length === 1 && isPdf(picked[0])) {
    selectTab("pdf");
    processPdf(picked[0]);
    return;
  }
  const seq = ++uploadSeq;
  const files = await prepareUploads(picked);
  if (seq !== uploadSeq) return;
  if (files.length === 1) processSingleImage(files[0]);
  else processBatch(files);
}

// "Tirar foto" (câmera nativa do celular; funciona mesmo sem getUserMedia/https).
async function processPhoto(file) {
  if (!file) return;
  const seq = ++uploadSeq;
  const prepared = await shrinkImage(file);
  if (seq !== uploadSeq) return;
  processSingleImage(prepared, { compare: false });
}

async function processSingleImage(file, { compare = true } = {}) {
  const maxMb = state.config?.limits?.max_image_mb;
  if (maxMb && file.size > maxMb * 1024 * 1024) {
    toast(`Imagem grande demais (máximo ${maxMb} MB).`, "error");
    return;
  }
  if (compare) {
    els.batch.hidden = true;
    els.compare.hidden = false;
    els.compareOriginal.src = setObjectUrl("original", file);
    els.compareProcessed.removeAttribute("src");
  }
  setLastImage(file);
  const token = beginReading("image");
  setBusy(true);
  setMeta({ type: "Lendo…" });
  try {
    const result = await requestOcr(file, { preview: compare, signal: token.signal });
    if (!isCurrent(token)) return; // uma leitura mais nova já assumiu o resultado
    if (compare && typeof result.preview === "string" && result.preview.startsWith("data:image/")) {
      els.compareProcessed.src = result.preview;
    }
    showOcrResult(result);
    const text = (result.text ?? "").trim();
    if (!text) toast("Nenhum texto encontrado na imagem.", "info", 3000);
    else if (els.autoSpeak.checked) enqueueSpeech(text);
  } catch (err) {
    if (!isCurrent(token)) return;
    setMeta();
    showError(err);
  } finally {
    if (endReading(token)) setBusy(false);
  }
}

function createBatchRow(file) {
  const li = document.createElement("li");
  li.dataset.state = "pending";
  const name = document.createElement("span");
  name.className = "name";
  name.textContent = file.name;
  name.title = file.name;
  const status = document.createElement("span");
  status.className = "status";
  status.textContent = "Na fila";
  li.append(name, status);
  return { li, status, name: file.name, done: false, parts: 0 };
}

function setRow(row, kind, label) {
  row.li.dataset.state = kind;
  row.status.textContent = label;
}

function fileLimitBytes(file) {
  const limits = state.config?.limits ?? {};
  const mb = isPdf(file) ? limits.max_pdf_mb : limits.max_image_mb;
  return mb ? mb * 1024 * 1024 : Infinity;
}

async function processBatch(files) {
  const maxBatchMb = state.config?.limits?.max_batch_mb;
  const okFiles = files.filter((f) => f.size <= fileLimitBytes(f));
  const totalBytes = okFiles.reduce((acc, f) => acc + f.size, 0);
  if (maxBatchMb && totalBytes > maxBatchMb * 1024 * 1024) {
    toast(`Os arquivos somam mais que ${maxBatchMb} MB. Envie o lote em partes menores.`, "error");
    return;
  }
  const token = beginReading("batch");
  els.compare.hidden = true;
  els.batch.hidden = false;
  els.batchCancel.hidden = false;
  const rows = files.map(createBatchRow);
  els.batchList.replaceChildren(...rows.map((r) => r.li));
  els.batchProgress.max = files.length;
  els.batchProgress.value = 0;
  els.batchSummary.textContent = `Enviando ${okFiles.length} arquivos…`;
  setResultText("");
  setMeta({ type: "Lote" });
  setBusy(true);
  const firstImage = okFiles.find((f) => !isPdf(f));
  if (firstImage) setLastImage(firstImage);

  // Arquivos acima do limite viram erro só deles, sem serem enviados.
  files.forEach((f, i) => {
    if (f.size <= fileLimitBytes(f)) return;
    const mb = Math.round(fileLimitBytes(f) / (1024 * 1024));
    const row = rows[i];
    setRow(row, "error", "Grande demais");
    row.status.title = `Arquivo grande demais (limite de ${mb} MB).`;
    row.done = true;
    toast(`${f.name}: arquivo grande demais (limite de ${mb} MB).`, "error");
  });

  const fd = appendOptions(new FormData());
  for (const f of okFiles) fd.append("files", f, f.name);
  const started = performance.now();
  const texts = [];
  let current = null;
  const finish = (row) => {
    if (row && !row.done) {
      row.done = true;
      if (row.li.dataset.state !== "error") setRow(row, "done", row.parts ? "Concluído" : "Sem texto");
    }
  };
  const progress = () => {
    const done = rows.filter((r) => r.done).length;
    els.batchProgress.value = done;
    els.batchSummary.textContent = `${done} de ${files.length} arquivos processados`;
  };
  const rowFor = (name) => rows.find((r) => !r.done && r.name === name) ?? rows.find((r) => r.name === name);

  try {
    if (okFiles.length === 0) {
      progress();
      setMeta({ type: `Lote (${files.length} arquivos)` });
      return;
    }
    const res = await apiFetch("/api/batch", { method: "POST", body: fd, signal: token.signal });
    for await (const ev of readNdjson(res)) {
      if (!isCurrent(token)) break; // cancelado ou substituído por outra leitura
      if (ev.type === "item" || ev.type === "error") {
        const row = rowFor(ev.file);
        if (current && current !== row) finish(current);
        current = row ?? null;
        if (!row) continue;
        if (ev.type === "error") {
          setRow(row, "error", "Erro");
          row.status.title = ev.message ?? "";
          toast(`${ev.file}: ${ev.message ?? "erro ao ler"}`, "error");
          finish(row);
        } else {
          const t = (ev.text ?? "").trim();
          if (t) {
            row.parts += 1;
            texts.push(t);
            setResultText(texts.join("\n\n"));
          }
          setRow(row, "working", ev.page != null ? `Página ${ev.page}…` : "Lido");
          if (ev.page == null) finish(row);
        }
        progress();
      } else if (ev.type === "done") {
        rows.forEach(finish);
        progress();
      }
    }
    if (!isCurrent(token)) {
      const abortErr = new Error("cancelado");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    rows.forEach(finish);
    progress();
    const combined = texts.join("\n\n");
    setMeta({ type: `Lote (${files.length} arquivos)`, time: formatMs(performance.now() - started) });
    if (!combined) toast("Nenhum texto encontrado nos arquivos.", "info", 3000);
    else if (els.autoSpeak.checked) enqueueSpeech(combined);
  } catch (err) {
    if (!isLatest(token)) return; // outra leitura assumiu: não mexe na tela dela
    const cancelled = isAbort(err);
    for (const r of rows) if (!r.done) setRow(r, "error", cancelled ? "Cancelado" : "Não processado");
    els.batchSummary.textContent = cancelled ? "Lote cancelado." : "O lote foi interrompido.";
    setMeta(cancelled ? { type: "Lote (cancelado)", time: formatMs(performance.now() - started) } : {});
    showError(err);
  } finally {
    if (endReading(token)) {
      els.batchCancel.hidden = true;
      setBusy(false);
    }
  }
}

function onDragOver(ev) {
  ev.preventDefault();
  els.dropzone.classList.add("dragover");
}

function onDragLeave(ev) {
  if (!els.dropzone.contains(ev.relatedTarget)) els.dropzone.classList.remove("dragover");
}

function onDrop(ev) {
  ev.preventDefault();
  els.dropzone.classList.remove("dragover");
  if (ev.dataTransfer?.files?.length) handleFiles(ev.dataTransfer.files).catch(showError);
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

function setPdfProgress(done, total) {
  els.pdfProgress.max = Math.max(total, 1);
  els.pdfProgress.value = done;
  els.pdfProgressLabel.textContent = total ? `Página ${done} de ${total}` : "Abrindo PDF…";
}

async function processPdf(file) {
  const maxMb = state.config?.limits?.max_pdf_mb;
  if (maxMb && file.size > maxMb * 1024 * 1024) {
    toast(`PDF grande demais (máximo ${maxMb} MB).`, "error");
    return;
  }
  // Cancela a leitura anterior (outro PDF, lote, imagem); as rejeições atrasadas dela
  // não mexem mais no rótulo, no Cancelar nem no estado ocupado deste PDF.
  const token = beginReading("pdf");
  const fd = appendOptions(new FormData());
  fd.append("file", file, file.name);
  fd.append("force_ocr", String(els.pdfForceOcr.checked));
  els.pdfStatus.hidden = false;
  els.pdfCancel.hidden = false;
  setPdfProgress(0, 0);
  setResultText("");
  setMeta({ type: "PDF" });
  setBusy(true);
  const started = performance.now();
  let total = 0;
  let pages = 0;
  const texts = [];
  let finalText = null;
  try {
    const res = await apiFetch("/api/pdf", { method: "POST", body: fd, signal: token.signal });
    for await (const ev of readNdjson(res)) {
      if (!isCurrent(token)) break;
      if (ev.type === "meta") {
        total = Number(ev.pages) || 0;
        setPdfProgress(0, total);
      } else if (ev.type === "page") {
        pages += 1;
        const t = (ev.text ?? "").trim();
        if (t) texts.push(t);
        setResultText(texts.join("\n\n"));
        setPdfProgress(ev.number ?? pages, total);
      } else if (ev.type === "done") {
        finalText = typeof ev.text === "string" ? ev.text : texts.join("\n\n");
      } else if (ev.type === "error") {
        throw new ApiError(ev.message ?? "Erro ao ler o PDF.", 500);
      }
    }
    if (!isCurrent(token)) {
      const abortErr = new Error("cancelado");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    const text = finalText ?? texts.join("\n\n");
    setResultText(text);
    els.pdfProgressLabel.textContent = `Concluído: ${pages} de ${total || pages} páginas`;
    setMeta({ type: `PDF (${pages} páginas)`, time: formatMs(performance.now() - started) });
    if (!text.trim()) toast("Nenhum texto encontrado no PDF.", "info", 3000);
    else if (els.autoSpeak.checked) enqueueSpeech(text);
  } catch (err) {
    if (!isLatest(token)) return; // substituído por outra leitura: não mexe na tela dela
    els.pdfProgressLabel.textContent = isAbort(err) ? "Leitura cancelada." : "Erro na leitura do PDF.";
    setMeta({ type: "PDF (incompleto)", time: formatMs(performance.now() - started) });
    showError(err);
  } finally {
    if (endReading(token)) {
      els.pdfCancel.hidden = true;
      setBusy(false);
    }
  }
}

// ---------------------------------------------------------------------------
// Atalhos de teclado
// ---------------------------------------------------------------------------

function onKeydown(ev) {
  if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
    ev.preventDefault();
    speakCurrent();
    return;
  }
  if (ev.key === "Escape") {
    if (document.body.classList.contains("settings-open")) {
      ev.preventDefault();
      setSettingsOpen(false);
      return;
    }
    if (els.pairDialog.open) return; // o próprio <dialog> fecha com Esc
    if (state.speech.speaking) {
      ev.preventDefault();
      stopSpeech();
    }
    return;
  }
  if ((ev.key === " " || ev.code === "Space") && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
    const el = document.activeElement;
    if (state.tab !== "camera" || isTextField(el) || spaceHasOwnMeaning(el)) return;
    if (els.pairDialog.open || document.body.classList.contains("settings-open")) return;
    if (!state.camera.stream) return;
    ev.preventDefault();
    captureAndRead();
  }
}

// ---------------------------------------------------------------------------
// Inicialização
// ---------------------------------------------------------------------------

function bindEvents() {
  for (const t of TABS) {
    const tab = $(`tab-${t}`);
    tab.addEventListener("click", () => {
      state.tabTouched = true;
      selectTab(t);
    });
    tab.addEventListener("keydown", onTabKeydown);
  }

  els.voiceSelect.addEventListener("change", savePrefs);
  els.speed.addEventListener("input", () => {
    els.speedValue.textContent = `${Number(els.speed.value).toFixed(1)}×`;
  });
  els.speed.addEventListener("change", savePrefs);
  els.autoSpeak.addEventListener("change", savePrefs);

  for (const el of [els.mode, els.alpha, els.beta, els.binarize, els.threshold, els.deskew, els.minConfidence]) {
    el.addEventListener("input", onAdvancedChange);
    el.addEventListener("change", onAdvancedChange);
  }
  els.advanced.addEventListener("toggle", () => {
    savePrefs();
    schedulePreview();
  });

  els.cameraToggle.addEventListener("click", () => (state.camera.stream ? stopCamera() : startCamera()));
  els.captureBtn.addEventListener("click", () => captureAndRead());
  els.continuous.addEventListener("change", () => {
    resetMotion();
    state.camera.lastText = "";
    updateCameraControls();
    syncWakeLock();
    updateCameraState();
  });
  els.cameraSelect.addEventListener("change", () => {
    if (state.camera.stream) startCamera();
  });

  // Controles da câmera no celular
  els.cameraStart.addEventListener("click", () => startCamera());
  els.cameraOffFab.addEventListener("click", () => stopCamera());
  els.fabCapture.addEventListener("click", () => captureAndRead());
  els.fabContinuous.addEventListener("click", () => {
    els.continuous.checked = !els.continuous.checked;
    els.continuous.dispatchEvent(new Event("change"));
  });
  els.torchBtn.addEventListener("click", toggleTorch);
  els.switchCamera.addEventListener("click", switchCamera);
  els.photoInput.addEventListener("change", () => {
    const file = els.photoInput.files?.[0];
    els.photoInput.value = "";
    if (file) processPhoto(file).catch(showError);
  });
  els.sheetToggle.addEventListener("click", () => {
    setSheetExpanded(els.resultPanel.dataset.expanded !== "true");
  });
  els.settingsBtn.addEventListener("click", () => {
    setSettingsOpen(!document.body.classList.contains("settings-open"));
  });
  els.settingsClose.addEventListener("click", () => setSettingsOpen(false));
  els.audioTarget.addEventListener("change", saveAudioTarget);

  // Conectar celular
  els.pairBtn.addEventListener("click", openPairDialog);
  els.pairClose.addEventListener("click", closePairDialog);
  els.pairDialog.addEventListener("close", () => clearInterval(pairUi.pollTimer));
  els.pairIp.addEventListener("change", () => {
    pairUi.ipIndex = Number(els.pairIp.value) || 0;
    showPairQr();
  });
  els.pairReset.addEventListener("click", resetPairing);

  // iOS só deixa tocar áudio sem toque depois de um primeiro play() num gesto do usuário.
  // Sem `once`: os ouvintes só saem depois que o destravamento der certo.
  for (const type of UNLOCK_EVENTS) document.addEventListener(type, unlockAudio, { capture: true });

  els.fileInput.addEventListener("change", () => {
    handleFiles(els.fileInput.files).catch(showError);
    els.fileInput.value = "";
  });
  els.dropzone.addEventListener("dragenter", onDragOver);
  els.dropzone.addEventListener("dragover", onDragOver);
  els.dropzone.addEventListener("dragleave", onDragLeave);
  els.dropzone.addEventListener("drop", onDrop);
  // Evita que soltar um arquivo fora da área abra o arquivo no navegador.
  window.addEventListener("dragover", (ev) => ev.preventDefault());
  window.addEventListener("drop", (ev) => ev.preventDefault());

  els.pdfInput.addEventListener("change", () => {
    const file = els.pdfInput.files?.[0];
    els.pdfInput.value = "";
    if (file) processPdf(file);
  });
  els.pdfCancel.addEventListener("click", () => cancelReading("pdf"));
  els.batchCancel.addEventListener("click", () => cancelReading("batch"));

  els.speakBtn.addEventListener("click", speakCurrent);
  els.stopBtn.addEventListener("click", stopSpeech);
  els.copyBtn.addEventListener("click", copyText);
  els.downloadTxt.addEventListener("click", downloadTxt);
  els.downloadWav.addEventListener("click", downloadWav);
  els.player.addEventListener("ended", onPlayerEnded);
  els.player.addEventListener("error", () => {
    if (state.speech.speaking && els.player.getAttribute("src")) {
      toast("Não foi possível reproduzir o áudio.", "error");
      playNext();
    }
  });

  document.addEventListener("keydown", onKeydown);
  document.addEventListener("visibilitychange", () => {
    // Também cancela uma abertura pendente (getUserMedia): a câmera não liga escondida.
    // (Sem getUserMedia o botão fica desativado para sempre: isso não é abertura pendente.)
    if (document.hidden && (state.camera.stream || (cameraSupported() && els.cameraToggle.disabled))) {
      // No celular, religa a câmera ao voltar para o app (trocar de app é comum).
      state.camera.resumeOnVisible = isMobileUi() || isRemoteClient();
      stopCamera();
    } else if (!document.hidden) {
      const resume = state.camera.resumeOnVisible;
      state.camera.resumeOnVisible = false;
      if (resume && cameraSupported() && state.tab === "camera" && !state.camera.stream) startCamera();
      else syncWakeLock(); // o navegador solta o Wake Lock quando a página some
    }
  });
  window.addEventListener("pagehide", () => stopCamera());
}

async function init() {
  const prefs = loadPrefs();
  applyAdvancedPrefs(prefs.advanced);
  if (Number.isFinite(prefs.speed)) els.speed.value = String(Math.min(2, Math.max(0.5, prefs.speed)));
  els.speedValue.textContent = `${Number(els.speed.value).toFixed(1)}×`;
  if (typeof prefs.autoSpeak === "boolean") els.autoSpeak.checked = prefs.autoSpeak;
  updateManualFields();
  loadAudioTarget();
  bindEvents();
  // Celular (tela estreita + toque) abre direto na câmera; o PC lembra a última aba.
  selectTab(isMobileUi() ? "camera" : TABS.includes(prefs.tab) ? prefs.tab : "camera");
  updateCameraControls();
  if (!cameraSupported()) {
    els.cameraToggle.disabled = true;
    els.cameraStart.disabled = true;
    els.cameraStart.hidden = true;
    if (!window.isSecureContext) {
      // Câmera ao vivo exige https (ou 127.0.0.1); "Tirar foto" funciona mesmo assim.
      els.cameraPlaceholderText.textContent = "Câmera ao vivo indisponível sem https";
      els.secureWarning.hidden = false;
    } else {
      els.cameraPlaceholderText.textContent = "Câmera indisponível neste navegador";
    }
  }
  await loadConfigAndHealth(prefs);
  savePrefs();
}

init().catch(showError);
