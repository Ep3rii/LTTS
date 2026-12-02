// Corretor ortográfico pt-BR para saída de OCR (SymSpell + Damerau-Levenshtein ponderado).
// Só mexe em palavras de baixa confiança; restaura acentos; preserva caixa e pontuação.

const COMBINING = /[̀-ͯ]/g;

export function stripAccents(s) {
  return s.normalize("NFD").replace(COMBINING, "").normalize("NFC");
}

/** "palavra 1234" por linha -> Map(palavra minúscula -> frequência). */
export function parseFrequencyList(text) {
  const map = new Map();
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(\S+)\s+(\d+)\s*$/) || line.match(/^(\S+)$/);
    if (!m) continue;
    const word = m[1].normalize("NFC").toLowerCase();
    const count = m[2] ? Number(m[2]) : 1;
    map.set(word, (map.get(word) || 0) + count);
  }
  return map;
}

// Dígitos/símbolos que o OCR costuma trocar por letras (usados no custo e na normalização).
const DIGIT_LIKE = { 0: "o", 1: "l", 5: "s", 8: "b", 6: "b", 4: "a", 3: "e", 7: "t", 9: "g", 2: "z" };
const CONFUSABLE_DIGITS = /[015834]/;

// Substituições de 1 caractere com custo reduzido (simétricas).
const SUB_PAIRS = [
  ["0", "o"], ["1", "l"], ["1", "i"], ["l", "i"], ["5", "s"], ["8", "b"], ["6", "b"], ["4", "a"], ["3", "e"],
  ["c", "e"], ["n", "u"], ["o", "a"], ["e", "o"], ["t", "f"], ["r", "n"], ["h", "b"], ["v", "y"], ["j", "i"],
  ["a", "á"], ["i", "l"], ["u", "v"], ["q", "g"],
];
const SUB_COST = new Map();
for (const [a, b] of SUB_PAIRS) {
  SUB_COST.set(a + b, 0.6);
  SUB_COST.set(b + a, 0.6);
}

// Confusões de 2↔1 caracteres típicas de OCR.
const MULTI = [
  ["rn", "m"], ["cl", "d"], ["li", "h"], ["vv", "w"], ["ri", "n"], ["in", "m"], ["ni", "m"], ["iu", "m"],
  ["lh", "th"], ["nn", "m"], ["ii", "u"], ["fi", "f"], ["ll", "h"],
];
const MULTI_COST = 0.6;
const MULTI_ARR = MULTI.map(([two, one]) => [Array.from(two), Array.from(one)]);

function endsWith(arr, end, pat) {
  const L = pat.length;
  for (let q = 0; q < L; q++) if (arr[end - L + q] !== pat[q]) return false;
  return true;
}
const ACCENT_COST = 0.2;

function subCost(a, b) {
  if (a === b) return 0;
  const sa = stripAccents(a);
  const sb = stripAccents(b);
  if (sa === sb) return ACCENT_COST; // a/á/ã, c/ç, e/é/ê...
  const k = SUB_COST.get(sa + sb) ?? SUB_COST.get(a + b);
  return k ?? 1;
}

/** Damerau-Levenshtein (OSA) com custos reduzidos para confusões de OCR e acentos. */
export function ocrDistance(a, b, max = Infinity) {
  const s = Array.from(a);
  const t = Array.from(b);
  const n = s.length;
  const m = t.length;
  if (Math.abs(n - m) > max + 1) return Infinity;
  const d = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
  for (let i = 0; i <= n; i++) d[i][0] = i;
  for (let j = 0; j <= m; j++) d[0][j] = j;
  for (let i = 1; i <= n; i++) {
    let rowMin = Infinity;
    for (let j = 1; j <= m; j++) {
      let v = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + subCost(s[i - 1], t[j - 1]));
      if (i > 1 && j > 1 && s[i - 1] === t[j - 2] && s[i - 2] === t[j - 1]) v = Math.min(v, d[i - 2][j - 2] + 1);
      for (let k = 0; k < MULTI_ARR.length; k++) {
        const [two, one] = MULTI_ARR[k];
        if (i >= 2 && j >= one.length && endsWith(s, i, two) && endsWith(t, j, one)) {
          v = Math.min(v, d[i - 2][j - one.length] + MULTI_COST);
        }
        if (j >= 2 && i >= one.length && endsWith(s, i, one) && endsWith(t, j, two)) {
          v = Math.min(v, d[i - one.length][j - 2] + MULTI_COST);
        }
      }
      d[i][j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max + 1) return Infinity;
  }
  return d[n][m];
}

function edits(word, maxDistance, out) {
  // todos os "deletes" até maxDistance (SymSpell)
  let frontier = [word];
  for (let d = 0; d < maxDistance; d++) {
    const next = [];
    for (const w of frontier) {
      if (w.length <= 1) continue;
      for (let i = 0; i < w.length; i++) {
        const del = w.slice(0, i) + w.slice(i + 1);
        if (!out.has(del)) {
          out.add(del);
          next.push(del);
        }
      }
    }
    frontier = next;
  }
  return out;
}

const WORD_CORE = /^[\p{L}015834]+$/u;

function applyCase(src, term) {
  const letters = src.replace(/[^\p{L}]/gu, "");
  if (letters.length > 1 && letters === letters.toUpperCase() && letters !== letters.toLowerCase()) {
    return term.toUpperCase();
  }
  const first = Array.from(src)[0] ?? "";
  if (first && first === first.toUpperCase() && first !== first.toLowerCase()) {
    const chars = Array.from(term);
    return chars[0].toUpperCase() + chars.slice(1).join("");
  }
  return term;
}

export class Corrector {
  constructor(freqMap, { maxEditDistance = 2, prefixLength = 7, shortWordMaxEdit = maxEditDistance, shortWordLength = 6 } = {}) {
    this.freq = freqMap instanceof Map ? freqMap : new Map(Object.entries(freqMap || {}));
    this.maxEditDistance = maxEditDistance;
    this.prefixLength = prefixLength;
    this.shortWordMaxEdit = shortWordMaxEdit;
    this.shortWordLength = shortWordLength;
    /** chave sem acento -> [formas com acento, ordenadas por frequência] */
    this.forms = new Map();
    for (const [word, count] of this.freq) {
      if (!/^\p{L}+$/u.test(word)) continue;
      const key = stripAccents(word);
      const arr = this.forms.get(key);
      if (arr) arr.push(word);
      else this.forms.set(key, [word]);
    }
    for (const arr of this.forms.values()) arr.sort((a, b) => this.freq.get(b) - this.freq.get(a));
    /** delete -> chave | chave[] */
    this.deletes = new Map();
    const tmp = new Set();
    for (const key of this.forms.keys()) {
      const maxEd = this._maxEditFor(key.length);
      const prefix = key.length > prefixLength ? key.slice(0, prefixLength) : key;
      tmp.clear();
      tmp.add(prefix);
      edits(prefix, maxEd, tmp);
      for (const del of tmp) {
        const cur = this.deletes.get(del);
        if (cur === undefined) this.deletes.set(del, key);
        else if (typeof cur === "string") {
          if (cur !== key) this.deletes.set(del, [cur, key]);
        } else cur.push(key);
      }
    }
  }

  _maxEditFor(len) {
    return len < this.shortWordLength ? Math.min(this.shortWordMaxEdit, this.maxEditDistance) : this.maxEditDistance;
  }

  has(word) {
    return this.freq.has(String(word).toLowerCase());
  }

  /** Melhor candidato para `word` ou null. distance é a distância ponderada de OCR. */
  lookup(word) {
    const lower = String(word ?? "").normalize("NFC").toLowerCase();
    if (!lower) return null;
    const ascii = Array.from(stripAccents(lower))
      .map((ch) => DIGIT_LIKE[ch] ?? ch)
      .join("");
    if (!/^\p{L}+$/u.test(ascii)) return null;
    const maxEd = this.maxEditDistance;
    const inputs = new Set([ascii]);
    // variantes de confusões 2->1 / 1->2 (rn->m etc.) para ampliar a busca
    for (const [two, one] of MULTI) {
      if (ascii.includes(two)) inputs.add(ascii.split(two).join(one));
      if (ascii.includes(one)) inputs.add(ascii.replace(one, two));
    }
    const candidates = new Set();
    for (const inp of inputs) {
      const prefix = inp.length > this.prefixLength ? inp.slice(0, this.prefixLength) : inp;
      const probe = new Set([prefix]);
      edits(prefix, maxEd, probe);
      for (const p of probe) {
        const hit = this.deletes.get(p);
        if (hit === undefined) continue;
        if (typeof hit === "string") candidates.add(hit);
        else for (const h of hit) candidates.add(h);
      }
    }
    let best = null;
    const limit = maxEd + 0.001;
    for (const key of candidates) {
      if (Math.abs(key.length - ascii.length) > maxEd + 1) continue;
      for (const form of this.forms.get(key)) {
        const dist = ocrDistance(lower, form, limit);
        if (dist > limit) continue;
        const count = this.freq.get(form) || 0;
        if (!best || dist < best.distance - 1e-9 || (Math.abs(dist - best.distance) <= 1e-9 && count > best.count)) {
          best = { term: form, distance: dist, count };
        }
      }
    }
    return best;
  }

  /** Corrige uma palavra de baixa confiança (devolve a original se não houver correção segura). */
  // opções: threshold (corrige abaixo desta confiança); lowConfidence: entre lowConfidence e
  // threshold só aceita correções "baratas" (acentos e uma confusão típica de OCR).
  correctWord(word, confidence, { threshold = 75, lowConfidence = 75 } = {}) {
    const text = String(word ?? "");
    const c = Number(confidence);
    if (Number.isFinite(c) && c >= threshold) return text;
    const m = text.match(/^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}]*)$/u);
    if (!m) return text;
    const [, pre, core, post] = m;
    if (Array.from(core).length < 3 || !WORD_CORE.test(core)) return text;
    const letters = core.replace(/[^\p{L}]/gu, "").length;
    if (letters < 2) return text;
    const lower = core.normalize("NFC").toLowerCase();
    const ownCount = this.freq.get(lower);
    if (ownCount !== undefined) {
      // palavra existe; só restaura acento se a forma sem acento for um erro comum (ex.: "voce")
      if (lower !== stripAccents(lower)) return text;
      const forms = this.forms.get(lower);
      const top = forms?.[0];
      if (top && top !== lower && this.freq.get(top) >= ownCount * 20) return pre + applyCase(core, top) + post;
      return text;
    }
    const best = this.lookup(lower);
    if (!best) return text;
    const len = Array.from(lower).length;
    let allowed = len <= 4 ? 0.6 : len <= 7 ? 1.2 : 2;
    if (Number.isFinite(c) && c >= lowConfidence) allowed = Math.min(allowed, 0.6);
    if (best.distance > allowed) return text;
    return pre + applyCase(core, best.term) + post;
  }

  /** Aplica correctWord nas palavras das linhas; marca word.corrected e recompõe line.text. */
  correctLines(lines, opts = {}) {
    return (Array.isArray(lines) ? lines : []).map((line) => {
      if (!Array.isArray(line?.words) || !line.words.length) return line;
      let changed = false;
      const words = line.words.map((w) => {
        const fixed = this.correctWord(w.text, w.confidence, opts);
        if (fixed !== w.text) {
          changed = true;
          return { ...w, text: fixed, original: w.text, corrected: true };
        }
        return w;
      });
      if (!changed) return line;
      return { ...line, words, text: words.map((w) => w.text).join(" ") };
    });
  }
}
