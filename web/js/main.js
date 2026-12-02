// LTTS 3.0 — bootstrap: service worker (offline + aviso de nova versão), instalação (PWA),
// dica do iOS, status online/offline e carregamento da interface.
import { toast } from "./ui/toast.js";

const UPDATE_EVERY_MS = 30 * 60 * 1000;

// ---------------------------------------------------------------------------
// Service worker e aviso de nova versão
// ---------------------------------------------------------------------------

async function registerServiceWorker() {
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
  let reg;
  try {
    reg = await navigator.serviceWorker.register("./sw.js", { scope: "./" });
  } catch (err) {
    console.warn("Service worker não registrado:", err);
    return;
  }
  let updateRequested = false;
  let reloading = false;
  // Só recarrega quando o usuário pediu a atualização (a 1ª instalação também troca o
  // controlador via clients.claim(), e isso não deve recarregar a página).
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!updateRequested || reloading) return;
    reloading = true;
    location.reload();
  });

  let notified = null;
  const offerUpdate = (worker) => {
    if (!worker || !navigator.serviceWorker.controller || notified === worker) return;
    notified = worker;
    toast("Nova versão disponível.", {
      id: "sw-update",
      timeout: 0,
      action: {
        label: "Atualizar",
        onClick: () => {
          updateRequested = true;
          worker.postMessage({ type: "SKIP_WAITING" });
        },
      },
    });
  };

  if (reg.waiting) offerUpdate(reg.waiting);
  reg.addEventListener("updatefound", () => {
    const nw = reg.installing;
    nw?.addEventListener("statechange", () => {
      if (nw.state === "installed") offerUpdate(reg.waiting ?? nw);
    });
  });

  const check = () => reg.update().catch(() => {});
  setInterval(check, UPDATE_EVERY_MS);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) check();
  });
}

// ---------------------------------------------------------------------------
// Instalação: botão "Instalar app" (Chromium) e dica do iOS
// ---------------------------------------------------------------------------

function isStandalone() {
  return window.matchMedia?.("(display-mode: standalone)").matches || navigator.standalone === true;
}

function isIos() {
  const ua = navigator.userAgent || "";
  return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

function setupInstall() {
  const btn = document.getElementById("install-btn");
  let deferred = null;
  window.addEventListener("beforeinstallprompt", (ev) => {
    ev.preventDefault();
    deferred = ev;
    if (btn) btn.hidden = false;
  });
  btn?.addEventListener("click", async () => {
    if (!deferred) return;
    const prompt = deferred;
    deferred = null;
    btn.hidden = true;
    try {
      await prompt.prompt();
      await prompt.userChoice;
    } catch {
      // usuário fechou o diálogo
    }
  });
  window.addEventListener("appinstalled", () => {
    if (btn) btn.hidden = true;
    deferred = null;
    toast("LTTS instalado. Abra pelo ícone na tela inicial.", { kind: "ok" });
  });

  const hint = document.getElementById("ios-hint");
  let dismissed = false;
  try {
    dismissed = localStorage.getItem("ltts.iosHint.v1") === "1";
  } catch {
    dismissed = false;
  }
  if (hint && isIos() && !isStandalone() && !dismissed) {
    hint.hidden = false;
    document.getElementById("ios-hint-close")?.addEventListener("click", () => {
      hint.hidden = true;
      try {
        localStorage.setItem("ltts.iosHint.v1", "1");
      } catch {
        // sem armazenamento
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Status online/offline (discreto)
// ---------------------------------------------------------------------------

function setupNetStatus() {
  const pill = document.getElementById("net-status");
  if (!pill) return;
  const label = pill.querySelector(".net-label");
  const update = (announce) => {
    const online = navigator.onLine;
    pill.dataset.online = String(online);
    label.textContent = online ? "Online" : "Offline";
    pill.title = online
      ? "Conectado. Mesmo assim, tudo é processado neste aparelho."
      : "Sem internet — o LTTS continua funcionando com os dados já baixados.";
    if (announce) {
      toast(online ? "Conexão restabelecida." : "Você está offline. O LTTS continua funcionando.", {
        id: "net",
        timeout: 3500,
      });
    }
  };
  window.addEventListener("online", () => update(true));
  window.addEventListener("offline", () => update(true));
  update(false);
}

// ---------------------------------------------------------------------------

function showFatal(err) {
  console.error(err);
  const box = document.getElementById("fatal");
  if (!box) return;
  box.hidden = false;
  box.replaceChildren();
  const p = document.createElement("p");
  p.textContent = "Não foi possível iniciar o LTTS neste navegador. Atualize a página; se continuar, use uma versão recente do Chrome, Edge, Safari ou Firefox.";
  const detail = document.createElement("p");
  detail.className = "hint";
  detail.textContent = String(err?.message ?? err);
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "btn";
  btn.textContent = "Recarregar";
  btn.addEventListener("click", () => location.reload());
  box.append(p, detail, btn);
  const status = document.getElementById("app-status");
  if (status) status.textContent = "Erro ao iniciar.";
}

setupNetStatus();
setupInstall();
registerServiceWorker();
import("./ui/app.js")
  .then((m) => m.init())
  .catch(showFatal);
