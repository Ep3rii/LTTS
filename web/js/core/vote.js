// Votação multi-passe: combina resultados de OCR de N variantes (mesma geometria) de uma imagem.
// Cada passe: { lines: [{ text, confidence, bbox:{x0,y0,x1,y1}, words:[{ text, confidence, bbox }] }] }

function validBox(b) {
  return b && Number.isFinite(b.x0) && Number.isFinite(b.y0) && Number.isFinite(b.x1) && Number.isFinite(b.y1);
}

function yIoU(a, b) {
  const inter = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  if (inter <= 0) return 0;
  const union = Math.max(a.y1, b.y1) - Math.min(a.y0, b.y0);
  return union > 0 ? inter / union : 0;
}

function xOverlap(a, b) {
  return Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
}

function area(b) {
  return Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0);
}

function intersection(a, b) {
  return Math.max(0, xOverlap(a, b)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
}

function union(boxes) {
  const v = boxes.filter(validBox);
  if (!v.length) return { x0: 0, y0: 0, x1: 0, y1: 0 };
  return {
    x0: Math.min(...v.map((b) => b.x0)),
    y0: Math.min(...v.map((b) => b.y0)),
    x1: Math.max(...v.map((b) => b.x1)),
    y1: Math.max(...v.map((b) => b.y1)),
  };
}

function conf(x) {
  const c = Number(x?.confidence);
  return Number.isFinite(c) ? c : 0;
}

/** Média da confiança ponderada pelo nº de caracteres (sem espaços). */
function weightedConfidence(items) {
  let sum = 0;
  let n = 0;
  for (const it of items) {
    const len = String(it.text ?? "").replace(/\s+/g, "").length;
    if (!len) continue;
    sum += conf(it) * len;
    n += len;
  }
  return n ? sum / n : 0;
}

function lineWords(line) {
  const ws = Array.isArray(line.words) ? line.words.filter((w) => String(w.text ?? "").trim() !== "") : [];
  if (ws.length) return ws.map((w) => (validBox(w.bbox) ? w : { ...w, bbox: line.bbox }));
  // linha sem palavras: trata a linha inteira como uma "palavra"
  const t = String(line.text ?? "").trim();
  return t ? [{ text: t, confidence: conf(line), bbox: line.bbox }] : [];
}

/** Junta as linhas de um passe dentro de um grupo (fragmentos da mesma linha) numa só, por x. */
function passLine(lines) {
  const sorted = [...lines].sort((a, b) => a.bbox.x0 - b.bbox.x0);
  const words = sorted.flatMap(lineWords);
  return {
    words,
    confidence: words.length ? weightedConfidence(words) : weightedConfidence(sorted),
    bbox: union(sorted.map((l) => l.bbox)),
  };
}

/**
 * Agrupa palavras de vários passes por sobreposição em x.
 * Retorna clusters ordenados por x: [{ x0, x1, byPass: Map<pass, word[]> }]
 */
function clusterWords(perPass) {
  const all = [];
  for (const [pass, pl] of perPass) for (const w of pl.words) all.push({ w, pass, box: w.bbox });
  all.sort((a, b) => a.box.x0 - b.box.x0 || a.box.x1 - b.box.x1);
  const clusters = [];
  for (const item of all) {
    const last = clusters[clusters.length - 1];
    const width = Math.max(1, item.box.x1 - item.box.x0);
    if (last) {
      const ov = Math.min(last.x1, item.box.x1) - Math.max(last.x0, item.box.x0);
      const minW = Math.max(1, Math.min(width, last.x1 - last.x0));
      if (ov > 0 && ov / minW >= 0.3) {
        last.x1 = Math.max(last.x1, item.box.x1);
        if (!last.byPass.has(item.pass)) last.byPass.set(item.pass, []);
        last.byPass.get(item.pass).push(item.w);
        continue;
      }
    }
    clusters.push({ x0: item.box.x0, x1: item.box.x1, byPass: new Map([[item.pass, [item.w]]]) });
  }
  return clusters;
}

function voteGroup(group, { minLoneWordConfidence }) {
  const passes = [...group.byPass.keys()].sort((a, b) => a - b);
  const perPass = new Map(passes.map((p) => [p, passLine(group.byPass.get(p))]));
  if (passes.length === 1) {
    const pl = perPass.get(passes[0]);
    const ws = pl.words.map((w) => ({ ...w, pass: passes[0] }));
    return { text: ws.map((w) => w.text).join(" "), confidence: pl.confidence, bbox: pl.bbox, words: ws };
  }
  const chosen = [];
  for (const cl of clusterWords(perPass)) {
    // candidatos = texto de cada passe no trecho. Textos iguais somam a confiança (concordância);
    // senão vence o de maior confiança; empate -> menor índice de passe (referência).
    const cands = new Map();
    for (const [pass, ws] of cl.byPass) {
      const key = ws.map((w) => w.text).join(" ");
      const c = weightedConfidence(ws);
      const cur = cands.get(key);
      if (!cur) cands.set(key, { pass, words: ws, confidence: c, score: c });
      else {
        cur.score += c;
        cur.confidence = Math.max(cur.confidence, c);
        if (pass < cur.pass) Object.assign(cur, { pass, words: ws });
      }
    }
    let best = null;
    for (const cand of cands.values()) {
      if (!best || cand.score > best.score + 1e-9 || (Math.abs(cand.score - best.score) <= 1e-9 && cand.pass < best.pass)) {
        best = cand;
      }
    }
    // trecho visto por um só passe e fraco -> provável ruído
    if (cl.byPass.size === 1 && best.confidence < minLoneWordConfidence) continue;
    for (const w of best.words) chosen.push({ ...w, pass: best.pass });
  }
  return {
    text: chosen.map((w) => w.text).join(" "),
    confidence: weightedConfidence(chosen),
    bbox: union([...perPass.values()].map((p) => p.bbox)),
    words: chosen,
  };
}

function groupBoxes(g, exceptPass) {
  const out = [];
  for (const [p, ls] of g.byPass) if (p !== exceptPass) for (const l of ls) out.push(l.bbox);
  return out;
}

/** Linha `line` (do passe `pass`) pode entrar no grupo? Devolve a maior IoU vertical (0 = não). */
function matchScore(g, line, pass) {
  const own = g.byPass.get(pass);
  if (own && own.some((l) => xOverlap(l.bbox, line.bbox) > 0)) return 0; // o passe já tem esse trecho
  let score = 0;
  for (const b of groupBoxes(g, pass)) {
    if (xOverlap(b, line.bbox) <= 0) continue;
    score = Math.max(score, yIoU(b, line.bbox));
  }
  return score >= 0.5 ? score : 0;
}

function canMerge(a, b) {
  // dois grupos só se fundem se nenhum passe tiver linhas sobrepostas em x entre eles
  for (const [p, ls] of b.byPass) {
    const other = a.byPass.get(p);
    if (!other) continue;
    for (const l of ls) for (const o of other) if (xOverlap(l.bbox, o.bbox) > 0) return false;
  }
  return true;
}

/**
 * Combina linhas de vários passes.
 * - Agrupa linhas de passes diferentes por sobreposição vertical (IoU em y ≥ 0,5) e horizontal (> 0).
 *   Se um passe partiu uma linha em pedaços e outro não, os pedaços entram no mesmo grupo.
 * - Em cada grupo, alinha as palavras por x e escolhe trecho a trecho o texto de maior confiança
 *   (textos iguais em passes diferentes somam confiança; empate: passe de referência, índice 0).
 * - Trechos (palavras) que só um passe viu numa linha que outros passes também leram entram se
 *   a confiança ≥ minLoneWordConfidence (60): costumam ser sujeira na borda.
 * - Linhas presentes só num passe entram se a confiança ≥ minLineConfidence e não estiverem
 *   sobre uma linha já votada (duplicata deslocada).
 * - Ordem: ordem de leitura do passe de referência (preserva colunas); linhas que não existem na
 *   referência entram após a linha imediatamente acima na mesma coluna.
 */
export function voteLines(passes, { minLineConfidence = 30, minLoneWordConfidence = 60 } = {}) {
  const list = (Array.isArray(passes) ? passes : []).map((p) =>
    (Array.isArray(p?.lines) ? p.lines : []).filter((l) => l && validBox(l.bbox) && String(l.text ?? "").trim() !== ""),
  );
  let groups = [];
  list.forEach((lines, pass) => {
    lines.forEach((line, idx) => {
      const scored = groups.map((g) => ({ g, s: matchScore(g, line, pass) })).filter((x) => x.s > 0);
      scored.sort((a, b) => b.s - a.s);
      if (!scored.length) {
        groups.push({ byPass: new Map([[pass, [line]]]), first: { pass, idx } });
        return;
      }
      const target = scored[0].g;
      // a linha cobre vários grupos (pedaços de uma mesma linha noutro passe) -> funde
      for (const { g } of scored.slice(1)) {
        if (!canMerge(target, g)) continue;
        for (const [p, ls] of g.byPass) target.byPass.set(p, [...(target.byPass.get(p) || []), ...ls]);
        if (g.first.pass < target.first.pass || (g.first.pass === target.first.pass && g.first.idx < target.first.idx)) {
          target.first = g.first;
        }
        groups = groups.filter((x) => x !== g);
      }
      target.byPass.set(pass, [...(target.byPass.get(pass) || []), line]);
    });
  });

  const multi = list.length > 1;
  let out = [];
  for (const g of groups) {
    const voted = voteGroup(g, { minLoneWordConfidence: Math.max(minLineConfidence, minLoneWordConfidence) });
    if (!voted.text.trim()) continue;
    out.push({ line: voted, first: g.first, bbox: voted.bbox, single: g.byPass.size === 1 });
  }
  if (multi) {
    const solid = out.filter((o) => !o.single);
    out = out.filter((o) => {
      if (!o.single) return true;
      if (o.line.confidence < minLineConfidence) return false;
      const a = area(o.bbox) || 1;
      return !solid.some((s) => intersection(s.bbox, o.bbox) / a > 0.3);
    });
  }

  // ordem de leitura
  const refPass = Math.min(...out.map((o) => o.first.pass), Infinity);
  const anchored = out.filter((o) => o.first.pass === refPass);
  for (const o of out) {
    if (o.first.pass === refPass) {
      o.order = o.first.idx;
      continue;
    }
    let above = null;
    for (const a of anchored) {
      if (xOverlap(a.bbox, o.bbox) <= 0 || a.bbox.y1 > o.bbox.y0 + (o.bbox.y1 - o.bbox.y0) * 0.5) continue;
      if (!above || a.bbox.y1 > above.bbox.y1) above = a;
    }
    o.order = above ? above.first.idx + 0.5 : -0.5;
  }
  out.sort((a, b) => a.order - b.order || a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0);

  const lines = out.map((o) => o.line);
  return { lines, confidence: weightedConfidence(lines) };
}

export function linesToText(lines) {
  return (Array.isArray(lines) ? lines : [])
    .map((l) => String(l?.text ?? "").replace(/\s+$/g, ""))
    .filter((t) => t.trim() !== "")
    .join("\n");
}
