// PWA: manifest, service worker, offline, share target, caches.
// Não depende da interface (só de index.html existir e carregar sem erros).
import { expect, openApp, test, waitForServiceWorker } from "./helpers.js";

async function ensureSw(page) {
  await openApp(page);
  // main.js registra o SW; registrar de novo com a mesma URL é idempotente e
  // deixa este teste independente da interface.
  await page.evaluate(() => navigator.serviceWorker.register("./sw.js", { scope: "./" }));
  await waitForServiceWorker(page);
}

test("manifest válido com ícones, share_target e shortcuts", async ({ page, request }) => {
  await openApp(page);
  const href = await page.locator('link[rel="manifest"]').getAttribute("href");
  expect(href).toMatch(/^(\.\/)?manifest\.webmanifest$/);
  const res = await request.get("./manifest.webmanifest");
  expect(res.ok()).toBeTruthy();
  const m = await res.json();
  expect(m).toMatchObject({
    name: "LTTS — Leitor de Texto",
    short_name: "LTTS",
    start_url: "./?source=pwa",
    scope: "./",
    id: "./",
    display: "standalone",
    lang: "pt-BR",
  });
  expect(m.share_target).toMatchObject({ action: "./share-target", method: "POST", enctype: "multipart/form-data" });
  expect(m.share_target.params.files[0].name).toBe("files");
  expect(m.share_target.params.files[0].accept).toEqual(expect.arrayContaining(["image/*", "application/pdf"]));
  expect(m.shortcuts.map((s) => s.url)).toEqual(["./?tab=camera", "./?tab=images", "./?tab=pdf", "./?tab=history"]);
  expect(m.icons.some((i) => i.purpose === "maskable")).toBeTruthy();
  for (const icon of m.icons) {
    const r = await request.get(`./${icon.src}`);
    expect(r.ok(), icon.src).toBeTruthy();
  }
  // apple-touch-icon e theme-color no HTML (iOS)
  await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveCount(1);
  await expect(page.locator('meta[name="theme-color"]').first()).toHaveAttribute("content", /.+/);
});

test("carrega sem erros e sem requisições externas", async ({ page }) => {
  await openApp(page);
  await expect(page).toHaveTitle(/LTTS/);
  await expect(page.locator("html")).toHaveAttribute("lang", "pt-BR");
  // dá tempo para os módulos e o 1º download (OCR) começarem — o guarda verifica tudo no fim
  await page.waitForTimeout(3000);
});

test.describe("offline", () => {
  // WebKit: uma operação de Cache API em andamento (o download automático do OCR) quando a
  // página é recarregada de propósito é relatada pelo próprio navegador como
  // "Cache API operation failed: Context is stopped" — o documento já foi descartado e o
  // tratamento (que existe) nunca roda. Não afeta o usuário; só este teste recarrega no meio.
  test.use({ allowConsoleErrors: [/^Context is stopped$/] });

  test("service worker registra e o app abre offline", async ({ page, context, browserName }) => {
    await ensureSw(page);
    // 1º acesso completo: o app baixa sozinho os dados do OCR (~20 MB) para o cache de modelos.
    await expect
      .poll(
        () =>
          page.evaluate(async () => {
            const offline = await import(new URL("./js/io/offline.js", document.baseURI).href);
            return (await offline.status()).ocr.cached;
          }),
        { timeout: 90_000, intervals: [1000] },
      )
      .toBe(true);
    const version = await page.evaluate(
      () =>
        new Promise((resolve) => {
          const ch = new MessageChannel();
          ch.port1.onmessage = (e) => resolve(e.data);
          navigator.serviceWorker.controller.postMessage({ type: "GET_VERSION" }, [ch.port2]);
        }),
    );
    expect(version).toEqual({ type: "VERSION", version: "__BUILD__" });
    const keys = await page.evaluate(() => caches.keys());
    expect(keys).toContain("ltts-shell-__BUILD__");
    const shell = await page.evaluate(async () => (await (await caches.open("ltts-shell-__BUILD__")).keys()).map((r) => r.url));
    expect(shell.some((u) => u.endsWith("/LTTS/index.html"))).toBeTruthy();
    expect(shell.some((u) => u.endsWith("/js/main.js"))).toBeTruthy();

    await context.setOffline(true);
    try {
      await page.reload();
      await expect(page).toHaveTitle(/LTTS/);
      expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBeTruthy();
      // atalho do ícone, offline
      await page.goto("./?tab=history");
      await expect(page).toHaveTitle(/LTTS/);
      // a interface montou (algum conteúdo visível além do <title>)
      await expect(page.locator("body")).not.toBeEmpty();
    } finally {
      await context.setOffline(false);
    }
    test.info().annotations.push({ type: "browser", description: browserName });
  });
});

test.describe("caches", () => {
  test.use({ allowConsoleErrors: [/404|Not Found/i] }); // os 404 abaixo são de propósito

  test("cache de modelos: cache-first, Range e nunca guarda erro", async ({ page }) => {
    await ensureSw(page);
    const r = await page.evaluate(async () => {
      const full = await fetch("./models/models-que-nao-existe.bin");
      const dict = await fetch("./models/dict/pt_br_50k.txt");
      const text = await dict.text();
      const models = await caches.open("ltts-models-v1");
      const cached = await models.match("./models/dict/pt_br_50k.txt");
      const missing = await models.match("./models/models-que-nao-existe.bin");
      const ranged = await fetch("./models/dict/pt_br_50k.txt", { headers: { Range: "bytes=0-9" } });
      const notFound = await fetch("./js/nao-existe.js");
      const shell = await caches.open("ltts-shell-__BUILD__");
      return {
        missingStatus: full.status,
        dictOk: dict.ok && text.length > 1000,
        cached: !!cached,
        missingCached: !!missing,
        rangeStatus: ranged.status,
        rangeLen: (await ranged.arrayBuffer()).byteLength,
        rangeHeader: ranged.headers.get("Content-Range"),
        notFoundStatus: notFound.status,
        notFoundCached: !!(await shell.match("./js/nao-existe.js")),
      };
    });
    expect(r).toMatchObject({
      missingStatus: 404,
      dictOk: true,
      cached: true,
      missingCached: false,
      rangeStatus: 206,
      rangeLen: 10,
      notFoundStatus: 404,
      notFoundCached: false,
    });
    expect(r.rangeHeader).toMatch(/^bytes 0-9\/\d+$/);
  });
});

test("share target: POST ./share-target guarda no cache 'ltts-share' e redireciona", async ({ page }) => {
  await ensureSw(page);
  const r = await page.evaluate(async () => {
    const png = await new Promise((res) => {
      const c = document.createElement("canvas");
      c.width = c.height = 8;
      c.toBlob(res, "image/png");
    });
    const fd = new FormData();
    fd.append("title", "t");
    fd.append("files", new File([png], "foto ação.png", { type: "image/png" }));
    fd.append("files", new File([new Uint8Array([37, 80, 68, 70, 45])], "doc.pdf", { type: "application/pdf" }));
    const res = await fetch("./share-target", { method: "POST", body: fd });
    const cache = await caches.open("ltts-share");
    const keys = await cache.keys();
    const entries = [];
    for (const k of keys) {
      const v = await cache.match(k);
      entries.push({
        key: new URL(k.url).pathname,
        type: v.headers.get("Content-Type"),
        name: decodeURIComponent(v.headers.get("X-Filename")),
        size: (await v.arrayBuffer()).byteLength,
      });
    }
    entries.sort((a, b) => a.key.localeCompare(b.key));
    return { url: res.url, entries, pngSize: png.size };
  });
  // (res.redirected fica false no Chromium quando o redirect vem do SW; a URL final basta)
  expect(new URL(r.url).search).toBe("?tab=share");
  expect(r.entries).toEqual([
    {
      key: `/LTTS/__share__/0-${encodeURIComponent("foto ação.png")}`,
      type: "image/png",
      name: "foto ação.png",
      size: r.pngSize,
    },
    { key: "/LTTS/__share__/1-doc.pdf", type: "application/pdf", name: "doc.pdf", size: 5 },
  ]);

  // io/share.js lê e apaga
  const taken = await page.evaluate(async () => {
    const { takeSharedFiles } = await import(new URL("./js/io/share.js", document.baseURI).href);
    const files = await takeSharedFiles();
    const left = (await (await caches.open("ltts-share")).keys()).length;
    return { files: files.map((f) => ({ name: f.name, type: f.type, size: f.size })), left };
  });
  expect(taken.files.map((f) => f.name).sort()).toEqual(["doc.pdf", "foto ação.png"]);
  expect(taken.files.find((f) => f.name === "doc.pdf")).toMatchObject({ type: "application/pdf", size: 5 });
  expect(taken.left).toBe(0);
});

test("nova versão: SW em espera só ativa com SKIP_WAITING", async ({ page }) => {
  await ensureSw(page);
  // O SW atual não chama skipWaiting() por conta própria.
  const raw = await (await page.request.get("./sw.js")).text();
  const src = raw.replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, ""); // sem comentários
  expect(src).toContain('const VERSION = "__BUILD__"');
  expect(src).toMatch(/SKIP_WAITING/);
  expect(src).not.toMatch(/addEventListener\("install"[\s\S]{0,400}skipWaiting\(\)/);
});
