// Laboratório de E/S (pdf, imagem, histórico, offline, share) — usado por io-lab.mjs via window.lab.
import * as image from "../js/io/image.js";
import { openPdf } from "../js/io/pdf.js";
import * as history from "../js/io/history.js";
import * as offline from "../js/io/offline.js";
import { SHARE_CACHE, takeSharedFiles } from "../js/io/share.js";

// ------------------------------------------------------------ PDF mínimo feito à mão

const latin1 = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

/**
 * pages: [{ text?: string, jpeg?: Uint8Array, imgW, imgH, width=595, height=842 }]
 * Texto em Helvetica/WinAnsi (acentos latin1); imagem como XObject /DCTDecode ocupando a página.
 */
function buildPdf(pages) {
  const objs = []; // índice = nº do objeto - 1; cada item: Uint8Array[]
  const add = (parts) => {
    objs.push(parts);
    return objs.length;
  };
  const catalog = add(null);
  const pagesObj = add(null);
  const font = add([latin1("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>")]);
  const kids = [];
  for (const p of pages) {
    const w = p.width || 595;
    const h = p.height || 842;
    let content = "";
    let xobj = "";
    if (p.jpeg) {
      const im = add([
        latin1(
          `<< /Type /XObject /Subtype /Image /Width ${p.imgW} /Height ${p.imgH} /ColorSpace /DeviceRGB ` +
            `/BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpeg.length} >>\nstream\n`,
        ),
        p.jpeg,
        latin1("\nendstream"),
      ]);
      xobj = `/XObject << /Im1 ${im} 0 R >>`;
      content += `q ${w} 0 0 ${h} 0 0 cm /Im1 Do Q\n`;
    }
    if (p.text) {
      const esc = p.text.replace(/[\\()]/g, (c) => "\\" + c);
      content += `BT /F1 12 Tf 30 ${h - 80} Td (${esc}) Tj ET\n`;
    }
    const stream = latin1(content);
    const c = add([latin1(`<< /Length ${stream.length} >>\nstream\n`), stream, latin1("\nendstream")]);
    const page = add([
      latin1(
        `<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${w} ${h}] ` +
          `/Resources << /Font << /F1 ${font} 0 R >> ${xobj} >> /Contents ${c} 0 R >>`,
      ),
    ]);
    kids.push(page);
  }
  objs[catalog - 1] = [latin1(`<< /Type /Catalog /Pages ${pagesObj} 0 R >>`)];
  objs[pagesObj - 1] = [latin1(`<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`)];

  const chunks = [latin1("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")];
  let offset = chunks[0].length;
  const offsets = [];
  objs.forEach((parts, i) => {
    offsets.push(offset);
    const all = [latin1(`${i + 1} 0 obj\n`), ...parts, latin1("\nendobj\n")];
    for (const a of all) {
      chunks.push(a);
      offset += a.length;
    }
  });
  let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) xref += `${String(o).padStart(10, "0")} 00000 n \n`;
  xref += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${offset}\n%%EOF\n`;
  chunks.push(latin1(xref));
  return new Blob(chunks, { type: "application/pdf" });
}

async function textJpeg(text, w = 800, h = 300) {
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "#000";
  ctx.font = "48px sans-serif";
  ctx.fillText(text, 30, 150);
  const blob = await c.convertToBlob({ type: "image/jpeg", quality: 0.9 });
  return { jpeg: new Uint8Array(await blob.arrayBuffer()), imgW: w, imgH: h };
}

async function collect(doc, opts) {
  const out = [];
  for await (const ev of doc.iterate(opts)) {
    out.push({
      index: ev.index,
      number: ev.number,
      text: ev.text ?? null,
      image: ev.image ? { w: ev.image.width, h: ev.image.height } : null,
    });
    ev.image?.close?.();
  }
  return out;
}

// ------------------------------------------------------------ JPEG com EXIF orientação 6

async function jpegWithOrientation(orientation, w = 40, h = 20) {
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#f00";
  ctx.fillRect(0, 0, w / 2, h);
  ctx.fillStyle = "#00f";
  ctx.fillRect(w / 2, 0, w / 2, h);
  const jpeg = new Uint8Array(await (await c.convertToBlob({ type: "image/jpeg", quality: 0.95 })).arrayBuffer());
  // APP1 "Exif\0\0" + TIFF (big endian) com 1 entrada: 0x0112 Orientation SHORT 1 = orientation
  const tiff = [
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, // MM, 42, IFD em 8
    0x00, 0x01, // 1 entrada
    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, // próximo IFD = 0
  ];
  const payload = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00, ...tiff];
  const len = payload.length + 2;
  const app1 = [0xff, 0xe1, len >> 8, len & 0xff, ...payload];
  const out = new Uint8Array(jpeg.length + app1.length);
  out.set(jpeg.subarray(0, 2), 0); // SOI
  out.set(app1, 2);
  out.set(jpeg.subarray(2), 2 + app1.length);
  return new Blob([out], { type: "image/jpeg" });
}

// ------------------------------------------------------------ casos

const lab = {
  async pdfMixed() {
    const img = await textJpeg("Texto so em imagem");
    const blob = buildPdf([
      { text: "Olá mundo! Este PDF tem texto embutido com acentuação: ação, café." },
      { ...img },
      { width: 3000, height: 3000 }, // página vazia enorme -> imagem limitada a 16 MP
    ]);
    const doc = await openPdf(blob);
    const events = await collect(doc, {});
    const forced = await collect(doc, { forceOcr: true });
    doc.close();
    return { pages: doc.pages, events, forced: forced.map((e) => (e.image ? "image" : "text")) };
  },
  async pdfAbort() {
    const img = await textJpeg("abc");
    const doc = await openPdf(buildPdf([{ ...img }, { ...img }, { ...img }]));
    const ac = new AbortController();
    const seen = [];
    try {
      for await (const ev of doc.iterate({ signal: ac.signal })) {
        seen.push(ev.number);
        ac.abort();
      }
      return { seen, error: null };
    } catch (e) {
      return { seen, error: e.name };
    } finally {
      doc.close();
    }
  },
  async pdfCorrupt() {
    const msgs = [];
    for (const bytes of [latin1("isto não é um pdf"), latin1("%PDF-1.4\n1 0 obj << >> lixo")]) {
      try {
        await openPdf(new Blob([bytes]));
        msgs.push("sem erro");
      } catch (e) {
        msgs.push(e.message);
      }
    }
    return msgs;
  },
  async imageExif() {
    const blob = await jpegWithOrientation(6);
    const bmp = await image.loadImage(blob);
    // Lê pixels para confirmar a rotação: orientação 6 = girar 90° horário -> vermelho em cima.
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = c.getContext("2d");
    ctx.drawImage(bmp, 0, 0);
    const top = ctx.getImageData(Math.floor(bmp.width / 2), 2, 1, 1).data;
    const bottom = ctx.getImageData(Math.floor(bmp.width / 2), bmp.height - 3, 1, 1).data;
    const plain = await image.loadImage(await jpegWithOrientation(1));
    return {
      w: bmp.width,
      h: bmp.height,
      top: Array.from(top.slice(0, 3)),
      bottom: Array.from(bottom.slice(0, 3)),
      plain: [plain.width, plain.height],
    };
  },
  async imageMisc() {
    const big = new OffscreenCanvas(4000, 1000);
    big.getContext("2d").fillRect(0, 0, 10, 10);
    const bmp = await createImageBitmap(big);
    const small = await image.downscale(bmp, 3000);
    const same = await image.downscale(small, 3000);
    const png = await image.toBlob(small, "image/png");
    const thumb = await image.makeThumbnail(small);
    let bad = null;
    try {
      await image.loadImage(new Blob(["não é imagem"], { type: "image/png" }));
    } catch (e) {
      bad = e.message;
    }
    return {
      small: [small.width, small.height],
      sameRef: same === small,
      pngType: png.type,
      pngSize: png.size,
      thumb: { type: thumb.type, size: thumb.size },
      isPdfByName: image.isPdf(new File(["x"], "a.PDF")),
      isPdfNo: image.isPdf(new File(["x"], "a.txt", { type: "text/plain" })),
      detect: await image.detectPdf(new Blob(["%PDF-1.7\n..."])),
      detectNo: await image.detectPdf(new Blob(["GIF89a"])),
      bad,
    };
  },
  async historyCrud() {
    await history.clearHistory();
    const tc = new OffscreenCanvas(300, 200);
    tc.getContext("2d").fillRect(0, 0, 50, 50);
    const thumb = await image.makeThumbnail(await createImageBitmap(tc));
    const id1 = await history.addReading({ source: "camera", title: "Recibo", text: "Ação de GRAÇAS na praça", confidence: 91.234, thumbnail: thumb });
    const id2 = await history.addReading({ source: "pdf", title: "Contrato", text: "Cláusula primeira", confidence: 80 });
    const all = await history.listReadings();
    const q1 = (await history.listReadings({ query: "acao graca" })).map((r) => r.id);
    const q2 = (await history.listReadings({ query: "CLAUSULA" })).map((r) => r.id);
    const q3 = (await history.listReadings({ query: "inexistente" })).length;
    const one = await history.getReading(id1);
    await history.deleteReading(id2);
    const afterDelete = (await history.listReadings()).map((r) => r.id);
    const exp = JSON.parse(await (await history.exportHistory()).text());
    // limite de 500
    await history.clearHistory();
    const t0 = performance.now();
    for (let i = 0; i < 510; i++) await history.addReading({ source: "image", title: `n${i}`, text: `leitura ${i}` });
    const addMs = performance.now() - t0;
    const count = await history.countReadings();
    const newest = (await history.listReadings({ limit: 1 }))[0].title;
    const page2 = (await history.listReadings({ limit: 3, offset: 3 })).map((r) => r.title);
    const titles = (await history.listReadings({ limit: 1000 })).map((r) => r.title);
    const oldestQuery = titles.filter((t) => /^n[0-9]$/.test(t));
    const hasN10 = titles.includes("n10");
    await history.clearHistory();
    return {
      ids: [id1, id2],
      allOrder: all.map((r) => r.id),
      firstHasThumbUrl: typeof all.find((r) => r.id === id1).thumbnailUrl === "string",
      noSearchField: !("search" in all[0]),
      q1,
      q2,
      q3,
      one: { title: one.title, conf: one.confidence, thumbType: one.thumbnail?.type, source: one.source },
      afterDelete,
      exp: { app: exp.app, n: exp.readings.length, keys: Object.keys(exp.readings[0]) },
      count,
      newest,
      page2,
      oldestQuery,
      hasN10,
      addMsPerItem: +(addMs / 510).toFixed(2),
      finalCount: await history.countReadings(),
    };
  },
  async offlineOcr() {
    await offline.remove("ocr");
    const before = await offline.status();
    const events = [];
    const t0 = performance.now();
    const st = await offline.download("ocr", { onProgress: (p) => events.push(p) });
    const ms = performance.now() - t0;
    const after = await offline.status();
    // download de novo não baixa nada
    const ev2 = [];
    await offline.download("ocr", { onProgress: (p) => ev2.push(p) });
    // cancelamento
    await offline.remove("ocr");
    const ac = new AbortController();
    let abortErr = null;
    try {
      await offline.download("ocr", {
        signal: ac.signal,
        onProgress: (p) => {
          if (p.loaded > 1e6) ac.abort();
        },
      });
    } catch (e) {
      abortErr = e.name;
    }
    const partial = await offline.status();
    await offline.download("ocr");
    const monotonic = events.every((e, i) => i === 0 || e.loaded >= events[i - 1].loaded);
    return {
      before: before.ocr,
      ms: Math.round(ms),
      events: events.length,
      first: events[0],
      last: events.at(-1),
      monotonic,
      st,
      after: { ocr: after.ocr, usage: after.usage, quota: after.quota, persisted: after.persisted },
      redownloadEvents: ev2.length,
      redownloadLast: ev2.at(-1),
      abortErr,
      partial: partial.ocr,
      persist: await offline.requestPersist(),
    };
  },
  async share() {
    // Simula o que o service worker grava (mesmo formato descrito em web/js/io/share.js).
    const cache = await caches.open(SHARE_CACHE);
    const files = [
      new File(["%PDF-1.4"], "Relatório final (1).pdf", { type: "application/pdf" }),
      new File([new Uint8Array([0xff, 0xd8, 0xff])], "foto ção#?.jpg", { type: "image/jpeg" }),
    ];
    // grava fora de ordem para testar a ordenação
    for (const n of [1, 0]) {
      const f = files[n];
      await cache.put(
        new URL(`./__share__/${n}-${encodeURIComponent(f.name)}`, location.href).href,
        new Response(f, { headers: { "Content-Type": f.type, "X-Filename": encodeURIComponent(f.name) } }),
      );
    }
    const got = await takeSharedFiles();
    const again = await takeSharedFiles();
    return {
      got: await Promise.all(got.map(async (f) => ({ name: f.name, type: f.type, size: f.size, isFile: f instanceof File }))),
      again: again.length,
      cacheGone: !(await caches.has(SHARE_CACHE)),
    };
  },
};
window.lab = lab;
window.labReady = true;
