// PDF: texto embutido e PDF só com imagem (OCR). Módulo js/io/pdf.js e interface (aba PDF).
import { expect, imagePdf, openApp, test, textImage, textPdf, wordRecall } from "./helpers.js";

const LINES = ["Relatório de ação social", "Atenção: reunião às três horas."];

async function readPdfInPage(page, pdf) {
  return page.evaluate(async (b64) => {
    const base = document.baseURI;
    const { openPdf } = await import(new URL("./js/io/pdf.js", base).href);
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const doc = await openPdf(new Blob([bytes], { type: "application/pdf" }));
    const out = { pages: doc.pages, items: [] };
    for await (const p of doc.iterate({})) {
      const item = { index: p.index, number: p.number, text: p.text ?? null, hasImage: !!p.image, ocr: null };
      if (p.image) {
        const { readImage } = await import(new URL("./js/ocr/pipeline.js", base).href);
        const { DEFAULT_PREFS } = await import(new URL("./js/core/prefs.js", base).href);
        item.ocr = (await readImage(p.image, { prefs: DEFAULT_PREFS })).text;
      }
      out.items.push(item);
    }
    await doc.close();
    return out;
  }, pdf.toString("base64"));
}

test.describe("pdf (módulo)", () => {
  test.skip(({ browserName, isMobile }) => browserName === "chromium" && isMobile, "Pixel: mesmo motor do desktop");

  test("PDF com texto embutido: extrai sem OCR", async ({ page }) => {
    await openApp(page);
    const r = await readPdfInPage(page, textPdf(LINES));
    expect(r.pages).toBe(1);
    expect(r.items).toHaveLength(1);
    expect(r.items[0].number).toBe(1);
    expect(r.items[0].hasImage).toBeFalsy();
    expect(r.items[0].text).toContain("Relatório de ação social");
    expect(r.items[0].text).toContain("reunião às três");
  });

  test("PDF só com imagem: renderiza e faz OCR", async ({ page }) => {
    await openApp(page);
    const jpeg = await textImage(page, LINES, { type: "image/jpeg", font: "56px Arial, sans-serif" });
    const r = await readPdfInPage(page, imagePdf(jpeg));
    expect(r.pages).toBe(1);
    expect(r.items[0].hasImage).toBeTruthy();
    expect(wordRecall(LINES.join(" "), r.items[0].ocr)).toBeGreaterThanOrEqual(0.75);
  });

  test("PDF corrompido: erro com mensagem em português", async ({ page }) => {
    await openApp(page);
    const msg = await page.evaluate(async () => {
      const { openPdf } = await import(new URL("./js/io/pdf.js", document.baseURI).href);
      try {
        const doc = await openPdf(new Blob([new TextEncoder().encode("%PDF-1.4\nlixo")], { type: "application/pdf" }));
        for await (const _ of doc.iterate({})) void _;
        return "sem erro";
      } catch (e) {
        return e.message;
      }
    });
    expect(msg).not.toBe("sem erro");
    expect(msg).toMatch(/PDF|arquivo|corromp|inválid|ler/i);
  });
});
