// Benchmark de OCR em imagens adversas geradas em canvas (texto pt-BR conhecido).
// Usado por tests/harness/ocr-bench.mjs (Playwright) e pela página ocr-bench.html.
import { getOcrEngine } from "../js/ocr/engine.js";
import { readImage } from "../js/ocr/pipeline.js";
import { warmup } from "../js/ocr/preprocess.js";

// ---------------------------------------------------------------------------------------------
// textos de referência

const TEXTS = [
  "A educação é a base de uma sociedade justa. Não há ação mais importante do que ensinar " +
    "as crianças a ler, a pensar e a questionar. Cada página lida é uma porta que se abre para " +
    "o conhecimento, e a informação, quando compartilhada, transforma vidas.",
  "O médico explicou que a recuperação seria lenta, mas possível. Você precisa descansar, " +
    "beber água e evitar esforços até a próxima avaliação. Às vezes, a paciência é o melhor " +
    "remédio que existe; ainda assim, ninguém gosta de esperar.",
  "Na reunião de condomínio, discutiram a manutenção do elevador, a pintura da fachada e o " +
    "orçamento para o próximo ano. A síndica lembrou que as contas de água e luz subiram três " +
    "por cento, e pediu atenção à coleta seletiva de lixo.",
  "Ontem à noite, o céu estava limpo e as estrelas brilhavam sobre a cidade. João e Maria " +
    "caminharam até a praça, compraram pipoca e conversaram sobre música, cinema e viagens " +
    "que gostariam de fazer no próximo verão.",
];

// ---------------------------------------------------------------------------------------------
// utilidades

function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

function gauss(rand) {
  const u = Math.max(1e-9, rand());
  const v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function canvas(w, h) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

function wrap(ctx, text, maxWidth) {
  const lines = [];
  let cur = "";
  for (const w of text.split(/\s+/)) {
    const t = cur ? `${cur} ${w}` : w;
    if (ctx.measureText(t).width > maxWidth && cur) {
      lines.push(cur);
      cur = w;
    } else cur = t;
  }
  if (cur) lines.push(cur);
  return lines;
}

/** Desenha uma "página" com o texto. Devolve { canvas, truth }. */
function renderPage({
  text,
  width = 1100,
  fontSize = 30,
  font = "Georgia, 'Times New Roman', serif",
  fg = "#111",
  bg = "#fff",
  padding = 70,
  columns = 1,
  gap = 60,
  lineHeight = 1.5,
  minHeight = 0,
}) {
  const probe = canvas(10, 10).getContext("2d");
  probe.font = `${fontSize}px ${font}`;
  const colW = (width - 2 * padding - (columns - 1) * gap) / columns;
  const texts = columns === 1 ? [text] : splitColumns(text, columns);
  const cols = texts.map((t) => wrap(probe, t, colW));
  const rows = Math.max(...cols.map((c) => c.length));
  const height = Math.max(minHeight, Math.round(2 * padding + rows * fontSize * lineHeight));
  const c = canvas(width, height);
  const ctx = c.getContext("2d");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = fg;
  ctx.font = `${fontSize}px ${font}`;
  ctx.textBaseline = "top";
  cols.forEach((lines, ci) => {
    lines.forEach((line, li) => {
      ctx.fillText(line, padding + ci * (colW + gap), padding + li * fontSize * lineHeight);
    });
  });
  return { canvas: c, truth: cols.map((l) => l.join(" ")).join(" ") };
}

function splitColumns(text, n) {
  const words = text.split(/\s+/);
  const per = Math.ceil(words.length / n);
  const out = [];
  for (let i = 0; i < n; i++) out.push(words.slice(i * per, (i + 1) * per).join(" "));
  return out;
}

function pixels(c, fn) {
  const ctx = c.getContext("2d");
  const img = ctx.getImageData(0, 0, c.width, c.height);
  fn(img.data, c.width, c.height);
  ctx.putImageData(img, 0, 0);
  return c;
}

// homografia (4 pontos -> 4 pontos), resolve 8x8 por eliminação de Gauss
function homography(src, dst) {
  const A = [];
  const b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i];
    const [u, v] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }
  for (let i = 0; i < 8; i++) {
    let p = i;
    for (let r = i + 1; r < 8; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    [A[i], A[p]] = [A[p], A[i]];
    [b[i], b[p]] = [b[p], b[i]];
    for (let r = 0; r < 8; r++) {
      if (r === i) continue;
      const f = A[r][i] / A[i][i];
      for (let k = i; k < 8; k++) A[r][k] -= f * A[i][k];
      b[r] -= f * b[i];
    }
  }
  const h = b.map((v, i) => v / A[i][i]);
  return [...h, 1];
}

/** Coloca a página em perspectiva sobre um fundo escuro (foto de folha sobre a mesa). */
function perspectivePhoto(page, W, H, corners, seed = 7) {
  const out = canvas(W, H);
  const rand = rng(seed);
  const sctx = page.getContext("2d");
  const src = sctx.getImageData(0, 0, page.width, page.height).data;
  const pw = page.width;
  const ph = page.height;
  // mapeia destino -> origem
  const Hm = homography(corners, [
    [0, 0],
    [pw, 0],
    [pw, ph],
    [0, ph],
  ]);
  const ctx = out.getContext("2d");
  const img = ctx.createImageData(W, H);
  const d = img.data;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const w = Hm[6] * x + Hm[7] * y + 1;
      const sx = (Hm[0] * x + Hm[1] * y + Hm[2]) / w;
      const sy = (Hm[3] * x + Hm[4] * y + Hm[5]) / w;
      const o = (y * W + x) * 4;
      if (sx >= 0 && sy >= 0 && sx < pw - 1 && sy < ph - 1) {
        const x0 = Math.floor(sx);
        const y0 = Math.floor(sy);
        const fx = sx - x0;
        const fy = sy - y0;
        for (let c = 0; c < 3; c++) {
          const i00 = (y0 * pw + x0) * 4 + c;
          const v =
            src[i00] * (1 - fx) * (1 - fy) +
            src[i00 + 4] * fx * (1 - fy) +
            src[i00 + pw * 4] * (1 - fx) * fy +
            src[i00 + pw * 4 + 4] * fx * fy;
          d[o + c] = v * (0.82 + 0.18 * (1 - y / H)); // leve queda de luz
        }
      } else {
        const n = 40 + 25 * Math.sin(x / 37) * Math.cos(y / 53) + rand() * 20; // madeira escura
        d[o] = n + 18;
        d[o + 1] = n + 8;
        d[o + 2] = n;
      }
      d[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return out;
}

// ---------------------------------------------------------------------------------------------
// cenários

export const SCENARIOS = [
  {
    id: "limpo",
    label: "Limpo (controle)",
    make: () => renderPage({ text: TEXTS[0] }),
  },
  {
    id: "perspectiva",
    label: "Folha em perspectiva sobre fundo escuro",
    make: () => {
      const { canvas: page, truth } = renderPage({ text: TEXTS[1], width: 1000, fontSize: 30, minHeight: 800 });
      const photo = perspectivePhoto(page, 1500, 1150, [
        [260, 130],
        [1290, 210],
        [1380, 1010],
        [170, 960],
      ]);
      return { canvas: photo, truth };
    },
  },
  {
    id: "sombra",
    label: "Sombra em gradiente",
    make: () => {
      const r = renderPage({ text: TEXTS[2] });
      pixels(r.canvas, (d, w, h) => {
        for (let y = 0; y < h; y++)
          for (let x = 0; x < w; x++) {
            const t = Math.min(1, Math.max(0, (x / w) * 0.9 + (y / h) * 0.5 - 0.1));
            const k = 0.22 + 0.78 * t; // canto superior esquerdo bem escuro
            const o = (y * w + x) * 4;
            d[o] *= k;
            d[o + 1] *= k;
            d[o + 2] *= k * 0.95;
          }
      });
      return r;
    },
  },
  {
    id: "reflexo",
    label: "Reflexo / brilho",
    make: () => {
      const r = renderPage({ text: TEXTS[3], bg: "#e9e9e9", fg: "#222" });
      pixels(r.canvas, (d, w, h) => {
        const cx = w * 0.6;
        const cy = h * 0.45;
        const R = Math.min(w, h) * 0.45;
        for (let y = 0; y < h; y++)
          for (let x = 0; x < w; x++) {
            const dist = Math.hypot((x - cx) * 0.8, y - cy) / R;
            const a = Math.max(0, 1 - dist * dist) * 0.8; // até 80% de branco
            const o = (y * w + x) * 4;
            for (let c = 0; c < 3; c++) d[o + c] = d[o + c] * (1 - a) + 255 * a;
          }
      });
      return r;
    },
  },
  {
    id: "baixo-contraste",
    label: "Baixo contraste",
    make: () => renderPage({ text: TEXTS[0], fg: "#9c9c9c", bg: "#c4c4c4" }),
  },
  {
    id: "ruido",
    label: "Ruído forte",
    make: () => {
      const r = renderPage({ text: TEXTS[1] });
      const rand = rng(11);
      pixels(r.canvas, (d) => {
        for (let i = 0; i < d.length; i += 4) {
          const n = gauss(rand) * 55;
          for (let c = 0; c < 3; c++) d[i + c] = d[i + c] + n;
        }
      });
      return r;
    },
  },
  {
    id: "desfoque",
    label: "Desfoque leve",
    make: () => {
      const r = renderPage({ text: TEXTS[2], fontSize: 26 });
      const c = canvas(r.canvas.width, r.canvas.height);
      const ctx = c.getContext("2d");
      ctx.filter = "blur(2px)";
      ctx.drawImage(r.canvas, 0, 0);
      return { canvas: c, truth: r.truth };
    },
  },
  {
    id: "rotacao-8",
    label: "Rotação de 8°",
    make: () => {
      const r = renderPage({ text: TEXTS[3] });
      const a = (8 * Math.PI) / 180;
      const W = Math.round(r.canvas.width * Math.cos(a) + r.canvas.height * Math.sin(a));
      const H = Math.round(r.canvas.height * Math.cos(a) + r.canvas.width * Math.sin(a));
      const c = canvas(W, H);
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, W, H);
      ctx.translate(W / 2, H / 2);
      ctx.rotate(a);
      ctx.drawImage(r.canvas, -r.canvas.width / 2, -r.canvas.height / 2);
      return { canvas: c, truth: r.truth };
    },
  },
  {
    id: "branco-no-escuro",
    label: "Texto branco sobre fundo escuro",
    make: () => renderPage({ text: TEXTS[0], fg: "#f0f0f0", bg: "#1d2b3a", font: "Arial, sans-serif" }),
  },
  {
    id: "letra-pequena",
    label: "Letra pequena (≈11 px)",
    make: () => renderPage({ text: TEXTS[1] + " " + TEXTS[2], width: 520, fontSize: 11, padding: 20, font: "Arial, sans-serif" }),
  },
  {
    id: "papel-amarelado",
    label: "Papel amarelado com manchas",
    make: () => {
      const r = renderPage({ text: TEXTS[2], fg: "#4a3b2c", bg: "#e3d3a0" });
      const ctx = r.canvas.getContext("2d");
      const rand = rng(5);
      for (let i = 0; i < 14; i++) {
        const x = rand() * r.canvas.width;
        const y = rand() * r.canvas.height;
        const R = 40 + rand() * 120;
        const g = ctx.createRadialGradient(x, y, 0, x, y, R);
        g.addColorStop(0, "rgba(150,110,40,0.35)");
        g.addColorStop(1, "rgba(150,110,40,0)");
        ctx.fillStyle = g;
        ctx.fillRect(x - R, y - R, 2 * R, 2 * R);
      }
      return r;
    },
  },
  {
    id: "jpeg-ruim",
    label: "JPEG de baixa qualidade",
    jpeg: 0.12,
    make: () => renderPage({ text: TEXTS[3], fontSize: 20, width: 800, padding: 40, font: "Arial, sans-serif" }),
  },
  {
    id: "foto-combinada",
    label: "Foto realista: perspectiva + sombra + ruído + JPEG",
    jpeg: 0.5,
    make: () => {
      const { canvas: page, truth } = renderPage({ text: TEXTS[3], width: 1000, fontSize: 24, font: "Arial, sans-serif", minHeight: 820 });
      const photo = perspectivePhoto(page, 1400, 1100, [
        [210, 160],
        [1180, 110],
        [1250, 960],
        [140, 1000],
      ], 3);
      const rand = rng(21);
      pixels(photo, (d, w, h) => {
        for (let y = 0; y < h; y++)
          for (let x = 0; x < w; x++) {
            const k = 0.45 + 0.55 * Math.min(1, Math.max(0, (x + y * 0.4) / (w * 0.9)));
            const n = gauss(rand) * 12;
            const o = (y * w + x) * 4;
            for (let c = 0; c < 3; c++) d[o + c] = d[o + c] * k + n;
          }
      });
      return { canvas: photo, truth };
    },
  },
  {
    id: "duas-colunas",
    label: "Duas colunas",
    make: () => renderPage({ text: TEXTS[0] + " " + TEXTS[1], columns: 2, width: 1400, fontSize: 26 }),
  },
];

// ---------------------------------------------------------------------------------------------
// métricas

export function normalizeForCer(s) {
  return String(s ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

export function levenshtein(a, b) {
  const s = Array.from(a);
  const t = Array.from(b);
  let prev = new Uint32Array(t.length + 1);
  let cur = new Uint32Array(t.length + 1);
  for (let j = 0; j <= t.length; j++) prev[j] = j;
  for (let i = 1; i <= s.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= t.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1));
    }
    [prev, cur] = [cur, prev];
  }
  return prev[t.length];
}

export function cer(truth, text) {
  const a = normalizeForCer(truth);
  const b = normalizeForCer(text);
  return a.length ? levenshtein(a, b) / a.length : b.length ? 1 : 0;
}

// ---------------------------------------------------------------------------------------------

async function toBlob(c, type = "image/png", q) {
  return new Promise((res) => c.toBlob(res, type, q));
}

export async function makeImages(ids) {
  const list = ids?.length ? SCENARIOS.filter((s) => ids.includes(s.id)) : SCENARIOS;
  const out = [];
  for (const s of list) {
    const { canvas: c, truth } = s.make();
    const blob = s.jpeg ? await toBlob(c, "image/jpeg", s.jpeg) : await toBlob(c, "image/png");
    out.push({ id: s.id, label: s.label, truth, blob, width: c.width, height: c.height });
  }
  return out;
}

const MODES = {
  baseline: async (blob, engine) => {
    const r = await engine.recognize(blob);
    return { text: r.text, confidence: r.confidence, passes: 1, corrected: 0, lines: r.lines };
  },
  fast: (blob) => readImage(blob, { prefs: { quality: "fast" } }),
  balanced: (blob) => readImage(blob, { prefs: { quality: "balanced" } }),
  max: (blob) => readImage(blob, { prefs: { quality: "max" } }),
  "max-nodict": (blob) => readImage(blob, { prefs: { quality: "max", dictionary: false } }),
};

/** Roda o benchmark. Devolve { load, rows:[{ id, label, mode, cer, ms, confidence, passes, corrected, text, info }] } */
export async function runBench({ modes = ["baseline", "balanced", "max"], ids, log = () => {} } = {}) {
  const load = {};
  let t = performance.now();
  const engine = await getOcrEngine({ languages: "por+eng" });
  load.tesseractMs = Math.round(performance.now() - t);
  t = performance.now();
  await warmup("opencv");
  load.opencvMs = Math.round(performance.now() - t);
  t = performance.now();
  await warmup("dictionary");
  load.dictionaryMs = Math.round(performance.now() - t);
  // aquece o reconhecimento
  await engine.recognize(renderPage({ text: "Olá mundo", width: 300 }).canvas);

  const images = await makeImages(ids);
  const rows = [];
  for (const img of images) {
    for (const mode of modes) {
      const t0 = performance.now();
      const r = await MODES[mode](img.blob, engine);
      const ms = Math.round(performance.now() - t0);
      const row = {
        id: img.id,
        label: img.label,
        mode,
        cer: cer(img.truth, r.text),
        ms,
        confidence: Math.round(r.confidence * 10) / 10,
        passes: r.passes,
        corrected: r.corrected,
        text: r.text,
        truth: img.truth,
        info: r.info ? { ...r.info, quad: undefined } : undefined,
        lines: (r.lines || []).map((l) => ({
          text: l.text,
          confidence: Math.round(l.confidence),
          words: (l.words || []).map((w) => `${w.text}:${Math.round(w.confidence)}${w.corrected ? "*" : ""}`).join(" "),
        })),
      };
      rows.push(row);
      log(`${img.id.padEnd(18)} ${mode.padEnd(10)} CER ${(row.cer * 100).toFixed(1).padStart(5)}%  ${String(ms).padStart(6)} ms`);
    }
  }
  return { load, rows };
}

/** Preview de um cenário (para a página). */
export async function scenarioPreview(id) {
  const [img] = await makeImages([id]);
  return img;
}
