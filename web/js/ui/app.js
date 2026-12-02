// Inicialização da interface: abas, atalhos, colar, arquivos compartilhados e primeiro uso.
import * as offline from "../io/offline.js";
import * as share from "../io/share.js";
import * as camera from "./camera.js";
import { $, anyDialogOpen, formatBytes, isTextField, progressFraction, spaceHasOwnMeaning } from "./dom.js";
import * as historyTab from "./history-tab.js";
import * as images from "./images.js";
import * as pdfTab from "./pdf-tab.js";
import * as result from "./result.js";
import * as settings from "./settings.js";
import { installAudioUnlock, isSpeakingNow, stopSpeech } from "./speech.js";
import { getPrefs, getUi, setUi } from "./store.js";
import { showError, toast } from "./toast.js";

const TABS = ["camera", "images", "pdf", "history"];
let currentTab = null;

function selectTab(name, { focus = false, remember = true } = {}) {
  if (!TABS.includes(name)) name = "camera";
  if (name === currentTab) return;
  const prev = currentTab;
  currentTab = name;
  document.body.dataset.tab = name;
  for (const t of TABS) {
    const tab = $(`tab-${t}`);
    const active = t === name;
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
    $(`panel-${t}`).hidden = !active;
    if (active && focus) tab.focus();
  }
  if (prev && window.scrollY > 0) window.scrollTo(0, 0);
  if (prev === "camera") camera.onTabHidden();
  if (name === "camera") camera.onTabShown();
  if (name === "history") historyTab.onTabShown();
  if (remember) setUi("tab", name);
}

function onTabKeydown(ev) {
  const idx = TABS.indexOf(ev.currentTarget.dataset.tab);
  let next = null;
  if (ev.key === "ArrowRight" || ev.key === "ArrowDown") next = TABS[(idx + 1) % TABS.length];
  else if (ev.key === "ArrowLeft" || ev.key === "ArrowUp") next = TABS[(idx - 1 + TABS.length) % TABS.length];
  else if (ev.key === "Home") next = TABS[0];
  else if (ev.key === "End") next = TABS[TABS.length - 1];
  if (next) {
    ev.preventDefault();
    selectTab(next, { focus: true });
  }
}

function onKeydown(ev) {
  if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
    ev.preventDefault();
    result.speakCurrent();
    return;
  }
  if (ev.key === "Escape") {
    if (anyDialogOpen()) return; // o próprio <dialog> fecha com Esc
    if (isSpeakingNow()) {
      ev.preventDefault();
      stopSpeech();
      return;
    }
    if ($("result-panel").dataset.expanded === "true") {
      ev.preventDefault();
      result.setSheetExpanded(false);
    }
    return;
  }
  if ((ev.key === " " || ev.code === "Space") && !ev.ctrlKey && !ev.altKey && !ev.metaKey && !ev.repeat) {
    const el = document.activeElement;
    if (currentTab !== "camera" || isTextField(el) || spaceHasOwnMeaning(el) || anyDialogOpen()) return;
    if (!camera.cameraOn()) return;
    ev.preventDefault();
    camera.captureAndRead();
  }
}

function onPaste(ev) {
  if (isTextField(document.activeElement) || anyDialogOpen()) return;
  const files = images.filesFromPaste(ev);
  if (!files.length) return;
  ev.preventDefault();
  selectTab("images");
  images.handleFiles(files, "image").catch(showError);
}

async function handleShared() {
  let files = [];
  try {
    files = await share.takeSharedFiles();
  } catch (err) {
    showError(err, "Não foi possível abrir os arquivos compartilhados.");
  }
  if (!files?.length) {
    toast("Nenhum arquivo recebido. Compartilhe uma imagem ou PDF com o LTTS.", { kind: "info" });
    selectTab("images", { remember: false });
    return;
  }
  const pdf = files.find((f) => f.type === "application/pdf" || /\.pdf$/i.test(f.name ?? ""));
  const imgs = files.filter((f) => f !== pdf && f.type?.startsWith?.("image/"));
  if (imgs.length) {
    selectTab("images", { remember: false });
    await images.handleFiles(imgs, "share");
  } else if (pdf) {
    selectTab("pdf", { remember: false });
    await pdfTab.processPdf(pdf, "share");
  }
}

// ---------------------------------------------------------------------------
// Primeiro uso: baixa os dados do OCR (~20 MB) para funcionar offline.
// ---------------------------------------------------------------------------

async function firstRunDownload() {
  const banner = $("setup-banner");
  const text = $("setup-text");
  const bar = $("setup-progress");
  const retry = $("setup-retry");
  const dismiss = $("setup-dismiss");
  let st;
  try {
    st = await offline.status();
  } catch (err) {
    console.warn("offline.status:", err);
    return;
  }
  if (st?.ocr?.cached) return;
  if (!navigator.onLine) {
    banner.hidden = false;
    banner.dataset.kind = "warn";
    text.textContent = "Sem internet. Conecte-se uma vez para baixar os dados de leitura (~40 MB) e usar offline.";
    bar.hidden = true;
    retry.hidden = false;
    dismiss.hidden = false;
    return;
  }
  banner.hidden = false;
  banner.dataset.kind = "info";
  retry.hidden = true;
  dismiss.hidden = true;
  bar.hidden = false;
  bar.removeAttribute("value");
  text.textContent = "Preparando para uso offline… (dados de leitura ~40 MB, só desta vez)";
  const ok = await settings.downloadGroup("ocr", {
    onProgress: (p) => {
      const f = progressFraction(p);
      if (f != null) {
        bar.value = f;
        const size = Number.isFinite(p?.total) && p.total > 0 ? formatBytes(p.total) : "~40 MB";
        text.textContent = `Preparando para uso offline… ${Math.round(f * 100)}% de ${size} (só desta vez)`;
      }
    },
  });
  bar.hidden = true;
  if (ok) {
    banner.dataset.kind = "ok";
    text.textContent = "Pronto! O LTTS agora funciona mesmo sem internet.";
    dismiss.hidden = false;
    setTimeout(() => {
      banner.hidden = true;
    }, 4000);
  } else {
    banner.dataset.kind = "warn";
    text.textContent = "Não foi possível preparar o uso offline. O LTTS funciona online e tenta de novo depois.";
    retry.hidden = false;
    dismiss.hidden = false;
  }
}

function bindSetupBanner() {
  $("setup-retry").addEventListener("click", () => firstRunDownload());
  $("setup-dismiss").addEventListener("click", () => {
    $("setup-banner").hidden = true;
  });
  window.addEventListener("online", () => {
    const banner = $("setup-banner");
    if (!banner.hidden && banner.dataset.kind === "warn" && !settings.isDownloading("ocr")) firstRunDownload();
  });
}

// ---------------------------------------------------------------------------

export async function init() {
  settings.applyTheme(getPrefs().theme);
  result.initResult();
  settings.initSettings();
  camera.initCamera({
    isActive: () => currentTab === "camera" && !document.hidden,
    onPhotoFile: (file) => images.handleFiles([file], "camera").catch(showError),
  });
  images.initImages({
    onPdfFile: (file, source) => {
      selectTab("pdf");
      pdfTab.processPdf(file, source === "share" ? "share" : "pdf");
    },
  });
  pdfTab.initPdf();
  historyTab.initHistory({ showResultTab: () => result.revealResult() });
  installAudioUnlock();
  bindSetupBanner();

  for (const t of TABS) {
    const tab = $(`tab-${t}`);
    tab.addEventListener("click", () => selectTab(t));
    tab.addEventListener("keydown", onTabKeydown);
  }
  document.addEventListener("keydown", onKeydown);
  document.addEventListener("paste", onPaste);

  const params = new URLSearchParams(location.search);
  const wanted = params.get("tab");
  if (wanted === "share") {
    selectTab("images", { remember: false });
    // Limpa ?tab=share para um recarregamento não tentar de novo.
    history.replaceState(null, "", location.pathname);
    handleShared().catch(showError);
  } else if (TABS.includes(wanted)) {
    selectTab(wanted);
  } else {
    selectTab(getUi("tab", "camera"), { remember: false });
  }
  document.body.classList.add("ready");
  $("app-status").textContent = "";
  firstRunDownload().catch((err) => console.warn(err));
}
