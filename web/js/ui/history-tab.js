// Aba Histórico: lista com busca, miniatura, data e fonte; abrir, ouvir, copiar, apagar;
// exportar JSON/TXT; limpar tudo (com confirmação). As URLs das miniaturas são do io/history.js.
import * as history from "../io/history.js";
import { $, confirmDialog, debounce, downloadBlob, formatConfidence, formatDate, h, icon, timestamp } from "./dom.js";
import * as result from "./result.js";
import { speakNow } from "./speech.js";
import { getPrefs } from "./store.js";
import { showError, toast } from "./toast.js";

const PAGE = 30;
const SOURCE_LABELS = { camera: "Câmera", image: "Imagem", pdf: "PDF", batch: "Lote", share: "Compartilhado" };
const els = {};
let shown = 0;
let query = "";
let loadSeq = 0;
let dirty = true;
let openTab = null;

export function initHistory({ showResultTab }) {
  openTab = showResultTab;
  Object.assign(els, {
    search: $("history-search"),
    list: $("history-list"),
    empty: $("history-empty"),
    more: $("history-more"),
    exportJson: $("history-export-json"),
    exportTxt: $("history-export-txt"),
    clear: $("history-clear"),
    off: $("history-off"),
  });
  els.search.addEventListener(
    "input",
    debounce(() => {
      query = els.search.value.trim();
      reload();
    }, 250),
  );
  els.more.addEventListener("click", () => load({ append: true }));
  els.exportJson.addEventListener("click", exportJson);
  els.exportTxt.addEventListener("click", exportTxt);
  els.clear.addEventListener("click", clearAll);
  document.addEventListener("ltts:history-changed", () => {
    dirty = true;
    if (document.body.dataset.tab === "history") reload();
  });
}

export function onTabShown() {
  els.off.hidden = getPrefs().saveHistory;
  if (dirty) reload();
}

function reload() {
  dirty = false;
  return load({ append: false });
}

async function load({ append }) {
  const seq = ++loadSeq;
  let items = [];
  try {
    items = await history.listReadings({ query, limit: PAGE + 1, offset: append ? shown : 0 });
  } catch (err) {
    showError(err, "Não foi possível abrir o histórico.");
    return;
  }
  if (seq !== loadSeq) return;
  const hasMore = items.length > PAGE;
  items = items.slice(0, PAGE);
  if (!append) {
    els.list.replaceChildren();
    shown = 0;
  }
  for (const item of items) {
    els.list.append(renderItem(item));
  }
  shown += items.length;
  els.more.hidden = !hasMore;
  els.empty.hidden = shown > 0;
  els.empty.textContent = query ? "Nenhuma leitura encontrada para essa busca." : "Nenhuma leitura salva ainda.";
  for (const b of [els.exportJson, els.exportTxt, els.clear]) b.disabled = shown === 0 && !query;
}

function renderItem(item) {
  const text = String(item.text ?? "");
  const title = item.title || text.slice(0, 60) || "Sem título";
  const thumb = item.thumbnailUrl
    ? h("img", { className: "history-thumb", src: item.thumbnailUrl, alt: "", loading: "lazy", decoding: "async" })
    : h("span", { className: "history-thumb history-thumb-empty", attrs: { "aria-hidden": "true" } },
        icon("M7 4h7l4 4v12H7zM14 4v4h4M9.5 12h6M9.5 15.5h6"));
  const meta = [SOURCE_LABELS[item.source] ?? item.source, formatDate(item.createdAt)];
  if (Number.isFinite(item.confidence)) meta.push(`confiança ${formatConfidence(item.confidence)}`);

  const li = h("li", { className: "history-item" });
  const open = h(
    "button",
    {
      type: "button",
      className: "history-open",
      attrs: { "aria-label": `Abrir: ${title}` },
      on: { click: () => openItem(item) },
    },
    thumb,
    h(
      "span",
      { className: "history-body" },
      h("span", { className: "history-title", text: title }),
      h("span", { className: "history-meta", text: meta.filter(Boolean).join(" · ") }),
      h("span", { className: "history-snippet", text: text.slice(0, 160) }),
    ),
  );
  const actions = h(
    "div",
    { className: "history-actions" },
    h("button", {
      type: "button",
      className: "btn btn-small",
      text: "Ouvir",
      attrs: { "aria-label": `Ouvir: ${title}` },
      on: { click: () => speakNow(text) },
    }),
    h("button", {
      type: "button",
      className: "btn btn-small",
      text: "Copiar",
      attrs: { "aria-label": `Copiar: ${title}` },
      on: { click: () => copy(text) },
    }),
    h("button", {
      type: "button",
      className: "btn btn-small btn-ghost-danger",
      text: "Apagar",
      attrs: { "aria-label": `Apagar: ${title}` },
      on: { click: () => remove(item, li) },
    }),
  );
  li.append(open, actions);
  return li;
}

function openItem(item) {
  result.showStoredText(item);
  openTab?.();
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast("Texto copiado.", { kind: "ok", timeout: 2500 });
  } catch {
    toast("Não foi possível copiar.", { kind: "warn" });
  }
}

async function remove(item, li) {
  try {
    await history.deleteReading(item.id);
    const next = li.nextElementSibling?.querySelector("button") ?? li.previousElementSibling?.querySelector("button") ?? els.search;
    li.remove();
    shown = Math.max(0, shown - 1);
    els.empty.hidden = shown > 0;
    next.focus();
    toast("Leitura apagada.", { timeout: 2500 });
  } catch (err) {
    showError(err, "Não foi possível apagar.");
  }
}

async function exportJson() {
  try {
    const blob = await history.exportHistory();
    downloadBlob(blob, `ltts-historico-${timestamp()}.json`);
  } catch (err) {
    showError(err, "Não foi possível exportar.");
  }
}

async function exportTxt() {
  try {
    const items = await history.listReadings({ limit: 500 });
    const out = items
      .map((it) => {
        const head = `# ${it.title || "Leitura"} — ${SOURCE_LABELS[it.source] ?? it.source ?? ""} — ${formatDate(it.createdAt)}`;
        return `${head}\n\n${String(it.text ?? "").trim()}\n`;
      })
      .join("\n----------------------------------------\n\n");
    downloadBlob(new Blob([out.replace(/\r?\n/g, "\r\n")], { type: "text/plain;charset=utf-8" }), `ltts-historico-${timestamp()}.txt`);
  } catch (err) {
    showError(err, "Não foi possível exportar.");
  }
}

async function clearAll() {
  const ok = await confirmDialog({
    title: "Limpar todo o histórico?",
    message: "Todas as leituras salvas neste aparelho serão apagadas. Isso não pode ser desfeito.",
    confirmLabel: "Apagar tudo",
    danger: true,
  });
  if (!ok) return;
  try {
    await history.clearHistory();
    await reload();
    toast("Histórico apagado.", { kind: "ok", timeout: 3000 });
  } catch (err) {
    showError(err, "Não foi possível limpar o histórico.");
  }
}
