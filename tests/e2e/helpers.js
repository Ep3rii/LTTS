// Utilitários dos testes E2E do LTTS.
//
// `test` (exportado aqui) já vem com uma verificação automática em TODOS os testes:
//   - nenhuma requisição a outro host (só 127.0.0.1:8090, data: e blob:);
//   - nenhum erro de página (pageerror) nem console.error — exceto os listados em
//     `test.use({ allowConsoleErrors: [/regex/] })`.
import { test as base, expect } from "@playwright/test";

export { expect };

// Hosts a ignorar na verificação de requisições externas — só para ruído do AMBIENTE local
// (ex.: antivírus que injeta scripts no navegador). Ex.: LTTS_E2E_IGNORE_HOSTS=antivirus.example.com
const IGNORE_HOSTS = (process.env.LTTS_E2E_IGNORE_HOSTS || "").split(",").map((h) => h.trim()).filter(Boolean);
const ignoredHost = (host) => IGNORE_HOSTS.some((h) => host === h || host.endsWith("." + h));

export const test = base.extend({
  allowConsoleErrors: [[], { option: true }],
  guard: [
    async ({ context, baseURL, allowConsoleErrors: allowed, browserName }, use, testInfo) => {
      const origin = new URL(baseURL).origin;
      // WebKit: quando a página navega com uma operação de Cache API em andamento (ex.: o
      // download automático dos dados do OCR no 1º acesso), o próprio navegador relata
      // "Cache API operation failed: Context is stopped" — o documento já foi descartado e o
      // tratamento de erro (que existe) nunca chega a rodar. Não é visível ao usuário.
      // Idem para carregamentos do PRÓPRIO servidor cancelados pela navegação: o WebKit os
      // relata como "<url> due to access control checks." (só 127.0.0.1 — CORS real com outro
      // host continuaria falhando, e requisições externas já são barradas acima).
      const webkitNavNoise = [/^Context is stopped$/, /127\.0\.0\.1:\d+\/\S* due to access control checks\.$/];
      const allowConsoleErrors = browserName === "webkit" ? [...allowed, ...webkitNavNoise] : allowed;
      const external = [];
      const consoleErrors = [];
      context.on("request", (req) => {
        const u = req.url();
        if (u.startsWith("data:") || u.startsWith("blob:")) return;
        const url = new URL(u);
        if (url.origin !== origin && !ignoredHost(url.hostname)) external.push(`${req.method()} ${u}`);
      });
      const watchPage = (page) => {
        page.on("pageerror", (e) => {
          if (allowConsoleErrors.some((re) => re.test(e.message))) return;
          consoleErrors.push(`pageerror: ${e.message}`);
        });
        page.on("console", (msg) => {
          if (msg.type() !== "error") return;
          const text = msg.text();
          if (allowConsoleErrors.some((re) => re.test(text))) return;
          const loc = msg.location()?.url || "";
          if (loc && /^https?:/.test(loc) && ignoredHost(new URL(loc).hostname)) return;
          consoleErrors.push(`console.error: ${text}`);
        });
      };
      context.pages().forEach(watchPage);
      context.on("page", watchPage);
      await use({ external, consoleErrors });
      if (testInfo.status === testInfo.expectedStatus) {
        expect(external, "requisições a outros hosts").toEqual([]);
        expect(consoleErrors, "erros no console").toEqual([]);
      }
    },
    { auto: true },
  ],
});

/** Abre o app e espera o módulo principal carregar. */
export async function openApp(page, query = "") {
  await page.goto(`./${query}`);
  await page.waitForLoadState("load");
}

/** Espera o service worker ativo controlar a página (recarrega uma vez se preciso). */
export async function waitForServiceWorker(page) {
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  if (!(await page.evaluate(() => !!navigator.serviceWorker.controller))) {
    await page.reload();
    await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 30_000 });
  }
}

/**
 * Desenha linhas de texto preto sobre branco num <canvas> da página e devolve o PNG.
 * @returns {Promise<Buffer>}
 */
export async function textImage(page, lines, { font = "48px Arial, Helvetica, sans-serif", width = 1400, lineHeight = 80, type = "image/png", rotate = 0 } = {}) {
  const dataUrl = await page.evaluate(
    ({ lines, font, width, lineHeight, type, rotate }) => {
      const c = document.createElement("canvas");
      c.width = width;
      c.height = lineHeight * (lines.length + 1);
      const g = c.getContext("2d");
      g.fillStyle = "#fff";
      g.fillRect(0, 0, c.width, c.height);
      g.translate(c.width / 2, c.height / 2);
      g.rotate((rotate * Math.PI) / 180);
      g.translate(-c.width / 2, -c.height / 2);
      g.fillStyle = "#111";
      g.font = font;
      g.textBaseline = "middle";
      lines.forEach((t, i) => g.fillText(t, 40, lineHeight * (i + 1)));
      return c.toDataURL(type, 0.92);
    },
    { lines, font, width, lineHeight, type, rotate },
  );
  return Buffer.from(dataUrl.split(",")[1], "base64");
}

/** Tamanho (w, h) de um JPEG (procura o marcador SOF). */
function jpegSize(buf) {
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xc3) return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
    i += 2 + len;
  }
  return null;
}

/** Monta um PDF mínimo (objetos em sequência + xref). */
function buildPdf(objects) {
  const parts = [Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n", "latin1")];
  const offsets = [];
  let pos = parts[0].length;
  objects.forEach((obj, i) => {
    offsets.push(pos);
    const head = Buffer.from(`${i + 1} 0 obj\n`, "latin1");
    const body = Buffer.isBuffer(obj) ? obj : Buffer.from(obj, "latin1");
    const tail = Buffer.from("\nendobj\n", "latin1");
    parts.push(head, body, tail);
    pos += head.length + body.length + tail.length;
  });
  const xref =
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${pos}\n%%EOF\n`;
  parts.push(Buffer.from(xref, "latin1"));
  return Buffer.concat(parts);
}

const pdfString = (s) => `(${s.replace(/[\\()]/g, (c) => `\\${c}`)})`;

/** PDF de 1 página A4 com texto embutido (Helvetica, WinAnsi: aceita acentos do português). */
export function textPdf(lines) {
  const content = ["BT", "/F1 18 Tf", "24 TL", "72 760 Td", ...lines.map((l, i) => `${i ? "T* " : ""}${pdfString(l)} Tj`), "ET"].join("\n");
  const stream = Buffer.from(content, "latin1");
  return buildPdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    Buffer.concat([Buffer.from(`<< /Length ${stream.length} >>\nstream\n`, "latin1"), stream, Buffer.from("\nendstream", "latin1")]),
  ]);
}

/** PDF de 1 página só com uma imagem JPEG (sem texto: obriga o OCR). */
export function imagePdf(jpeg) {
  const size = jpegSize(jpeg);
  if (!size) throw new Error("JPEG inválido");
  const W = 595;
  const H = Math.round((595 * size.h) / size.w);
  const content = Buffer.from(`q ${W} 0 0 ${H} 0 0 cm /Im1 Do Q`, "latin1");
  return buildPdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /XObject << /Im1 4 0 R >> >> /Contents 5 0 R >>`,
    Buffer.concat([
      Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${size.w} /Height ${size.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`, "latin1"),
      jpeg,
      Buffer.from("\nendstream", "latin1"),
    ]),
    Buffer.concat([Buffer.from(`<< /Length ${content.length} >>\nstream\n`, "latin1"), content, Buffer.from("\nendstream", "latin1")]),
  ]);
}

/** Texto em minúsculas, sem acentos/pontuação extra — para comparar saídas de OCR. */
export function norm(s) {
  return String(s)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Fração das palavras esperadas que aparecem no texto (comparação sem acento). */
export function wordRecall(expected, actual) {
  const want = norm(expected).split(" ").filter(Boolean);
  const got = new Set(norm(actual).split(" "));
  return want.filter((w) => got.has(w)).length / want.length;
}
