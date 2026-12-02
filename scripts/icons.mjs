// Gera os ícones PNG (e favicon.ico) a partir de web/icons/icon.svg usando um navegador headless.
// Uso: npm run icons
//   - Por padrão usa o Microsoft Edge instalado (channel "msedge").
//   - LTTS_ICONS_CHANNEL=chromium (ou vazio) usa o Chromium do Playwright (npx playwright install chromium).
// Saídas (commitadas):
//   icon-192.png, icon-512.png      — ícone normal ("any"), cantos arredondados transparentes
//   maskable-512.png                — "maskable": fundo sólido até a borda e desenho dentro da
//                                     zona segura (círculo de raio 40% => conteúdo em 72% do lado)
//   apple-touch-icon.png (180)      — fundo sólido, sem transparência (o iOS arredonda sozinho)
//   ../favicon.ico                  — ICO com PNGs 16/32/48 embutidos
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ICONS = join(ROOT, "web", "icons");
const BG = "#1d4ed8"; // mesma cor do fundo do SVG e do theme_color do manifest

const svg = readFileSync(join(ICONS, "icon.svg"), "utf8");
const svgUrl = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;

const channel = process.env.LTTS_ICONS_CHANNEL ?? "msedge";
const browser = await chromium.launch(channel && channel !== "chromium" ? { channel } : {});
const page = await browser.newPage({ deviceScaleFactor: 1 });

/**
 * Renderiza o SVG num quadrado `size`×`size`.
 * @param {number} size lado em px
 * @param {{ background?: string|null, scale?: number }} opts
 *   background: cor de fundo até a borda (null = transparente); scale: fração do lado ocupada pelo SVG
 */
async function render(size, { background = null, scale = 1 } = {}) {
  const inner = Math.round(size * scale);
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<!doctype html><html><body style="margin:0">
    <div id="c" style="width:${size}px;height:${size}px;display:grid;place-items:center;
      background:${background ?? "transparent"}">
      <img id="i" src="${svgUrl}" width="${inner}" height="${inner}" style="display:block">
    </div></body></html>`);
  await page.waitForFunction(() => document.getElementById("i").complete);
  return page.locator("#c").screenshot({ omitBackground: background === null, type: "png" });
}

function write(name, buf) {
  writeFileSync(join(ICONS, name), buf);
  console.log(`gerado  web/icons/${name} (${buf.length} bytes)`);
}

write("icon-192.png", await render(192));
write("icon-512.png", await render(512));
// Zona segura do maskable: círculo central com raio de 40% do lado. Um quadrado com cantos
// arredondados ocupa o fundo; o desenho (página + ondas) a 86% do lado fica a ≤ 39% do centro.
write("maskable-512.png", await render(512, { background: BG, scale: 0.86 }));
write("apple-touch-icon.png", await render(180, { background: BG, scale: 0.86 }));

// favicon.ico: cabeçalho ICONDIR + entradas apontando para PNGs (suportado desde o Windows Vista)
const pngs = [];
for (const s of [16, 32, 48]) pngs.push({ size: s, data: await render(s) });
const header = Buffer.alloc(6 + 16 * pngs.length);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2); // tipo: ícone
header.writeUInt16LE(pngs.length, 4);
let offset = header.length;
pngs.forEach(({ size, data }, i) => {
  const e = 6 + 16 * i;
  header.writeUInt8(size % 256, e);
  header.writeUInt8(size % 256, e + 1);
  header.writeUInt8(0, e + 2); // paleta
  header.writeUInt8(0, e + 3);
  header.writeUInt16LE(1, e + 4); // planos
  header.writeUInt16LE(32, e + 6); // bpp
  header.writeUInt32LE(data.length, e + 8);
  header.writeUInt32LE(offset, e + 12);
  offset += data.length;
});
const ico = Buffer.concat([header, ...pngs.map((p) => p.data)]);
writeFileSync(join(ROOT, "web", "favicon.ico"), ico);
console.log(`gerado  web/favicon.ico (${ico.length} bytes)`);

await browser.close();
