// LTTS — pareamento do celular por PIN (sem dependências, sem script inline).

const form = document.getElementById("pair-form");
const input = document.getElementById("pin");
const submit = document.getElementById("pair-submit");
const msg = document.getElementById("pair-msg");

let busy = false;
let lockTimer = 0;
let lockedUntil = 0;

function setMessage(text, kind = "info") {
  msg.textContent = text;
  msg.dataset.kind = kind;
}

function setEnabled(enabled) {
  input.disabled = !enabled;
  submit.disabled = !enabled;
}

function cleanPin(value) {
  return String(value ?? "").replace(/\D/g, "").slice(0, 6);
}

function startCountdown(seconds) {
  clearInterval(lockTimer);
  lockedUntil = Date.now() + Math.max(1, Math.ceil(seconds)) * 1000;
  setEnabled(false);
  const tick = () => {
    const left = Math.ceil((lockedUntil - Date.now()) / 1000);
    if (left <= 0) {
      clearInterval(lockTimer);
      lockTimer = 0;
      setEnabled(true);
      setMessage("Você já pode tentar de novo.");
      input.focus();
      return;
    }
    const min = Math.floor(left / 60);
    const sec = left % 60;
    const when = min > 0 ? `${min} min ${String(sec).padStart(2, "0")} s` : `${sec} s`;
    setMessage(`Muitas tentativas erradas. Tente de novo em ${when}.`, "error");
  };
  tick();
  lockTimer = setInterval(tick, 1000);
}

async function readDetail(res) {
  try {
    const data = await res.json();
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

async function pair(pin) {
  if (busy || lockTimer) return;
  busy = true;
  setEnabled(false);
  setMessage("Conectando…");
  let res;
  try {
    res = await fetch("/api/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin }),
      credentials: "same-origin",
      cache: "no-store",
    });
  } catch {
    busy = false;
    setEnabled(true);
    setMessage(
      "Não foi possível falar com o computador. Confira se o LTTS está aberto e se o celular está na mesma Wi-Fi.",
      "error",
    );
    return;
  }
  const data = await readDetail(res);
  busy = false;
  if (res.ok) {
    setMessage("Pronto! Abrindo o LTTS…", "success");
    location.replace("/");
    return;
  }
  if (res.status === 429) {
    const header = Number(res.headers.get("Retry-After"));
    const retry = Number(data.retry_after);
    startCountdown(Number.isFinite(retry) && retry > 0 ? retry : Number.isFinite(header) && header > 0 ? header : 60);
    input.value = "";
    return;
  }
  setEnabled(true);
  input.value = "";
  input.focus();
  if (res.status === 401) {
    setMessage("PIN incorreto. Confira o PIN no computador e tente de novo.", "error");
  } else {
    const detail = typeof data.detail === "string" && data.detail ? data.detail : `Erro ${res.status} no computador.`;
    setMessage(detail, "error");
  }
}

input.addEventListener("input", () => {
  const clean = cleanPin(input.value);
  if (clean !== input.value) input.value = clean;
  if (msg.dataset.kind === "error" && !lockTimer) setMessage("");
  // Preenchimento automático (one-time-code) ou 6º dígito digitado: envia sozinho.
  if (clean.length === 6) pair(clean);
});

form.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const pin = cleanPin(input.value);
  if (pin.length !== 6) {
    setMessage("Digite os 6 dígitos do PIN.", "error");
    input.focus();
    return;
  }
  pair(pin);
});

// Já pareado (ex.: voltou para esta página pelo histórico)? Vai direto para o app.
fetch("/api/health", { cache: "no-store", credentials: "same-origin" })
  .then((r) => (r.ok ? r.json() : null))
  .then((h) => {
    if (h && h.paired === true && h.client_is_local === false) location.replace("/");
  })
  .catch(() => {});
