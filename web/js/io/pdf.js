// PDF -> texto embutido por página, ou imagem da página para OCR (pdf.js legacy, tudo local).
import { usefulCharCount } from "../core/search.js";

const VENDOR = new URL("../../vendor/pdfjs/", import.meta.url);
const MAX_PIXELS = 16_000_000; // limite de 16 MP por página renderizada
const MIN_TEXT_CHARS = 20;

let libPromise = null;
async function getPdfjs() {
  libPromise ??= import(new URL("pdf.min.mjs", VENDOR).href).then((lib) => {
    lib.GlobalWorkerOptions.workerSrc = new URL("pdf.worker.min.mjs", VENDOR).href;
    return lib;
  });
  try {
    return await libPromise;
  } catch (e) {
    libPromise = null;
    throw new Error("Não foi possível carregar o leitor de PDF. Verifique a conexão e tente de novo.");
  }
}

function friendlyError(err) {
  const name = err?.name || "";
  if (name === "PasswordException") {
    return new Error("Este PDF é protegido por senha. Remova a senha e tente de novo.");
  }
  if (name === "InvalidPDFException" || name === "FormatError") {
    return new Error("O arquivo está corrompido ou não é um PDF válido.");
  }
  if (name === "MissingPDFException") return new Error("O arquivo PDF não foi encontrado.");
  if (name === "AbortError") return err;
  return new Error(`Não foi possível ler o PDF: ${err?.message || err}`);
}

function abortError() {
  return new DOMException("Leitura do PDF cancelada.", "AbortError");
}

function makeCanvas(width, height) {
  if (typeof OffscreenCanvas === "function") {
    try {
      const c = new OffscreenCanvas(width, height);
      const ctx = c.getContext("2d", { alpha: false });
      if (ctx) return { canvas: c, ctx };
    } catch {
      /* cai para <canvas> */
    }
  }
  const c = document.createElement("canvas");
  c.width = width;
  c.height = height;
  return { canvas: c, ctx: c.getContext("2d", { alpha: false }) };
}

/** Junta os itens de texto de uma página respeitando quebras de linha. */
function textFromContent(content) {
  let out = "";
  for (const item of content.items) {
    if (typeof item.str !== "string") continue;
    out += item.str;
    if (item.hasEOL) out += "\n";
  }
  return out
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Abre um PDF. Devolve { pages, iterate({ signal, forceOcr, scale }), close() }.
 * iterate() produz { index, number, text } (texto embutido) ou { index, number, image, width, height }
 * (ImageBitmap para OCR) por página.
 */
export async function openPdf(blob, { password } = {}) {
  const pdfjs = await getPdfjs();
  const data = new Uint8Array(await blob.arrayBuffer());
  const task = pdfjs.getDocument({
    data,
    password,
    cMapUrl: new URL("cmaps/", VENDOR).href,
    cMapPacked: true,
    standardFontDataUrl: new URL("standard_fonts/", VENDOR).href,
    wasmUrl: new URL("wasm/", VENDOR).href,
    iccUrl: new URL("iccs/", VENDOR).href,
    isEvalSupported: false,
    enableXfa: false,
    useSystemFonts: false,
  });
  let doc;
  try {
    doc = await task.promise;
  } catch (err) {
    task.destroy?.();
    throw friendlyError(err);
  }

  async function* iterate({ signal, forceOcr = false, scale = 2 } = {}) {
    for (let index = 0; index < doc.numPages; index++) {
      if (signal?.aborted) throw abortError();
      let page;
      try {
        page = await doc.getPage(index + 1);
      } catch (err) {
        throw friendlyError(err);
      }
      try {
        if (!forceOcr) {
          const text = textFromContent(await page.getTextContent());
          if (usefulCharCount(text) >= MIN_TEXT_CHARS) {
            yield { index, number: index + 1, text };
            continue;
          }
        }
        if (signal?.aborted) throw abortError();
        let viewport = page.getViewport({ scale });
        const pixels = viewport.width * viewport.height;
        if (pixels > MAX_PIXELS) viewport = page.getViewport({ scale: scale * Math.sqrt(MAX_PIXELS / pixels) });
        const width = Math.max(1, Math.floor(viewport.width));
        const height = Math.max(1, Math.floor(viewport.height));
        const { canvas, ctx } = makeCanvas(width, height);
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, width, height);
        const renderTask = page.render({ canvasContext: ctx, viewport });
        const onAbort = () => renderTask.cancel();
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
          await renderTask.promise;
        } catch (err) {
          if (signal?.aborted || err?.name === "RenderingCancelledException") throw abortError();
          throw friendlyError(err);
        } finally {
          signal?.removeEventListener("abort", onAbort);
        }
        let image;
        if (typeof canvas.transferToImageBitmap === "function") image = canvas.transferToImageBitmap();
        else {
          image = await createImageBitmap(canvas);
          canvas.width = canvas.height = 0; // libera a memória do <canvas> (Safari)
        }
        yield { index, number: index + 1, image, width, height };
      } finally {
        page.cleanup();
      }
    }
  }

  return {
    pages: doc.numPages,
    iterate,
    close: () => task.destroy(),
  };
}
