/* Worker clássico de pré-processamento para OCR (OpenCV.js) + corretor por dicionário.
 *
 * Mensagens recebidas:
 *   { id, type: "preprocess", image: ImageBitmap|ImageData, options: { pageDetection, variants, maxSide } }
 *   { id, type: "correct", lines, threshold }      -> corrige palavras de baixa confiança (pt-BR)
 *   { id, type: "warmup", what: "opencv"|"dictionary" }
 * Respostas: { id, ok: true, result } | { id, ok: false, error }
 *
 * O OpenCV (13 MB) só é carregado na 1ª mensagem "preprocess"; o dicionário na 1ª "correct".
 */
"use strict";

const OPENCV_URL = new URL("../../vendor/opencv/opencv.js", self.location.href).href;
const DICT_URL = new URL("../../models/dict/pt_br_50k.txt", self.location.href).href;
const DICTIONARY_MODULE = new URL("../core/dictionary.js", self.location.href).href;

let cvPromise = null;
let cv = null;

function loadOpenCv() {
  if (!cvPromise) {
    cvPromise = (async () => {
      self.importScripts(OPENCV_URL);
      // A build @techstark 5.x define self.cv como Promise (fábrica Emscripten MODULARIZE)
      // que resolve para o módulo; builds antigas usam cv.onRuntimeInitialized.
      let mod = self.cv;
      if (mod && typeof mod.then === "function") {
        mod = await new Promise((resolve, reject) => {
          mod.then((m) => {
            // evita "thenable" recursivo
            if (m && typeof m.then === "function") delete m.then;
            resolve(m);
          }, reject);
        });
      } else if (mod && !mod.Mat) {
        await new Promise((resolve) => {
          mod.onRuntimeInitialized = resolve;
        });
      }
      if (!mod || !mod.Mat) throw new Error("OpenCV não inicializou.");
      cv = mod;
      return mod;
    })();
    cvPromise.catch(() => {
      cvPromise = null;
    });
  }
  return cvPromise;
}

// ---------------------------------------------------------------------------------------------
// utilidades

function toImageData(image, maxSide) {
  const w0 = image.width;
  const h0 = image.height;
  const scale = Math.min(1, maxSide / Math.max(w0, h0));
  const w = Math.max(1, Math.round(w0 * scale));
  const h = Math.max(1, Math.round(h0 * scale));
  if (scale === 1 && image instanceof ImageData) return { data: image, scale };
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingQuality = "high";
  if (image instanceof ImageData) {
    const tmp = new OffscreenCanvas(w0, h0);
    tmp.getContext("2d").putImageData(image, 0, 0);
    ctx.drawImage(tmp, 0, 0, w, h);
  } else {
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(image, 0, 0, w, h);
  }
  return { data: ctx.getImageData(0, 0, w, h), scale };
}

function grayToImageData(mat) {
  const w = mat.cols;
  const h = mat.rows;
  const src = mat.data;
  const out = new Uint8ClampedArray(w * h * 4);
  for (let i = 0, o = 0; i < src.length; i++, o += 4) {
    const v = src[i];
    out[o] = v;
    out[o + 1] = v;
    out[o + 2] = v;
    out[o + 3] = 255;
  }
  return new ImageData(out, w, h);
}

function histogram(mat) {
  const h = new Uint32Array(256);
  const d = mat.data;
  for (let i = 0; i < d.length; i++) h[d[i]]++;
  return h;
}

function percentile(hist, total, p) {
  const target = total * p;
  let acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= target) return v;
  }
  return 255;
}

function otsuLevel(hist, total) {
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0;
  let wB = 0;
  let best = 0;
  let level = 127;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) {
      best = between;
      level = t;
    }
  }
  return level;
}

const odd = (n) => {
  const r = Math.max(1, Math.round(n));
  return r % 2 ? r : r + 1;
};

// ---------------------------------------------------------------------------------------------
// 1) detecção da página (quadrilátero) e correção de perspectiva

function orderQuad(pts) {
  // tl, tr, br, bl
  const bySum = [...pts].sort((a, b) => a.x + a.y - (b.x + b.y));
  const byDiff = [...pts].sort((a, b) => a.y - a.x - (b.y - b.x));
  return [bySum[0], byDiff[0], bySum[3], byDiff[3]];
}

function quadAngleOk(q) {
  for (let i = 0; i < 4; i++) {
    const p0 = q[(i + 3) % 4];
    const p1 = q[i];
    const p2 = q[(i + 1) % 4];
    const ax = p0.x - p1.x;
    const ay = p0.y - p1.y;
    const bx = p2.x - p1.x;
    const by = p2.y - p1.y;
    const cos = (ax * bx + ay * by) / (Math.hypot(ax, ay) * Math.hypot(bx, by) || 1);
    const deg = (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
    if (deg < 50 || deg > 130) return false;
  }
  return true;
}

function quadsFromMask(mask, minArea, maxArea, out) {
  const contours = new cv.MatVector();
  const hier = new cv.Mat();
  cv.findContours(mask, contours, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
  for (let i = 0; i < contours.size(); i++) {
    const c = contours.get(i);
    const area = cv.contourArea(c);
    if (area < minArea) {
      c.delete();
      continue;
    }
    const hull = new cv.Mat();
    cv.convexHull(c, hull, false, true);
    const peri = cv.arcLength(hull, true);
    for (const eps of [0.02, 0.035, 0.05]) {
      const approx = new cv.Mat();
      cv.approxPolyDP(hull, approx, eps * peri, true);
      if (approx.rows === 4) {
        const pts = [];
        for (let k = 0; k < 4; k++) pts.push({ x: approx.data32S[k * 2], y: approx.data32S[k * 2 + 1] });
        const a = Math.abs(cv.contourArea(approx));
        const q = orderQuad(pts);
        if (a >= minArea && a <= maxArea && quadAngleOk(q)) out.push({ quad: q, area: a });
        approx.delete();
        break;
      }
      approx.delete();
    }
    hull.delete();
    c.delete();
  }
  contours.delete();
  hier.delete();
}

/** A borda do quadrilátero separa papel claro (dentro) de fundo mais escuro (fora)? */
function quadEdgeContrast(g, q) {
  const W = g.cols;
  const H = g.rows;
  const d = g.data;
  const cx = (q[0].x + q[1].x + q[2].x + q[3].x) / 4;
  const cy = (q[0].y + q[1].y + q[2].y + q[3].y) / 4;
  const off = Math.max(3, Math.round(Math.min(W, H) * 0.02));
  let valid = 0;
  let good = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    // normal apontando para dentro
    let nx = -(b.y - a.y) / len;
    let ny = (b.x - a.x) / len;
    const mx = (a.x + b.x) / 2;
    const my = (a.y + b.y) / 2;
    if (nx * (cx - mx) + ny * (cy - my) < 0) {
      nx = -nx;
      ny = -ny;
    }
    for (let k = 1; k < 16; k++) {
      const t = k / 16;
      const px = a.x + (b.x - a.x) * t;
      const py = a.y + (b.y - a.y) * t;
      const ix = Math.round(px + nx * off);
      const iy = Math.round(py + ny * off);
      const ox = Math.round(px - nx * off);
      const oy = Math.round(py - ny * off);
      if (ox < 0 || oy < 0 || ox >= W || oy >= H || ix < 0 || iy < 0 || ix >= W || iy >= H) continue;
      valid++;
      if (d[iy * W + ix] - d[oy * W + ox] >= 18) good++;
    }
  }
  return valid >= 24 ? good / valid : 0;
}

function detectPage(src) {
  const W = src.cols;
  const H = src.rows;
  const r = Math.min(1, 640 / Math.max(W, H));
  const small = new cv.Mat();
  cv.resize(src, small, new cv.Size(Math.round(W * r), Math.round(H * r)), 0, 0, cv.INTER_AREA);
  const g = new cv.Mat();
  cv.cvtColor(small, g, cv.COLOR_RGBA2GRAY);
  small.delete();
  cv.GaussianBlur(g, g, new cv.Size(5, 5), 0);
  const A = g.cols * g.rows;
  const minArea = 0.2 * A;
  const maxArea = 0.97 * A;
  const found = [];
  const kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5));

  // a) bordas
  const edges = new cv.Mat();
  cv.Canny(g, edges, 30, 90);
  cv.dilate(edges, edges, kernel);
  quadsFromMask(edges, minArea, maxArea, found);
  edges.delete();

  // b) página clara sobre fundo mais escuro (Otsu + fechamento)
  const bin = new cv.Mat();
  cv.threshold(g, bin, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
  const big = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(15, 15));
  cv.morphologyEx(bin, bin, cv.MORPH_CLOSE, big);
  big.delete();
  quadsFromMask(bin, minArea, maxArea, found);
  bin.delete();
  kernel.delete();

  // só aceita bordas nítidas (papel claro sobre fundo escuro); sombras e blocos de texto não passam
  const ok = found.filter((f) => quadEdgeContrast(g, f.quad) >= 0.75);
  g.delete();
  if (!ok.length) return null;
  ok.sort((a, b) => b.area - a.area);
  // recua 1% para dentro (evita que a borda do papel/fundo vire "|" no OCR)
  const c = ok[0].quad.reduce((acc, p) => ({ x: acc.x + p.x / 4, y: acc.y + p.y / 4 }), { x: 0, y: 0 });
  const q = ok[0].quad.map((p) => ({ x: (p.x + (c.x - p.x) * 0.012) / r, y: (p.y + (c.y - p.y) * 0.012) / r }));
  // ignora quadriláteros que são praticamente a imagem inteira
  const margin = 0.02 * Math.max(W, H);
  const nearFrame = q.every((p) => (p.x < margin || p.x > W - margin) && (p.y < margin || p.y > H - margin));
  return nearFrame ? null : q;
}

function warpPage(src, q, maxSide) {
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  let w = Math.max(dist(q[0], q[1]), dist(q[3], q[2]));
  let h = Math.max(dist(q[0], q[3]), dist(q[1], q[2]));
  const s = Math.min(1, maxSide / Math.max(w, h));
  w = Math.round(w * s);
  h = Math.round(h * s);
  const from = cv.matFromArray(4, 1, cv.CV_32FC2, q.flatMap((p) => [p.x, p.y]));
  const to = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, w - 1, 0, w - 1, h - 1, 0, h - 1]);
  const M = cv.getPerspectiveTransform(from, to);
  const dst = new cv.Mat();
  cv.warpPerspective(src, dst, M, new cv.Size(w, h), cv.INTER_CUBIC, cv.BORDER_REPLICATE);
  from.delete();
  to.delete();
  M.delete();
  return dst;
}

// ---------------------------------------------------------------------------------------------
// polaridade (texto claro em fundo escuro?) e nível de ruído

function sum8(mat) {
  const d = mat.data;
  let s = 0;
  for (let i = 0; i < d.length; i++) s += d[i];
  return s;
}

function isLightTextOnDark(gray) {
  // compara com a mediana local (≈ cor do fundo): tinta escura fica abaixo, tinta clara acima
  const f = Math.min(1, 600 / Math.max(gray.cols, gray.rows));
  const small = new cv.Mat();
  cv.resize(gray, small, new cv.Size(Math.max(1, Math.round(gray.cols * f)), Math.max(1, Math.round(gray.rows * f))), 0, 0, cv.INTER_AREA);
  const med = new cv.Mat();
  cv.medianBlur(small, med, odd(Math.max(15, Math.min(small.cols, small.rows) / 12)));
  const a = small.data;
  const m = med.data;
  let dark = 0;
  let light = 0;
  for (let i = 0; i < a.length; i++) {
    const diff = a[i] - m[i];
    if (diff < -20) dark++;
    else if (diff > 20) light++;
  }
  small.delete();
  med.delete();
  return light > dark * 1.5 && light > a.length * 0.002;
}

/** Desvio do ruído (método de Immerkær). */
function noiseSigma(gray) {
  const k = cv.matFromArray(3, 3, cv.CV_32F, [1, -2, 1, -2, 4, -2, 1, -2, 1]);
  const lap = new cv.Mat();
  cv.filter2D(gray, lap, cv.CV_32F, k);
  k.delete();
  const d = lap.data32F;
  let sum = 0;
  for (let i = 0; i < d.length; i++) sum += Math.abs(d[i]);
  lap.delete();
  return (Math.sqrt(Math.PI / 2) * sum) / (6 * d.length);
}

// ---------------------------------------------------------------------------------------------
// 2) iluminação: divide pelo fundo estimado (remove sombra, gradiente e reflexo)

function normalizeIllumination(gray) {
  const W = gray.cols;
  const H = gray.rows;
  const f = Math.min(1, 500 / Math.max(W, H));
  const small = new cv.Mat();
  cv.resize(gray, small, new cv.Size(Math.max(1, Math.round(W * f)), Math.max(1, Math.round(H * f))), 0, 0, cv.INTER_AREA);
  // fechamento (máximo local) apaga o texto escuro; o tamanho cobre traços grossos
  const k = odd(Math.max(7, Math.min(small.cols, small.rows) / 25));
  const kernel = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(k, k));
  cv.morphologyEx(small, small, cv.MORPH_CLOSE, kernel);
  kernel.delete();
  cv.medianBlur(small, small, 5);
  cv.GaussianBlur(small, small, new cv.Size(odd(k), odd(k)), 0);
  const bg = new cv.Mat();
  cv.resize(small, bg, new cv.Size(W, H), 0, 0, cv.INTER_LINEAR);
  small.delete();
  const out = new cv.Mat();
  cv.divide(gray, bg, out, 255, -1);
  bg.delete();
  // estica o contraste: tinta (percentil baixo) -> 0, papel -> 255
  const hist = histogram(out);
  const total = out.rows * out.cols;
  const lo = Math.min(percentile(hist, total, 0.005), 180);
  const hi = Math.max(percentile(hist, total, 0.6), lo + 40);
  const alpha = 255 / (hi - lo);
  out.convertTo(out, -1, alpha, -lo * alpha);
  return out;
}

// ---------------------------------------------------------------------------------------------
// 3) altura do texto (componentes conexos) e inclinação (perfil de projeção)

function textComponents(norm) {
  const bin = new cv.Mat();
  cv.threshold(norm, bin, 0, 255, cv.THRESH_BINARY_INV + cv.THRESH_OTSU);
  const labels = new cv.Mat();
  const stats = new cv.Mat();
  const cents = new cv.Mat();
  const n = cv.connectedComponentsWithStats(bin, labels, stats, cents, 8, cv.CV_32S);
  const heights = [];
  const W = norm.cols;
  const H = norm.rows;
  const s = stats.data32S;
  for (let i = 1; i < n; i++) {
    const w = s[i * 5 + 2];
    const h = s[i * 5 + 3];
    const area = s[i * 5 + 4];
    if (h < 4 || h > H / 4 || w > W / 3 || area < 8) continue;
    if (w / h > 8 || h / w > 12) continue;
    heights.push(h);
  }
  labels.delete();
  stats.delete();
  cents.delete();
  heights.sort((a, b) => a - b);
  const median = heights.length >= 5 ? heights[heights.length >> 1] : 0;
  return { bin, median, count: heights.length };
}

function estimateSkew(bin, textHeight) {
  // amostra de pixels de texto numa escala onde a letra tem ~8 px
  const f = Math.min(1, textHeight > 0 ? 8 / textHeight : 0.5);
  const small = new cv.Mat();
  cv.resize(bin, small, new cv.Size(Math.max(1, Math.round(bin.cols * f)), Math.max(1, Math.round(bin.rows * f))), 0, 0, cv.INTER_AREA);
  const W = small.cols;
  const H = small.rows;
  const d = small.data;
  const xs = [];
  const ys = [];
  let count = 0;
  for (let i = 0; i < d.length; i++) if (d[i] > 127) count++;
  const step = Math.max(1, Math.floor(count / 30000));
  let k = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (d[y * W + x] > 127 && k++ % step === 0) {
        xs.push(x - W / 2);
        ys.push(y - H / 2);
      }
    }
  }
  small.delete();
  if (xs.length < 200) return 0;
  const diag = Math.ceil(Math.hypot(W, H)) + 2;
  const bins = new Float64Array(diag * 2);
  const score = (deg) => {
    const a = (deg * Math.PI) / 180;
    const sin = Math.sin(a);
    const cos = Math.cos(a);
    bins.fill(0);
    for (let i = 0; i < xs.length; i++) bins[Math.round(ys[i] * cos - xs[i] * sin) + diag]++;
    let s = 0;
    for (let i = 0; i < bins.length; i++) s += bins[i] * bins[i];
    return s;
  };
  let best = 0;
  let bestScore = score(0);
  const base = bestScore;
  for (let deg = -30; deg <= 30; deg += 1) {
    const sc = score(deg);
    if (sc > bestScore) {
      bestScore = sc;
      best = deg;
    }
  }
  for (let deg = best - 1; deg <= best + 1; deg += 0.1) {
    const sc = score(deg);
    if (sc > bestScore) {
      bestScore = sc;
      best = deg;
    }
  }
  // ângulo positivo: linhas descem para a direita (y cresce com x)
  if (bestScore < base * 1.05) return 0;
  return Math.round(best * 10) / 10;
}

function rotate(mat, deg, border) {
  const W = mat.cols;
  const H = mat.rows;
  const a = (Math.abs(deg) * Math.PI) / 180;
  const nw = Math.round(W * Math.cos(a) + H * Math.sin(a));
  const nh = Math.round(H * Math.cos(a) + W * Math.sin(a));
  const M = cv.getRotationMatrix2D(new cv.Point(W / 2, H / 2), deg, 1);
  M.doublePtr(0, 2)[0] += (nw - W) / 2;
  M.doublePtr(1, 2)[0] += (nh - H) / 2;
  const dst = new cv.Mat();
  cv.warpAffine(mat, dst, M, new cv.Size(nw, nh), cv.INTER_CUBIC, cv.BORDER_CONSTANT, new cv.Scalar(border));
  M.delete();
  return dst;
}

// ---------------------------------------------------------------------------------------------
// pipeline

async function preprocess(image, { pageDetection = true, variants = 3, maxSide = 3000 } = {}) {
  const t0 = performance.now();
  await loadOpenCv();
  const { data: imgData } = toImageData(image, maxSide);
  if (image && typeof image.close === "function") image.close();
  const info = { pageFound: false, angle: 0, scale: 1, inverted: false, textHeight: 0, ms: 0 };
  const mats = [];
  const track = (m) => (mats.push(m), m);
  try {
    let src = track(cv.matFromImageData(imgData));
    if (pageDetection) {
      const q = detectPage(src);
      if (q) {
        src = track(warpPage(src, q, maxSide));
        info.pageFound = true;
        info.quad = q;
      }
    }
    let gray = track(new cv.Mat());
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);

    // ruído forte -> suaviza antes de tudo
    info.noise = Math.round(noiseSigma(gray) * 10) / 10;
    if (info.noise > 12) {
      const den = track(new cv.Mat());
      cv.medianBlur(gray, den, info.noise > 25 ? 5 : 3);
      gray = den;
    }

    // texto claro em fundo escuro -> inverte
    if (isLightTextOnDark(gray)) {
      cv.bitwise_not(gray, gray);
      info.inverted = true;
    }

    let norm = track(normalizeIllumination(gray));
    let comp = textComponents(norm);
    track(comp.bin);
    info.textHeight = comp.median;

    // deskew
    const angle = estimateSkew(comp.bin, comp.median);
    if (Math.abs(angle) >= 0.5 && Math.abs(angle) <= 30) {
      norm = track(rotate(norm, angle, 255));
      info.angle = angle;
    }

    // upscale de texto pequeno. A mediana dos componentes ≈ altura-x (minúsculas dominam);
    // altura-x 20 px ≈ maiúsculas de ~30 px, o tamanho em que o LSTM do Tesseract rende mais.
    if (comp.median > 0 && comp.median < 13) {
      const maxDim = Math.max(norm.cols, norm.rows);
      const s = Math.min(20 / comp.median, 4000 / maxDim, 4);
      if (s > 1.15) {
        const up = track(new cv.Mat());
        cv.resize(norm, up, new cv.Size(Math.round(norm.cols * s), Math.round(norm.rows * s)), 0, 0, cv.INTER_CUBIC);
        norm = up;
        info.scale = Math.round(s * 100) / 100;
      }
    }
    const textH = (comp.median || 20) * info.scale;

    const out = [{ name: "gray", image: grayToImageData(norm) }];
    if (variants >= 2) {
      const ad = track(new cv.Mat());
      const blur = track(new cv.Mat());
      cv.GaussianBlur(norm, blur, new cv.Size(3, 3), 0);
      // tinta = mais escuro que a vizinhança (janela ~2x a altura do texto) E não muito claro no
      // global (corta os pontinhos que a binarização local cria no papel liso/ruidoso)
      cv.adaptiveThreshold(blur, ad, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY_INV, odd(Math.max(15, textH * 2)), 12);
      const t = otsuLevel(histogram(blur), blur.rows * blur.cols);
      const gate = track(new cv.Mat());
      cv.threshold(blur, gate, t + (255 - t) * 0.5, 255, cv.THRESH_BINARY_INV);
      cv.bitwise_and(ad, gate, ad);
      cv.bitwise_not(ad, ad);
      out.push({ name: "adaptive", image: grayToImageData(ad) });
    }
    if (variants >= 3) {
      const ot = track(new cv.Mat());
      const blur = track(new cv.Mat());
      cv.medianBlur(norm, blur, 3);
      cv.threshold(blur, ot, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
      out.push({ name: "otsu", image: grayToImageData(ot) });
    }
    info.ms = Math.round(performance.now() - t0);
    return { base: out[0].image, variants: out, info };
  } finally {
    for (const m of mats) {
      try {
        if (!m.isDeleted()) m.delete();
      } catch {
        /* já liberado */
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// dicionário

let correctorPromise = null;
function loadCorrector() {
  if (!correctorPromise) {
    correctorPromise = (async () => {
      const [{ Corrector, parseFrequencyList }, res] = await Promise.all([import(DICTIONARY_MODULE), fetch(DICT_URL)]);
      if (!res.ok) throw new Error(`Dicionário indisponível (${res.status}).`);
      return new Corrector(parseFrequencyList(await res.text()));
    })();
    correctorPromise.catch(() => {
      correctorPromise = null;
    });
  }
  return correctorPromise;
}

// ---------------------------------------------------------------------------------------------

function transferablesOf(result) {
  const list = [];
  for (const v of result.variants || []) if (v.image?.data?.buffer) list.push(v.image.data.buffer);
  return list;
}

self.onmessage = async (ev) => {
  const { id, type } = ev.data || {};
  try {
    if (type === "preprocess") {
      const result = await preprocess(ev.data.image, ev.data.options);
      self.postMessage({ id, ok: true, result }, transferablesOf(result));
    } else if (type === "correct") {
      const c = await loadCorrector();
      const lines = c.correctLines(ev.data.lines, {
        threshold: ev.data.threshold ?? 75,
        lowConfidence: ev.data.lowConfidence ?? 75,
      });
      self.postMessage({ id, ok: true, result: { lines } });
    } else if (type === "warmup") {
      if (ev.data.what === "dictionary") await loadCorrector();
      else await loadOpenCv();
      self.postMessage({ id, ok: true, result: true });
    } else {
      throw new Error(`Mensagem desconhecida: ${type}`);
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message || err) });
  }
};
