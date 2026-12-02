// Aba PDF: texto embutido quando houver; senão OCR página a página. Progresso N/M,
// "forçar OCR" e cancelamento.
import { openPdf } from "../io/pdf.js";
import { readImage } from "../ocr/pipeline.js";
import { $, isAbort } from "./dom.js";
import { beginReading, cancelReading, endReading, isCurrent, isLatest, onReadingCancelled } from "./reading.js";
import * as result from "./result.js";
import { enqueueSpeech } from "./speech.js";
import { getPrefs } from "./store.js";
import { showError, toast } from "./toast.js";

const els = {};

export function initPdf() {
  Object.assign(els, {
    input: $("pdf-input"),
    forceOcr: $("pdf-force-ocr"),
    cancel: $("pdf-cancel"),
    status: $("pdf-status"),
    label: $("pdf-progress-label"),
    progress: $("pdf-progress"),
    dropzone: $("pdf-dropzone"),
  });
  $("pdf-btn").addEventListener("click", () => els.input.click());
  els.input.addEventListener("change", () => {
    const file = els.input.files?.[0];
    els.input.value = "";
    if (file) processPdf(file);
  });
  els.cancel.addEventListener("click", () => cancelReading("pdf"));
  onReadingCancelled("pdf", () => {
    els.label.textContent = "Leitura cancelada.";
    els.cancel.hidden = true;
  });
  els.dropzone.addEventListener("dragover", (ev) => {
    ev.preventDefault();
    els.dropzone.classList.add("dragging");
  });
  els.dropzone.addEventListener("dragleave", () => els.dropzone.classList.remove("dragging"));
  els.dropzone.addEventListener("drop", (ev) => {
    ev.preventDefault();
    els.dropzone.classList.remove("dragging");
    const file = ev.dataTransfer?.files?.[0];
    if (file) processPdf(file);
  });
}

function setProgress(done, total) {
  els.progress.max = Math.max(1, total);
  els.progress.value = done;
}

export async function processPdf(file, source = "pdf") {
  const token = beginReading("pdf");
  els.status.hidden = false;
  els.cancel.hidden = false;
  els.label.textContent = `Abrindo ${file.name || "PDF"}…`;
  els.progress.removeAttribute("value");
  result.clearResult();
  result.setBusy(true, "Abrindo o PDF…");
  result.revealResult();
  const parts = [];
  const confs = [];
  let embedded = 0;
  let ocred = 0;
  let doc = null;
  const t0 = performance.now();
  try {
    doc = await openPdf(file);
    const total = doc.pages;
    setProgress(0, total);
    let done = 0;
    for await (const page of doc.iterate({ signal: token.signal, forceOcr: els.forceOcr.checked })) {
      if (!isCurrent(token)) break;
      const n = page.number ?? page.index + 1;
      let text = "";
      if (typeof page.text === "string" && !page.image) {
        text = page.text.trim();
        embedded += 1;
      } else if (page.image) {
        els.label.textContent = `Página ${n} de ${total}: reconhecendo o texto (OCR)…`;
        result.setStatus(`OCR da página ${n} de ${total}…`);
        const res = await readImage(page.image, { prefs: getPrefs(), signal: token.signal });
        page.image.close?.();
        if (!isCurrent(token)) break;
        text = String(res.text ?? "").trim();
        if (Number.isFinite(res.confidence)) confs.push(res.confidence);
        ocred += 1;
      }
      done += 1;
      if (text) parts.push(total > 1 ? `— Página ${n} —\n${text}` : text);
      setProgress(done, total);
      els.label.textContent = `Página ${done} de ${total} lida.`;
      result.setText(parts.join("\n\n"));
    }
    if (!isLatest(token)) return;
    const cancelled = !isCurrent(token);
    const combined = parts.join("\n\n");
    const how = [embedded ? `${embedded} com texto embutido` : "", ocred ? `${ocred} por OCR` : ""].filter(Boolean).join(", ");
    if (!cancelled) {
      els.label.textContent = `${total} ${total === 1 ? "página lida" : "páginas lidas"}${how ? ` (${how})` : ""}.`;
    }
    if (combined) {
      const confidence = confs.length ? confs.reduce((a, b) => a + b, 0) / confs.length : undefined;
      await result.showResult(
        { text: combined, confidence, ms: performance.now() - t0 },
        {
          source,
          title: file.name || "PDF",
          save: !cancelled,
          announce: !cancelled,
          extra: how ? `Páginas: ${how}.` : "",
        },
      );
      if (!cancelled && getPrefs().autoSpeak) enqueueSpeech(combined);
    } else if (!cancelled) {
      result.setStatus("Nenhum texto encontrado no PDF.");
      toast("Nenhum texto encontrado no PDF. Tente “Forçar OCR”.", { kind: "info" });
    }
  } catch (err) {
    if (isCurrent(token) && !isAbort(err)) {
      els.label.textContent = err?.message || "Não foi possível ler o PDF.";
      result.setStatus("");
      showError(err, "Não foi possível ler o PDF.");
    }
  } finally {
    try {
      await doc?.close?.();
    } catch {
      // já fechado
    }
    if (isLatest(token)) els.cancel.hidden = true;
    if (endReading(token)) result.setBusy(false);
  }
}
