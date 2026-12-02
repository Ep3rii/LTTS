// Utilidades de DOM e formatação (sem innerHTML com conteúdo dinâmico).

export function $(id) {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Elemento #${id} não encontrado`);
  return el;
}

/**
 * Cria um elemento. `props`: className, text, attrs {}, dataset {}, on {evento: fn},
 * e qualquer outra propriedade simples (type, value, disabled, hidden...).
 */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null) continue;
    if (key === "className") el.className = value;
    else if (key === "text") el.textContent = value;
    else if (key === "attrs") for (const [k, v] of Object.entries(value)) el.setAttribute(k, v);
    else if (key === "dataset") Object.assign(el.dataset, value);
    else if (key === "on") for (const [k, fn] of Object.entries(value)) el.addEventListener(k, fn);
    else el[key] = value;
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    el.append(child instanceof Node ? child : String(child));
  }
  return el;
}

const SVG_NS = "http://www.w3.org/2000/svg";

/** Ícone SVG a partir de uma lista de `d` de paths (traço). */
export function icon(paths, { fill = false } = {}) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "icon");
  for (const d of [].concat(paths)) {
    const p = document.createElementNS(SVG_NS, "path");
    p.setAttribute("d", d);
    if (fill) p.setAttribute("fill", "currentColor");
    else {
      p.setAttribute("fill", "none");
      p.setAttribute("stroke", "currentColor");
      p.setAttribute("stroke-width", "1.8");
      p.setAttribute("stroke-linecap", "round");
      p.setAttribute("stroke-linejoin", "round");
    }
    svg.append(p);
  }
  return svg;
}

export function isAbort(err) {
  return err?.name === "AbortError";
}

export function formatMs(ms) {
  if (!Number.isFinite(ms)) return "—";
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1).replace(".", ",")} s`;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(bytes < 10 * 1024 ** 2 ? 1 : 0).replace(".", ",")} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1).replace(".", ",")} GB`;
}

/** Confiança em %, aceitando 0–1 ou 0–100. */
export function formatConfidence(conf) {
  if (!Number.isFinite(conf)) return "—";
  const pct = conf <= 1 ? conf * 100 : conf;
  return `${Math.round(pct)}%`;
}

export function formatDate(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return d.toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
  } catch {
    return d.toISOString();
  }
}

export function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = h("a", { href: url, download: filename, hidden: true });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** Campo de texto (Espaço/atalhos não devem ser sequestrados). */
export function isTextField(el) {
  if (!el) return false;
  if (el.isContentEditable) return true;
  if (el.tagName === "TEXTAREA" || el.tagName === "SELECT") return true;
  if (el.tagName !== "INPUT") return false;
  return !["checkbox", "radio", "range", "button", "submit", "file", "color"].includes(el.type);
}

const INTERACTIVE_SELECTOR = [
  "button", "a[href]", "summary", "select", "textarea", "input", "audio", "video[controls]",
  "[role=tab]", "[role=button]", "[role=link]", "[role=checkbox]", "[role=menuitem]",
  "[contenteditable]",
].join(",");

/** Elementos em que o Espaço já tem função própria. */
export function spaceHasOwnMeaning(el) {
  if (!el || el === document.body || el === document.documentElement) return false;
  if (el.isContentEditable) return true;
  return typeof el.matches === "function" && el.matches(INTERACTIVE_SELECTOR);
}

export function anyDialogOpen() {
  return Boolean(document.querySelector("dialog[open]"));
}

/** Gerencia uma URL de objeto por "slot" (revoga a anterior). */
export function objectUrlSlot() {
  let url = null;
  return {
    set(blob) {
      if (url) URL.revokeObjectURL(url);
      url = blob ? URL.createObjectURL(blob) : null;
      return url;
    },
    get() {
      return url;
    },
  };
}

export function debounce(fn, ms) {
  let t = 0;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

/** Normaliza callbacks de progresso de formatos variados para uma fração 0..1 (ou null). */
export function progressFraction(p) {
  if (typeof p === "number") return p > 1 ? Math.min(1, p / 100) : Math.max(0, p);
  if (!p || typeof p !== "object") return null;
  if (Number.isFinite(p.loaded) && Number.isFinite(p.total) && p.total > 0) return Math.min(1, p.loaded / p.total);
  if (Number.isFinite(p.done) && Number.isFinite(p.total) && p.total > 0) return Math.min(1, p.done / p.total);
  if (Number.isFinite(p.progress)) return p.progress > 1 ? Math.min(1, p.progress / 100) : Math.max(0, p.progress);
  if (Number.isFinite(p.fraction)) return p.fraction;
  return null;
}

export function isMobileUi() {
  try {
    return window.matchMedia("(max-width: 760px)").matches;
  } catch {
    return false;
  }
}

/** Diálogo de confirmação acessível (<dialog>, foco gerenciado). Resolve true/false. */
export function confirmDialog({ title, message, confirmLabel = "Confirmar", cancelLabel = "Cancelar", danger = false }) {
  return new Promise((resolve) => {
    const opener = document.activeElement;
    const titleId = `confirm-title-${Date.now()}`;
    const cancel = h("button", { type: "button", className: "btn", text: cancelLabel, value: "cancel" });
    const ok = h("button", {
      type: "button",
      className: danger ? "btn btn-danger" : "btn btn-primary",
      text: confirmLabel,
      value: "ok",
    });
    const dlg = h(
      "dialog",
      { className: "dialog dialog-small", attrs: { "aria-labelledby": titleId } },
      h("h2", { id: titleId, text: title }),
      h("p", { text: message }),
      h("div", { className: "dialog-actions" }, cancel, ok),
    );
    let result = false;
    cancel.addEventListener("click", () => dlg.close());
    ok.addEventListener("click", () => {
      result = true;
      dlg.close();
    });
    dlg.addEventListener("close", () => {
      dlg.remove();
      if (opener && typeof opener.focus === "function" && document.contains(opener)) opener.focus();
      resolve(result);
    });
    document.body.append(dlg);
    dlg.showModal();
    cancel.focus();
  });
}
