import { describe, expect, it } from "vitest";
import { matchesQuery, normalizeSearch, queryTerms, usefulCharCount } from "../../web/js/core/search.js";

describe("normalizeSearch", () => {
  it("remove acentos, caixa e espaços extras", () => {
    expect(normalizeSearch("  Ação   RÁPIDA\nçÃo ")).toBe("acao rapida cao");
  });
  it("aceita null/undefined", () => {
    expect(normalizeSearch(null)).toBe("");
    expect(normalizeSearch(undefined)).toBe("");
  });
});

describe("queryTerms / matchesQuery", () => {
  const hay = normalizeSearch("A leitura de AÇÃO foi concluída");
  it("todos os termos, em qualquer ordem, sem acento", () => {
    expect(matchesQuery(hay, queryTerms("acao LEITURA"))).toBe(true);
    expect(matchesQuery(hay, queryTerms("concluida"))).toBe(true);
    expect(matchesQuery(hay, queryTerms("ação inexistente"))).toBe(false);
  });
  it("consulta vazia casa tudo", () => {
    expect(queryTerms("   ")).toEqual([]);
    expect(matchesQuery(hay, [])).toBe(true);
  });
});

describe("usefulCharCount", () => {
  it("conta letras (com acento) e dígitos", () => {
    expect(usefulCharCount("Olá, 123 — !!")).toBe(6);
    expect(usefulCharCount("")).toBe(0);
  });
});
