// Aba Imagens: arrastar/soltar, escolher várias, colar (Ctrl+V). 1 imagem -> resultado com
// prévia (original × processada); várias -> lote com progresso por item e cancelamento.
import { isPdf } from "../io/image.js";
import { readImage } from "../ocr/pipeline.js";
import { $, formatConfidence, h, isAbort } from "./dom.js";
import { beginReading, cancelReading, endReading, isCurrent, isLatest, onReadingCancelled } from "./reading.js";
import * as result from "./result.js";
import { enqueueSpeech } from "./speech.js";
import { getPrefs } from "./store.js";
import { showError, toast } from "./toast.js";

const els = {};
let onPdf = null;

export function initImages({ onPdfFile }) {
  onPdf = onPdfFile;
  Object.assign(els, {
    dropzone: $("dropzone"),
    input: $("file-input"),
    batch: $("batch"),
    summary: $("batch-summary"),
    progress: $("batch-progress"),
    list: $("batch-list"),
    cancel: $("batch-cancel"),
  });

  $("file-btn").addEventListener("click", () => els.input.click());
  els.input.addEventListener("change", () => {
    const files = [...(els.input.files ?? [])];
    els.input.value = "";
    handleFiles(files, "image").catch(showError);
  });
  els.dropzone.addEventListener("dragenter", onDragOver);
  els.dropzone.addEventListener("dragover", onDragOver);
  els.dropzone.addEventListener("dragleave", () => els.dropzone.classList.remove("dragging"));
  els.dropzone.addEventListener("drop", (ev) => {
    ev.preventDefault();
    els.dropzone.classList.remove("dragging");
    handleFiles([...(ev.dataTransfer?.files ?? [])], "image").catch(showError);
  });
  // Soltar um arquivo fora da área não deve abrir o arquivo no navegador.
  window.addEventListener("dragover", (ev) => ev.preventDefault());
  window.addEventListener("drop", (ev) => ev.preventDefault());
  els.cancel.addEventListener("click", () => cancelReading("batch"));
  onReadingCancelled("batch", () => {
    els.summary.textContent = "Lote cancelado.";
    els.cancel.hidden = true;
  });
}

function onDragOver(ev) {
  ev.preventDefault();
  if (ev.dataTransfer) ev.dataTransfer.dropEffect = "copy";
  els.dropzone.classList.add("dragging");
}

/**
 * Processa arquivos escolhidos/soltos/colados/compartilhados.
 * source: "image" | "share" (para o histórico).
 */
export async function handleFiles(files, source = "image") {
  const list = files.filter(Boolean);
  if (list.length === 0) return;
  const pdfs = list.filter((f) => isPdf(f));
  const images = list.filter((f) => !isPdf(f));
  if (images.length === 0) {
    onPdf?.(pdfs[0], source);
    if (pdfs.length > 1) toast("Só um PDF é lido por vez: abri o primeiro.", { kind: "info" });
    return;
  }
  if (pdfs.length) toast("PDFs são lidos na aba PDF; li só as imagens.", { kind: "info" });
  if (images.length === 1) await processSingle(images[0], source);
  else await processBatch(images, source === "share" ? "share" : "batch");
}

async function processSingle(file, source) {
  els.batch.hidden = true;
  const token = beginReading("image");
  result.setBusy(true, "Lendo a imagem…");
  result.revealResult();
  try {
    const res = await readImage(file, {
      prefs: getPrefs(),
      signal: token.signal,
      onProgress: (p) => {
        if (isCurrent(token)) result.setStatus(result.describeProgress(p));
      },
    });
    if (!isCurrent(token)) return;
    await result.showResult(res, {
      original: file,
      source,
      title: file.name || "Imagem",
      thumbSource: file,
    });
    const text = String(res.text ?? "").trim();
    if (!text) toast("Nenhum texto encontrado na imagem.", { kind: "info", timeout: 4000 });
    else if (getPrefs().autoSpeak) enqueueSpeech(text);
  } catch (err) {
    if (isCurrent(token) && !isAbort(err)) {
      result.setStatus("");
      showError(err, "Não foi possível ler a imagem.");
    }
  } finally {
    if (endReading(token)) result.setBusy(false);
  }
}

function makeRow(file) {
  const status = h("span", { className: "batch-status", text: "Aguardando" });
  const snippet = h("span", { className: "batch-snippet" });
  const row = h(
    "li",
    { className: "batch-row", dataset: { state: "waiting" } },
    h("span", { className: "batch-name", text: file.name || "imagem" }),
    status,
    snippet,
  );
  return { row, status, snippet };
}

function setRow(r, state, label, snippet = "") {
  r.row.dataset.state = state;
  r.status.textContent = label;
  r.snippet.textContent = snippet;
}

async function processBatch(files, source) {
  const token = beginReading("batch");
  els.batch.hidden = false;
  els.cancel.hidden = false;
  els.list.replaceChildren();
  els.progress.max = files.length;
  els.progress.value = 0;
  const rows = files.map((f) => {
    const r = makeRow(f);
    els.list.append(r.row);
    return r;
  });
  result.clearResult();
  result.setBusy(true, `Lendo ${files.length} imagens…`);
  const parts = [];
  const confs = [];
  let ok = 0;
  let failed = 0;
  const t0 = performance.now();
  try {
    for (let i = 0; i < files.length; i++) {
      if (!isCurrent(token)) break;
      const r = rows[i];
      setRow(r, "reading", "Lendo…");
      els.summary.textContent = `Lendo ${i + 1} de ${files.length}…`;
      result.setStatus(`Lendo imagem ${i + 1} de ${files.length}…`);
      try {
        const res = await readImage(files[i], { prefs: getPrefs(), signal: token.signal });
        if (!isCurrent(token)) break;
        const text = String(res.text ?? "").trim();
        if (text) {
          parts.push(`— ${files[i].name || `Imagem ${i + 1}`} —\n${text}`);
          if (Number.isFinite(res.confidence)) confs.push(res.confidence);
          setRow(r, "done", `Pronto · ${formatConfidence(res.confidence)}`, text.slice(0, 80));
        } else {
          setRow(r, "empty", "Sem texto");
        }
        ok += 1;
        result.setText(parts.join("\n\n"));
      } catch (err) {
        if (!isCurrent(token) || isAbort(err)) break;
        failed += 1;
        setRow(r, "error", "Erro", err?.message ?? "");
      }
      els.progress.value = i + 1;
    }
    for (const r of rows) if (r.row.dataset.state === "waiting" || r.row.dataset.state === "reading") setRow(r, "cancelled", "Cancelado");
    const combined = parts.join("\n\n");
    if (!isLatest(token)) return; // outra leitura começou: não mexe no resultado
    const cancelled = !isCurrent(token);
    if (!cancelled) {
      els.summary.textContent =
        `${ok} de ${files.length} ${files.length === 1 ? "imagem lida" : "imagens lidas"}` + (failed ? ` · ${failed} com erro` : "") + ".";
    }
    if (combined) {
      const confidence = confs.length ? confs.reduce((a, b) => a + b, 0) / confs.length : undefined;
      await result.showResult(
        { text: combined, confidence, ms: performance.now() - t0 },
        {
          source,
          title: `Lote de ${files.length} imagens`,
          thumbSource: files[0],
          save: !cancelled,
          announce: !cancelled,
        },
      );
      if (!cancelled && getPrefs().autoSpeak) enqueueSpeech(combined);
    }
  } finally {
    els.cancel.hidden = true;
    if (endReading(token)) result.setBusy(false);
  }
}

/** Colar imagens (Ctrl+V) fora de campos de texto. */
export function filesFromPaste(ev) {
  const items = [...(ev.clipboardData?.items ?? [])];
  const files = [];
  for (const it of items) {
    if (it.kind === "file" && it.type.startsWith("image/")) {
      const f = it.getAsFile();
      if (f) {
        const ext = (f.type.split("/")[1] || "png").replace("jpeg", "jpg");
        files.push(f.name && f.name !== "image.png" ? f : new File([f], `colada.${ext}`, { type: f.type }));
      }
    }
  }
  return files;
}
