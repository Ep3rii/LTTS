// Fluxos da interface, usando os ids reais de web/index.html:
//   abas: #tab-camera #tab-images #tab-pdf #tab-history (role=tab)
//   imagens: #file-input (input file, multiple), #batch, #batch-list > li.batch-row[data-state]
//   pdf: #pdf-input, #pdf-force-ocr, #pdf-progress-label
//   resultado: #result-panel[data-busy], #result-text (textarea), #result-status, #compare
//   histórico: #history-search, #history-list > li.history-item, #history-empty
//   câmera: #camera-start, #video, #capture-btn, #camera-state[data-state]
//   body.ready quando a interface terminou de iniciar.
import { expect, imagePdf, test, textImage, textPdf, waitForServiceWorker, wordRecall } from "./helpers.js";

const OCR_TIMEOUT = 90_000;
const LINES = ["Olá mundo, leitura de ação.", "Atenção: o médico pôs açúcar no café."];

async function open(page, query = "") {
  await page.goto(`./${query}`);
  await expect(page.locator("body.ready")).toHaveCount(1);
}

async function waitResult(page) {
  await expect(page.locator("#result-panel")).toHaveAttribute("data-busy", "false", { timeout: OCR_TIMEOUT });
  await expect(page.locator("#result-text")).not.toHaveValue("", { timeout: OCR_TIMEOUT });
  return page.locator("#result-text").inputValue();
}

test("abas e atalhos ?tab= do manifest", async ({ page }) => {
  for (const tab of ["camera", "images", "pdf", "history"]) {
    await open(page, `?tab=${tab}`);
    await expect(page.locator(`#tab-${tab}`)).toHaveAttribute("aria-selected", "true");
    await expect(page.locator(`#panel-${tab}`)).toBeVisible();
  }
  await page.getByRole("tab", { name: "PDF" }).click();
  await expect(page.locator("#panel-pdf")).toBeVisible();
  await expect(page.locator("#panel-images")).toBeHidden();
});

test.describe("leitura pela interface", () => {
  test("imagem única: texto com acentos, prévia e histórico com busca", async ({ page }) => {
    await open(page, "?tab=images");
    const png = await textImage(page, LINES);
    await page.locator("#file-input").setInputFiles({ name: "placa.png", mimeType: "image/png", buffer: png });
    const text = await waitResult(page);
    expect(wordRecall(LINES.join(" "), text)).toBeGreaterThanOrEqual(0.85);
    expect(text).toContain("ação");
    await expect(page.locator("#compare")).toBeVisible();
    await expect(page.locator("#result-status")).toContainText(/lido/i);

    // histórico (salvar histórico é o padrão)
    await page.locator("#tab-history").click();
    const items = page.locator("#history-list > li");
    await expect(items.first()).toBeVisible();
    await expect(items.first()).toContainText("placa.png");
    await page.locator("#history-search").fill("acucar"); // sem acento encontra "açúcar"
    await expect(items).toHaveCount(1);
    await page.locator("#history-search").fill("palavra-que-nao-existe");
    await expect(items).toHaveCount(0);
    await expect(page.locator("#history-empty")).toBeVisible();
  });

  test("lote de imagens: progresso por item e texto combinado", async ({ page }) => {
    await open(page, "?tab=images");
    const a = await textImage(page, ["Primeira página do lote"]);
    const b = await textImage(page, ["Segunda imagem com ação"]);
    await page.locator("#file-input").setInputFiles([
      { name: "a.png", mimeType: "image/png", buffer: a },
      { name: "b.png", mimeType: "image/png", buffer: b },
    ]);
    await expect(page.locator("#batch")).toBeVisible();
    const rows = page.locator("#batch-list > li");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toHaveAttribute("data-state", "done", { timeout: OCR_TIMEOUT });
    await expect(rows.nth(1)).toHaveAttribute("data-state", "done", { timeout: OCR_TIMEOUT });
    const text = await waitResult(page);
    expect(wordRecall("Primeira página do lote Segunda imagem com ação", text)).toBeGreaterThanOrEqual(0.8);
  });

  test("PDF com texto embutido", async ({ page }) => {
    await open(page, "?tab=pdf");
    await page
      .locator("#pdf-input")
      .setInputFiles({ name: "relatorio.pdf", mimeType: "application/pdf", buffer: textPdf(["Relatório de ação social", "Atenção: reunião às três horas."]) });
    const text = await waitResult(page);
    expect(text).toContain("Relatório de ação social");
    expect(text).toContain("reunião às três");
    await expect(page.locator("#pdf-progress-label")).toContainText(/1 página lida/);
  });

  test("PDF só com imagem passa pelo OCR", async ({ page, browserName, isMobile }) => {
    test.skip(browserName === "chromium" && isMobile, "Pixel: mesmo motor do desktop");
    await open(page, "?tab=pdf");
    const jpeg = await textImage(page, ["Relatório de ação social", "Atenção: reunião às três horas."], {
      type: "image/jpeg",
      font: "56px Arial, sans-serif",
    });
    await page.locator("#pdf-input").setInputFiles({ name: "scan.pdf", mimeType: "application/pdf", buffer: imagePdf(jpeg) });
    const text = await waitResult(page);
    expect(wordRecall("Relatório de ação social Atenção reunião às três horas", text)).toBeGreaterThanOrEqual(0.75);
  });
});

test.describe("câmera falsa (Chromium)", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "câmera falsa só no Chromium");

  test("liga a câmera e Capturar lê o quadro", async ({ page, context }) => {
    await context.grantPermissions(["camera"]).catch(() => {});
    await open(page, "?tab=camera");
    const start = page.locator("#camera-start");
    const capture = page.locator("#capture-btn");
    // com a permissão concedida o app pode ligar sozinho; senão, clica em "Ligar câmera"
    await expect(async () => {
      if ((await start.isVisible()) && (await start.isEnabled())) await start.click({ timeout: 1000 });
      await expect(capture).toBeEnabled({ timeout: 2000 });
    }).toPass({ timeout: 30_000 });
    await expect.poll(() => page.locator("#video").evaluate((v) => v.videoWidth), { timeout: 20_000 }).toBeGreaterThan(0);
    await expect(page.locator("#camera-state")).toHaveAttribute("data-state", "ready");
    await page.locator("#capture-btn").click();
    // o padrão de teste do Chromium não tem texto de verdade: basta concluir a leitura sem erro
    await expect(page.locator("#result-panel")).toHaveAttribute("data-busy", "false", { timeout: OCR_TIMEOUT });
    await expect(page.locator("#result-status")).not.toBeEmpty({ timeout: OCR_TIMEOUT });
    await expect(page.locator("#fatal")).toBeHidden();
    await page.locator("#camera-off").click();
    await expect(page.locator("#camera-state")).toHaveAttribute("data-state", "off");
  });
});

test.describe("compartilhar para o LTTS (Share Target)", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "Share Target só existe no Chromium/Android");

  test("POST multipart em ./share-target abre a imagem já lida", async ({ page }) => {
    await open(page);
    await waitForServiceWorker(page);
    const png = await textImage(page, ["Compartilhado com ação"]);
    // Simula o Android: navegação POST multipart para a action do share_target.
    await page.evaluate((b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const form = document.createElement("form");
      form.method = "POST";
      form.enctype = "multipart/form-data";
      form.action = "./share-target";
      const input = document.createElement("input");
      input.type = "file";
      input.name = "files";
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], "compartilhada.png", { type: "image/png" }));
      input.files = dt.files;
      form.append(input);
      document.body.append(form);
      form.submit();
    }, png.toString("base64"));
    await page.waitForURL(/\/LTTS\/(\?tab=share)?$/);
    await expect(page.locator("body.ready")).toHaveCount(1);
    await expect(page.locator("#tab-images")).toHaveAttribute("aria-selected", "true");
    const text = await waitResult(page);
    expect(wordRecall("Compartilhado com ação", text)).toBeGreaterThanOrEqual(0.66);
    // o cache de compartilhamento foi consumido
    expect(await page.evaluate(async () => (await (await caches.open("ltts-share")).keys()).length)).toBe(0);
  });
});
