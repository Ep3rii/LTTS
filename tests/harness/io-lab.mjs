// Verificação real de E/S no navegador: node tests/harness/io-lab.mjs
import { checker, launch, startServer } from "./_server.mjs";

const server = await startServer(Number(process.env.PORT || 8092));
const browser = await launch();
const page = await browser.newPage();
const errors = [];
page.on("console", (m) => {
  if (m.type() === "error") errors.push(`${m.text()} @ ${m.location()?.url}`);
});
page.on("pageerror", (e) => errors.push(String(e)));
const ok = checker();
const run = async (name) => {
  const r = await page.evaluate((n) => window.lab[n](), name);
  console.log(`--- ${name}: ${JSON.stringify(r)}`);
  return r;
};
try {
  await page.goto(server.base + "__test__/io-lab.html");
  await page.waitForFunction(() => window.labReady);

  const pdf = await run("pdfMixed");
  ok(pdf.pages === 3, "PDF: 3 páginas");
  ok(pdf.events[0].text?.includes("ação, café") && !pdf.events[0].image, "PDF pág. 1: texto embutido com acentos");
  ok(!pdf.events[1].text && pdf.events[1].image?.w > 1000, "PDF pág. 2 (só imagem): ImageBitmap para OCR");
  const big = pdf.events[2].image;
  ok(big && big.w * big.h <= 16e6 && big.w * big.h > 15e6, `PDF pág. 3 enorme limitada a 16 MP (${big?.w}x${big?.h})`);
  ok(pdf.forced.join() === "image,image,image", "PDF forceOcr: todas como imagem");

  const ab = await run("pdfAbort");
  ok(ab.error === "AbortError" && ab.seen.length === 1, "PDF: cancelável por AbortSignal");
  const bad = await run("pdfCorrupt");
  ok(bad.every((m) => /corrompido|não é um PDF/.test(m)), "PDF corrompido: mensagem pt-BR");

  const ex = await run("imageExif");
  ok(ex.w === 20 && ex.h === 40, "loadImage: EXIF orientação 6 gira (40x20 -> 20x40)");
  ok(ex.top[0] > 200 && ex.top[2] < 60 && ex.bottom[2] > 200, "loadImage: conteúdo girado no sentido certo");
  ok(ex.plain[0] === 40 && ex.plain[1] === 20, "loadImage: orientação 1 inalterada");
  const im = await run("imageMisc");
  ok(im.small[0] === 3000 && im.small[1] === 750 && im.sameRef, "downscale 4000x1000 -> 3000x750; não mexe se couber");
  ok(im.pngType === "image/png" && im.thumb.type === "image/jpeg" && im.thumb.size <= 30 * 1024, "toBlob/makeThumbnail");
  ok(im.isPdfByName && !im.isPdfNo && im.detect && !im.detectNo, "isPdf/detectPdf");
  ok(/Não foi possível abrir/.test(im.bad || ""), "imagem inválida: mensagem pt-BR");

  const h = await run("historyCrud");
  ok(h.allOrder.join() === `${h.ids[1]},${h.ids[0]}`, "histórico: mais recentes primeiro");
  ok(h.firstHasThumbUrl && h.noSearchField && h.one.thumbType === "image/jpeg", "histórico: miniatura como Blob/URL");
  ok(h.q1.join() === `${h.ids[0]}` && h.q2.join() === `${h.ids[1]}` && h.q3 === 0, "histórico: busca sem acento/caixa");
  ok(h.afterDelete.join() === `${h.ids[0]}`, "histórico: apagar");
  ok(h.exp.app === "LTTS" && h.exp.n === 1, "histórico: export JSON");
  ok(h.count === 500 && h.newest === "n509" && h.page2.join() === "n506,n505,n504", "histórico: limite 500 + paginação");
  ok(h.oldestQuery.length === 0 && h.hasN10, "histórico: as 10 mais antigas (n0..n9) foram apagadas");
  ok(h.finalCount === 0, "histórico: limpar tudo");

  const off = await run("offlineOcr");
  ok(!off.before.cached && off.st.cached && off.after.ocr.cached, "offline: download('ocr') -> cached");
  ok(off.last.loaded === off.last.total && off.after.ocr.bytes === off.last.loaded && off.monotonic, `offline: progresso por bytes (${off.events} eventos, ${off.last.loaded} bytes)`);
  ok(off.redownloadLast.loaded === off.last.loaded && off.redownloadEvents === 1, "offline: 2º download não baixa de novo");
  ok(off.abortErr === "AbortError" && !off.partial.cached, "offline: cancelável");

  const sh = await run("share");
  ok(
    sh.got.length === 2 &&
      sh.got[0].name === "Relatório final (1).pdf" &&
      sh.got[0].type === "application/pdf" &&
      sh.got[1].name === "foto ção#?.jpg" &&
      sh.got[1].type === "image/jpeg" &&
      sh.got[1].size === 3,
    "share: File[] na ordem, nome e tipo corretos",
  );
  ok(sh.again === 0 && sh.cacheGone, "share: apaga o cache após ler");
  ok(errors.length === 0, `sem erros de console ${errors.length ? JSON.stringify(errors) : ""}`);
} finally {
  await browser.close();
  server.close();
}
