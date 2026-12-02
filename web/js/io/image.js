// Carregar imagens (respeitando a orientação EXIF), reduzir e converter para Blob.

const UNSUPPORTED = "Não foi possível abrir esta imagem. Use JPG, PNG, WebP ou GIF.";

function makeCanvas(width, height) {
  if (typeof OffscreenCanvas === "function") {
    const c = new OffscreenCanvas(width, height);
    if (c.getContext("2d")) return c;
  }
  const c = document.createElement("canvas");
  c.width = width;
  c.height = height;
  return c;
}

async function viaImgElement(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = "async";
    img.style.imageOrientation = "from-image";
    img.src = url;
    try {
      await img.decode();
    } catch {
      throw new Error(UNSUPPORTED);
    }
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (!w || !h) throw new Error(UNSUPPORTED);
    // naturalWidth/Height já vêm orientados (image-orientation: from-image é o padrão).
    const canvas = makeCanvas(w, h);
    canvas.getContext("2d").drawImage(img, 0, 0, w, h);
    return createImageBitmap(canvas);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Blob/File -> ImageBitmap com a orientação EXIF aplicada. */
export async function loadImage(blob) {
  if (!blob || !blob.size) throw new Error("Arquivo de imagem vazio.");
  if (typeof createImageBitmap === "function") {
    try {
      return await createImageBitmap(blob, { imageOrientation: "from-image" });
    } catch {
      /* Safari antigo / formatos que só o <img> decodifica (HEIC no Safari) */
    }
  }
  if (typeof Image === "function") return viaImgElement(blob);
  throw new Error(UNSUPPORTED);
}

/** Reduz para que o maior lado seja ≤ maxSide (mantém proporção). Devolve o mesmo bitmap se couber. */
export async function downscale(bitmap, maxSide = 3000) {
  const { width, height } = bitmap;
  const scale = maxSide / Math.max(width, height);
  if (scale >= 1) return bitmap;
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  try {
    const out = await createImageBitmap(bitmap, { resizeWidth: w, resizeHeight: h, resizeQuality: "high" });
    if (out.width === w && out.height === h) return out;
    out.close?.();
  } catch {
    /* sem suporte às opções de resize */
  }
  const canvas = makeCanvas(w, h);
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bitmap, 0, 0, w, h);
  return createImageBitmap(canvas);
}

/** ImageBitmap | canvas | OffscreenCanvas | ImageData -> Blob. */
export async function toBlob(source, type = "image/jpeg", quality = 0.9) {
  let canvas = source;
  const isCanvas =
    (typeof OffscreenCanvas === "function" && source instanceof OffscreenCanvas) ||
    (typeof HTMLCanvasElement === "function" && source instanceof HTMLCanvasElement);
  if (!isCanvas) {
    canvas = makeCanvas(source.width, source.height);
    const ctx = canvas.getContext("2d");
    if (typeof ImageData === "function" && source instanceof ImageData) ctx.putImageData(source, 0, 0);
    else {
      if (type === "image/jpeg") {
        ctx.fillStyle = "#fff"; // JPEG não tem alfa
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }
      ctx.drawImage(source, 0, 0);
    }
  }
  if (typeof canvas.convertToBlob === "function") return canvas.convertToBlob({ type, quality });
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Falha ao gerar a imagem."))), type, quality),
  );
}

/** Miniatura (para o histórico): JPEG com o maior lado ≤ maxSide e, se possível, ≤ maxBytes. */
export async function makeThumbnail(source, { maxSide = 160, maxBytes = 30 * 1024 } = {}) {
  const scale = Math.min(1, maxSide / Math.max(source.width, source.height));
  const w = Math.max(1, Math.round(source.width * scale));
  const h = Math.max(1, Math.round(source.height * scale));
  const canvas = makeCanvas(w, h);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, w, h);
  if (typeof ImageData === "function" && source instanceof ImageData) {
    ctx.drawImage(await createImageBitmap(source), 0, 0, w, h);
  } else ctx.drawImage(source, 0, 0, w, h);
  let blob = null;
  for (const q of [0.7, 0.5, 0.3]) {
    blob = await toBlob(canvas, "image/jpeg", q);
    if (blob.size <= maxBytes) break;
  }
  return blob;
}

/** Verdadeiro se o arquivo parece PDF pelo tipo ou extensão (síncrono). */
export function isPdf(file) {
  if (!file) return false;
  if (file.type === "application/pdf") return true;
  return /\.pdf$/i.test(file.name || "");
}

/** Verdadeiro se o arquivo é PDF (tipo, extensão ou assinatura "%PDF-" nos primeiros bytes). */
export async function detectPdf(blob) {
  if (isPdf(blob)) return true;
  if (!blob?.slice) return false;
  const head = new Uint8Array(await blob.slice(0, 1024).arrayBuffer());
  const s = String.fromCharCode(...head);
  return s.includes("%PDF-");
}
