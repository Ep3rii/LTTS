// Aba Câmera: captura, leitura contínua com detecção de estabilidade, lanterna, Wake Lock,
// trocar câmera, recorte do que está visível (object-fit: cover) e "Tirar foto" como fallback.
import { similarity } from "../core/text.js";
import { readImage } from "../ocr/pipeline.js";
import { $, isAbort, isMobileUi } from "./dom.js";
import { beginReading, cancelReading, endReading, isCurrent } from "./reading.js";
import * as result from "./result.js";
import { enqueueSpeech, isSpeakingNow, onSpeechChange } from "./speech.js";
import { getPrefs } from "./store.js";
import { showError, toast } from "./toast.js";

const TICK_MS = 200;
const STABLE_DIFF = 6; // diferença média (0–255) abaixo da qual o quadro é "parado"
const CHANGE_DIFF = 16; // diferença mínima vs. último quadro lido para nova leitura
const STABLE_MS = 800;
const SIMILARITY_LIMIT = 0.85;
const SMALL_W = 64;
const SMALL_H = 36;
const MAX_SIDE = 2560;

const els = {};
const cam = {
  stream: null,
  timer: 0,
  small: null,
  prevFrame: null,
  lastSentFrame: null,
  stableSince: 0,
  inFlight: false,
  lastText: "",
  startId: 0,
  torchOn: false,
  continuous: false,
  wakeLock: null,
  wakeLockPending: false,
  resumeOnVisible: false,
  devices: [],
  deviceId: "",
};
let isActiveTab = () => true;
let onPhoto = null;

export function cameraSupported() {
  return Boolean(navigator.mediaDevices?.getUserMedia);
}

export function cameraOn() {
  return Boolean(cam.stream);
}

/**
 * opts.isActive(): a aba Câmera está visível; opts.onPhoto(file): processa a foto tirada.
 */
export function initCamera({ isActive, onPhotoFile }) {
  isActiveTab = isActive;
  onPhoto = onPhotoFile;
  Object.assign(els, {
    video: $("video"),
    placeholder: $("camera-placeholder"),
    placeholderText: $("camera-placeholder-text"),
    start: $("camera-start"),
    state: $("camera-state"),
    torch: $("torch-btn"),
    off: $("camera-off"),
    fabs: $("cam-fabs"),
    capture: $("capture-btn"),
    continuous: $("continuous-btn"),
    switchCam: $("switch-camera"),
    photoInput: $("photo-input"),
    hint: $("camera-hint"),
  });

  els.start.addEventListener("click", () => startCamera());
  els.off.addEventListener("click", () => stopCamera());
  els.capture.addEventListener("click", () => captureAndRead());
  els.continuous.addEventListener("click", () => setContinuous(!cam.continuous));
  els.torch.addEventListener("click", toggleTorch);
  els.switchCam.addEventListener("click", switchCamera);
  for (const b of [$("photo-btn"), $("photo-fab")]) b.addEventListener("click", () => els.photoInput.click());
  els.photoInput.addEventListener("change", () => {
    const file = els.photoInput.files?.[0];
    els.photoInput.value = "";
    if (file) onPhoto?.(file);
  });
  onSpeechChange(() => updateState());

  document.addEventListener("visibilitychange", () => {
    if (document.hidden && cam.stream) {
      // No celular, religa ao voltar (trocar de app é comum).
      cam.resumeOnVisible = true;
      stopCamera({ keepContinuous: true });
    } else if (!document.hidden) {
      const resume = cam.resumeOnVisible;
      cam.resumeOnVisible = false;
      if (resume && isActiveTab() && !cam.stream) startCamera();
      else syncWakeLock(); // o navegador solta o Wake Lock quando a página some
    }
  });
  window.addEventListener("pagehide", () => stopCamera());

  if (!cameraSupported()) {
    els.start.disabled = true;
    els.start.hidden = true;
    els.placeholderText.textContent = window.isSecureContext
      ? "Câmera ao vivo indisponível neste navegador. Use “Tirar foto”."
      : "A câmera ao vivo exige https. Use “Tirar foto”.";
  }
  updateControls();
  updateState();
}

/** Liga a câmera automaticamente se a permissão já foi concedida antes. */
export async function maybeAutoStart() {
  if (!cameraSupported() || cam.stream) return;
  try {
    const st = await navigator.permissions?.query({ name: "camera" });
    if (st?.state === "granted" && isActiveTab() && !document.hidden) startCamera({ auto: true });
  } catch {
    // navegador sem Permissions API para câmera (Firefox/Safari antigos)
  }
}

function setStateLabel(kind, label) {
  els.state.dataset.state = kind;
  els.state.textContent = label;
}

function updateState() {
  if (!cam.stream) return setStateLabel("off", "Câmera desligada");
  if (cam.inFlight) return setStateLabel("reading", "Lendo…");
  if (isSpeakingNow() && cam.continuous) return setStateLabel("speaking", "Falando…");
  if (!cam.continuous) return setStateLabel("ready", "Pronta");
  const stable = cam.stableSince && performance.now() - cam.stableSince >= STABLE_MS;
  if (!stable) return setStateLabel("waiting", "Segure parado…");
  return setStateLabel("ready", "Lido — aponte para outro texto");
}

function updateControls() {
  const on = Boolean(cam.stream);
  els.placeholder.hidden = on;
  els.fabs.hidden = !on;
  els.off.hidden = !on;
  els.capture.disabled = !on;
  els.continuous.disabled = !on;
  if (!on) els.torch.hidden = true;
  els.switchCam.hidden = !on || cam.devices.length < 2;
  els.continuous.setAttribute("aria-pressed", String(cam.continuous));
  els.continuous.querySelector(".fab-label").textContent = cam.continuous ? "Contínua: ligada" : "Contínua";
  els.hint.hidden = !on;
}

export function setContinuous(on) {
  cam.continuous = Boolean(on) && Boolean(cam.stream);
  resetMotion();
  cam.lastText = "";
  updateControls();
  syncWakeLock();
  updateState();
  if (cam.continuous) {
    result.setStatus("Leitura contínua ligada: segure o aparelho parado sobre o texto.");
  }
}

function setTorchUi(on) {
  cam.torchOn = on;
  els.torch.setAttribute("aria-pressed", String(on));
  els.torch.setAttribute("aria-label", on ? "Desligar lanterna" : "Ligar lanterna");
  els.torch.title = on ? "Desligar lanterna" : "Ligar lanterna";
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
  els.torch.hidden = !caps.torch; // iOS e a maioria das webcams não têm lanterna
  if (Array.isArray(caps.focusMode) && caps.focusMode.includes("continuous")) {
    track.applyConstraints({ advanced: [{ focusMode: "continuous" }] }).catch(() => {});
  }
}

async function toggleTorch() {
  const track = cam.stream?.getVideoTracks()[0];
  if (!track) return;
  const on = !cam.torchOn;
  try {
    await track.applyConstraints({ advanced: [{ torch: on }] });
    setTorchUi(on);
  } catch {
    toast("Não foi possível controlar a lanterna desta câmera.", { kind: "error" });
  }
}

function switchCamera() {
  if (cam.devices.length < 2) return;
  const i = cam.devices.findIndex((d) => d.deviceId === cam.deviceId);
  cam.deviceId = cam.devices[(i + 1) % cam.devices.length].deviceId;
  startCamera();
}

// Wake Lock: a tela não apaga durante a leitura contínua.
function wakeLockWanted() {
  return Boolean(cam.stream && cam.continuous && !document.hidden);
}

function releaseWakeLock() {
  const lock = cam.wakeLock;
  cam.wakeLock = null;
  lock?.release().catch(() => {});
}

async function syncWakeLock() {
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

function videoConstraints() {
  const base = { width: { ideal: 1920 }, height: { ideal: 1080 } };
  return cam.deviceId ? { ...base, deviceId: { exact: cam.deviceId } } : { ...base, facingMode: { ideal: "environment" } };
}

export async function startCamera({ auto = false } = {}) {
  if (!cameraSupported()) {
    toast("Este navegador não permite acesso à câmera ao vivo. Use “Tirar foto”.", { kind: "error" });
    return;
  }
  const keepContinuous = cam.continuous;
  stopCamera({ keepContinuous: true });
  const startId = ++cam.startId;
  const stillWanted = () => startId === cam.startId && isActiveTab() && !document.hidden;
  els.start.disabled = true;
  setStateLabel("waiting", "Abrindo câmera…");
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
      for (const t of stream.getTracks()) t.stop();
      return;
    }
    setupTrackExtras(stream);
    await populateCameras(stream);
    cam.continuous = keepContinuous;
    resetMotion();
    clearInterval(cam.timer);
    cam.timer = setInterval(tick, TICK_MS);
    updateControls();
    syncWakeLock();
  } catch (err) {
    if (stream) for (const t of stream.getTracks()) t.stop();
    if (startId !== cam.startId) return; // abertura cancelada: sem aviso
    if (cam.stream === stream) cam.stream = null;
    const messages = {
      NotAllowedError: "Permissão para usar a câmera foi negada. Libere nas configurações do navegador ou use “Tirar foto”.",
      NotFoundError: "Nenhuma câmera encontrada. Use “Tirar foto” ou a aba Imagens.",
      NotReadableError: "A câmera está em uso por outro aplicativo.",
      OverconstrainedError: "A câmera selecionada não está disponível.",
    };
    const msg = messages[err?.name] ?? `Não foi possível abrir a câmera: ${err?.message ?? err}`;
    // Abertura automática (permissão já concedida) falhou: avisa sem alarde no próprio quadro.
    if (auto) els.placeholderText.textContent = msg;
    else toast(msg, { kind: "error" });
    if (err?.name === "OverconstrainedError") cam.deviceId = "";
  } finally {
    if (startId === cam.startId) els.start.disabled = !cameraSupported();
    updateControls();
    updateState();
  }
}

export function stopCamera({ keepContinuous = false } = {}) {
  cam.startId += 1; // cancela uma abertura pendente
  els.start.disabled = !cameraSupported();
  cancelReading("camera");
  clearInterval(cam.timer);
  cam.timer = 0;
  if (cam.stream) for (const t of cam.stream.getTracks()) t.stop();
  cam.stream = null;
  els.video.srcObject = null;
  if (!keepContinuous) cam.continuous = false;
  setTorchUi(false);
  releaseWakeLock();
  updateControls();
  updateState();
}

async function populateCameras(stream) {
  try {
    cam.devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput");
  } catch {
    cam.devices = [];
  }
  cam.deviceId = stream.getVideoTracks()[0]?.getSettings?.().deviceId ?? cam.deviceId;
}

function resetMotion() {
  cam.prevFrame = null;
  cam.lastSentFrame = null;
  cam.stableSince = 0;
}

// Parte do quadro que aparece na tela. Com object-fit: cover as bordas são cortadas: a
// captura e a detecção de estabilidade usam só o que o usuário está vendo.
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

function smallGrayFrame() {
  const v = els.video;
  if (v.readyState < 2 || !v.videoWidth) return null;
  if (!cam.small) {
    const c = document.createElement("canvas");
    c.width = SMALL_W;
    c.height = SMALL_H;
    cam.small = c.getContext("2d", { willReadFrequently: true });
  }
  const ctx = cam.small;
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

function tick() {
  if (!cam.continuous) {
    updateState();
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
  updateState();
}

/** Quadro visível em um canvas (≤ MAX_SIDE). */
function grabFrame() {
  const v = els.video;
  if (!v.videoWidth) return null;
  const r = visibleVideoRect(v);
  const scale = Math.min(1, MAX_SIDE / Math.max(r.w, r.h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(r.w * scale));
  canvas.height = Math.max(1, Math.round(r.h * scale));
  canvas.getContext("2d").drawImage(v, r.x, r.y, r.w, r.h, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function canvasToBlob(canvas) {
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
}

export async function captureAndRead({ auto = false } = {}) {
  if (!cam.stream || cam.inFlight) return;
  const frame = grabFrame();
  if (!frame) {
    if (!auto) toast("A câmera ainda não está pronta.", { kind: "warn", timeout: 3000 });
    return;
  }
  cam.inFlight = true;
  updateState();
  const token = beginReading("camera");
  result.setBusy(true, auto ? "Lendo o que a câmera vê…" : "Lendo a foto…");
  try {
    const original = auto ? null : await canvasToBlob(frame);
    const res = await readImage(frame, {
      prefs: getPrefs(),
      signal: token.signal,
      fastPath: auto,
      onProgress: (p) => {
        if (isCurrent(token) && !auto) result.setStatus(result.describeProgress(p));
      },
    });
    if (!isCurrent(token)) return;
    handleResult(res, { auto, original, frame });
  } catch (err) {
    if (!isCurrent(token) || isAbort(err)) return;
    showError(err, "Não foi possível ler a imagem.");
    if (auto) setContinuous(false);
  } finally {
    cam.inFlight = false;
    if (endReading(token)) result.setBusy(false);
    updateState();
  }
}

function handleResult(res, { auto, original, frame }) {
  const text = String(res.text ?? "").trim();
  if (auto) {
    if (!text) {
      result.setStatus("Nenhum texto nesta cena.");
      return;
    }
    if (cam.lastText && similarity(text, cam.lastText) >= SIMILARITY_LIMIT) {
      result.setStatus("Texto repetido ignorado.");
      return;
    }
  }
  if (!text) {
    // Captura sem texto: mantém o texto anterior no painel (não apaga o que o usuário tinha).
    result.setStatus("Nenhum texto encontrado nesta captura.");
    toast("Nenhum texto encontrado. Aproxime e segure firme, com boa luz.", { kind: "info", timeout: 4000 });
    return;
  }
  cam.lastText = text;
  result.showResult(res, { original, source: "camera", title: "Câmera", thumbSource: frame });
  // Na leitura contínua a fala é o objetivo; na captura, só com "falar automaticamente".
  if (auto || getPrefs().autoSpeak) enqueueSpeech(text);
}

export function onTabHidden() {
  stopCamera();
}

export function onTabShown() {
  if (isMobileUi()) result.setSheetExpanded(false);
  maybeAutoStart();
}
