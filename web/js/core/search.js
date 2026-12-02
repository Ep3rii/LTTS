// Normalização de texto para busca (sem DOM): sem acento, sem caixa, espaços colapsados.
// Testado em tests/unit/search.test.js.

/** "Ação  RÁPIDA" -> "acao rapida" */
export function normalizeSearch(text) {
  return String(text ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** Termos da consulta normalizados (sem vazios). */
export function queryTerms(query) {
  const q = normalizeSearch(query);
  return q ? q.split(" ") : [];
}

/**
 * Verdadeiro se todos os termos da consulta aparecem no texto (em qualquer ordem).
 * `haystack` deve vir de normalizeSearch() (pré-calculado no registro).
 */
export function matchesQuery(haystack, terms) {
  if (!terms.length) return true;
  for (const t of terms) if (!haystack.includes(t)) return false;
  return true;
}

/** Nº de caracteres "úteis" (letras e dígitos) — usado para decidir se um PDF tem texto. */
export function usefulCharCount(text) {
  const m = String(text ?? "").match(/[\p{L}\p{N}]/gu);
  return m ? m.length : 0;
}
