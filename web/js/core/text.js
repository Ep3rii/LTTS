// Utilidades de texto puras (sem DOM): classificação, normalização, similaridade e divisão em frases.

export const TEXT_TYPES = {
  empty: "Nenhum texto",
  word: "Palavra única",
  sentence: "Frase",
  paragraph: "Parágrafo",
};

/** Remove acentos/diacríticos (ç -> c, ã -> a). */
export function stripAccents(text) {
  return String(text ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .normalize("NFC");
}

function words(text) {
  return String(text ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/** 0 palavras -> empty; 1 -> word; 2–10 e ≤ 1 linha não vazia -> sentence; senão paragraph. */
export function classifyText(text) {
  const n = words(text).length;
  if (n === 0) return "empty";
  if (n === 1) return "word";
  const lines = String(text)
    .split(/\r\n|\r|\n/)
    .filter((l) => l.trim() !== "").length;
  if (n <= 10 && lines <= 1) return "sentence";
  return "paragraph";
}

/** \r\n -> \n, tira espaços no fim das linhas, colapsa 2+ linhas vazias seguidas em 1. */
export function normalizeWhitespace(text) {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t ]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+|\n+$/g, "");
}

/** Minúsculas, sem acento, sem pontuação, espaços colapsados. */
export function normalizeForCompare(text) {
  return stripAccents(String(text ?? "").toLowerCase())
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function bigrams(s) {
  const map = new Map();
  for (let i = 0; i < s.length - 1; i++) {
    const bg = s.slice(i, i + 2);
    map.set(bg, (map.get(bg) || 0) + 1);
  }
  return map;
}

/** Coeficiente de Dice sobre bigramas do texto normalizado. 0..1 */
export function similarity(a, b) {
  const x = normalizeForCompare(a);
  const y = normalizeForCompare(b);
  if (x === y) return 1;
  if (x.length < 2 || y.length < 2) return 0;
  const bx = bigrams(x);
  const by = bigrams(y);
  let inter = 0;
  for (const [bg, n] of bx) {
    const m = by.get(bg);
    if (m) inter += Math.min(n, m);
  }
  return (2 * inter) / (x.length - 1 + (y.length - 1));
}

function splitLong(sentence, maxChars) {
  if (sentence.length <= maxChars) return [sentence];
  const out = [];
  let cur = "";
  for (const w of sentence.split(/\s+/)) {
    if (!w) continue;
    if (!cur) cur = w;
    else if (cur.length + 1 + w.length <= maxChars) cur += " " + w;
    else {
      out.push(cur);
      cur = w;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** Divide por linha e por frase (. ! ? …), sem cortar palavras e sem itens vazios. */
export function splitSentences(text, maxChars = 300) {
  const limit = Math.max(1, Number(maxChars) || 300);
  const out = [];
  for (const line of String(text ?? "").split(/\r\n|\r|\n/)) {
    const t = line.replace(/\s+/g, " ").trim();
    if (!t) continue;
    const parts = t.match(/[^.!?…]+(?:[.!?…]+["'”’)\]]*|$)/g) || [t];
    for (const p of parts) {
      const s = p.trim();
      if (!s) continue;
      // pontuação solta (ex.: "...") junta à frase anterior
      if (!/[\p{L}\p{N}]/u.test(s) && out.length) {
        out[out.length - 1] += s;
        continue;
      }
      out.push(...splitLong(s, limit));
    }
  }
  return out;
}
