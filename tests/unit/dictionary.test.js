import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { Corrector, ocrDistance, parseFrequencyList } from "../../web/js/core/dictionary.js";

const SMALL = `
não 12169729
é 8594955
você 7817147
voce 45793
e 7345808
mais 1776468
mas 1500000
está 4183976
esta 474728
ação 32982
informação 35075
dia 495684
computador 28288
obra 11183
livro 68430
também 582225
mundo 400000
palavra 73947
casa 300000
educação 12115
síndico 5000
próxima 90000
el 40000
`;

describe("parseFrequencyList", () => {
  it("lê 'palavra frequência', minúsculas, ignora linhas inválidas", () => {
    const m = parseFrequencyList("Olá 10\r\nmundo 5\n\n# comentário\nlixo sem numero x\nolá 2\n");
    expect(m.get("olá")).toBe(12);
    expect(m.get("mundo")).toBe(5);
    expect(m.size).toBe(2);
  });
  it("entrada vazia", () => {
    expect(parseFrequencyList("").size).toBe(0);
    expect(parseFrequencyList(null).size).toBe(0);
  });
});

describe("ocrDistance", () => {
  it("confusões de OCR custam menos que uma edição comum", () => {
    expect(ocrDistance("rnundo", "mundo")).toBeLessThan(1);
    expect(ocrDistance("clia", "dia")).toBeLessThan(1);
    expect(ocrDistance("0bra", "obra")).toBeLessThan(1);
    expect(ocrDistance("acao", "ação")).toBeLessThan(1);
    expect(ocrDistance("casa", "cama")).toBe(1);
    expect(ocrDistance("abc", "abc")).toBe(0);
  });
});

describe("Corrector (dicionário pequeno)", () => {
  const c = new Corrector(parseFrequencyList(SMALL));

  it("lookup devolve termo, distância e frequência", () => {
    const r = c.lookup("rnais");
    expect(r.term).toBe("mais");
    expect(r.count).toBe(1776468);
    expect(r.distance).toBeLessThan(1);
    expect(c.lookup("zzzzzzzz")).toBeNull();
    expect(c.lookup("")).toBeNull();
  });

  it("restaura acentos", () => {
    expect(c.correctWord("acao", 40)).toBe("ação");
    expect(c.correctWord("informacao", 40)).toBe("informação");
    expect(c.correctWord("voce", 40)).toBe("você"); // forma sem acento existe, mas é erro comum
  });

  it("não troca palavras válidas ambíguas (esta/está)", () => {
    expect(c.correctWord("esta", 10)).toBe("esta");
    expect(c.correctWord("mas", 10)).toBe("mas");
  });

  it("confusões rn/m, cl/d, 0/o, 1/l", () => {
    expect(c.correctWord("rnundo", 40)).toBe("mundo");
    expect(c.correctWord("clia", 40)).toBe("dia");
    expect(c.correctWord("0bra", 40)).toBe("obra");
    expect(c.correctWord("1ivro", 40)).toBe("livro");
    expect(c.correctWord("cornputador", 40)).toBe("computador");
    expect(c.correctWord("tarnbém", 40)).toBe("também");
  });

  it("preserva caixa e pontuação", () => {
    expect(c.correctWord("Acao,", 40)).toBe("Ação,");
    expect(c.correctWord("EDUCACAO!", 40)).toBe("EDUCAÇÃO!");
    expect(c.correctWord("(rnundo)", 40)).toBe("(mundo)");
    expect(c.correctWord("«Voce»", 40)).toBe("«Você»");
  });

  it("não corrige se a confiança for alta, palavra curta, números ou não-letras", () => {
    expect(c.correctWord("acao", 90)).toBe("acao");
    expect(c.correctWord("acao", 75)).toBe("acao");
    expect(c.correctWord("acao", 74)).toBe("ação");
    expect(c.correctWord("ca", 10)).toBe("ca");
    expect(c.correctWord("2024", 10)).toBe("2024");
    expect(c.correctWord("R$15,00", 10)).toBe("R$15,00");
    expect(c.correctWord("e-mail", 10)).toBe("e-mail");
    expect(c.correctWord("", 10)).toBe("");
    expect(c.correctWord("acao", 40, { threshold: 30 })).toBe("acao");
  });

  it("faixa de confiança média (lowConfidence..threshold) só aceita correções baratas", () => {
    const opts = { threshold: 90, lowConfidence: 75 };
    expect(c.correctWord("próxinia", 87, opts)).toBe("próxima"); // ni -> m
    expect(c.correctWord("sindica", 89, opts)).toBe("sindica"); // acento + a->o: caro demais
    expect(c.correctWord("acao", 85, opts)).toBe("ação");
    expect(c.correctWord("acao", 95, opts)).toBe("acao");
  });

  it("palavras curtas só aceitam correções baratas", () => {
    expect(c.correctWord("esl", 10)).toBe("esl"); // não vira "el" (exigiria apagar uma letra)
  });

  it("não inventa correção distante", () => {
    expect(c.correctWord("xpto", 10)).toBe("xpto");
    expect(c.correctWord("abcdefgh", 10)).toBe("abcdefgh");
  });

  it("correctLines corrige palavras, marca corrected e recompõe o texto", () => {
    const lines = [
      {
        text: "A acao do rnundo",
        confidence: 60,
        words: [
          { text: "A", confidence: 90 },
          { text: "acao", confidence: 50 },
          { text: "do", confidence: 90 },
          { text: "rnundo", confidence: 40 },
        ],
      },
      { text: "casa", confidence: 95, words: [{ text: "casa", confidence: 95 }] },
      { text: "sem words", confidence: 10 },
    ];
    const out = c.correctLines(lines);
    expect(out[0].text).toBe("A ação do mundo");
    expect(out[0].words[1]).toMatchObject({ text: "ação", corrected: true, original: "acao" });
    expect(out[0].words[0].corrected).toBeUndefined();
    expect(out[1]).toBe(lines[1]);
    expect(out[2]).toBe(lines[2]);
    expect(lines[0].text).toBe("A acao do rnundo"); // não muta a entrada
  });
});

describe("Corrector (lista real de 50 mil palavras)", () => {
  let c;
  let buildMs;
  beforeAll(() => {
    const path = fileURLToPath(new URL("../../web/models/dict/pt_br_50k.txt", import.meta.url));
    const t = performance.now();
    c = new Corrector(parseFrequencyList(readFileSync(path, "utf8")));
    buildMs = performance.now() - t;
  });
  it("constrói rápido (< 1,5 s; margem para CI)", () => {
    expect(buildMs).toBeLessThan(3000);
  });
  it("corrige erros típicos", () => {
    expect(c.correctWord("informacao", 40)).toBe("informação");
    expect(c.correctWord("tarnbém", 40)).toBe("também");
    expect(c.correctWord("nao", 40)).toBe("não");
    expect(c.correctWord("Educacao", 40)).toBe("Educação");
    expect(c.correctWord("palavra", 10)).toBe("palavra");
  });
});
