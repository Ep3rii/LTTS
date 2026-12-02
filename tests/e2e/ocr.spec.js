// OCR de imagens: módulo (js/ocr/pipeline.js) e interface (aba Imagens, 1 imagem e lote).
import { expect, openApp, test, textImage, wordRecall } from "./helpers.js";

const LINES = ["Olá mundo, leitura de ação.", "Atenção: o médico pôs açúcar no café."];

/** Roda readImage() na página com o PNG dado. */
async function readInPage(page, png, prefsPatch = {}) {
  return page.evaluate(
    async ({ b64, prefsPatch }) => {
      const base = document.baseURI;
      const { readImage } = await import(new URL("./js/ocr/pipeline.js", base).href);
      const { DEFAULT_PREFS } = await import(new URL("./js/core/prefs.js", base).href);
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const blob = new Blob([bytes], { type: "image/png" });
      const r = await readImage(blob, { prefs: { ...DEFAULT_PREFS, ...prefsPatch } });
      return {
        text: r.text,
        textType: r.textType,
        confidence: r.confidence,
        passes: r.passes,
        hasPreview: r.preview instanceof Blob,
      };
    },
    { b64: png.toString("base64"), prefsPatch },
  );
}

test.describe("pipeline de OCR (módulo)", () => {
  test.skip(({ browserName, isMobile }) => browserName === "chromium" && isMobile, "Pixel: mesmo motor do desktop");

  test("lê texto com acentos de imagem gerada", async ({ page }) => {
    await openApp(page);
    const png = await textImage(page, LINES);
    const r = await readInPage(page, png, { quality: "balanced" });
    expect(wordRecall(LINES.join(" "), r.text)).toBeGreaterThanOrEqual(0.85);
    expect(r.text).toContain("ação");
    expect(r.text).toMatch(/Aten[çc][ãa]o/);
    expect(r.textType).toBe("paragraph");
    expect(r.confidence).toBeGreaterThan(60);
    expect(r.passes).toBeGreaterThanOrEqual(1);
    expect(r.hasPreview).toBeTruthy();
  });

  test("imagem inclinada (deskew) em qualidade máxima", async ({ page }) => {
    await openApp(page);
    const png = await textImage(page, LINES, { rotate: 4 });
    const r = await readInPage(page, png, { quality: "max" });
    expect(wordRecall(LINES.join(" "), r.text)).toBeGreaterThanOrEqual(0.7);
  });
});
