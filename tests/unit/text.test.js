import { describe, expect, it } from "vitest";
import {
  TEXT_TYPES,
  classifyText,
  normalizeWhitespace,
  similarity,
  splitSentences,
  stripAccents,
} from "../../web/js/core/text.js";

describe("classifyText", () => {
  it("vazio e só espaços", () => {
    expect(classifyText("")).toBe("empty");
    expect(classifyText("   \n\t ")).toBe("empty");
    expect(classifyText(undefined)).toBe("empty");
  });
  it("palavra única (com acento e pontuação)", () => {
    expect(classifyText("Ação")).toBe("word");
    expect(classifyText("  olá!  ")).toBe("word");
  });
  it("frase: 2–10 palavras numa linha", () => {
    expect(classifyText("Olá mundo")).toBe("sentence");
    expect(classifyText("um dois três quatro cinco seis sete oito nove dez")).toBe("sentence");
  });
  it("parágrafo: mais de 10 palavras ou várias linhas", () => {
    expect(classifyText("um dois três quatro cinco seis sete oito nove dez onze")).toBe("paragraph");
    expect(classifyText("Primeira linha\nsegunda linha")).toBe("paragraph");
  });
  it("linhas vazias não contam como linhas", () => {
    expect(classifyText("\n\nOlá mundo\n\n")).toBe("sentence");
  });
  it("TEXT_TYPES tem rótulos em pt-BR", () => {
    expect(TEXT_TYPES[classifyText("a b")]).toBe("Frase");
    expect(Object.keys(TEXT_TYPES)).toEqual(["empty", "word", "sentence", "paragraph"]);
  });
});

describe("normalizeWhitespace", () => {
  it("converte CRLF e tira espaços finais", () => {
    expect(normalizeWhitespace("a  \r\nb\t\r\nc")).toBe("a\nb\nc");
  });
  it("colapsa várias linhas vazias em uma", () => {
    expect(normalizeWhitespace("a\n\n\n\n\nb\n\nc")).toBe("a\n\nb\n\nc");
  });
  it("mantém espaços internos e acentos", () => {
    expect(normalizeWhitespace("  recuo  ação ")).toBe("  recuo  ação");
  });
  it("entrada nula", () => {
    expect(normalizeWhitespace(null)).toBe("");
  });
});

describe("similarity", () => {
  it("idênticos = 1, ignorando caixa, acentos e pontuação", () => {
    expect(similarity("Ação, já!", "acao ja")).toBe(1);
  });
  it("diferentes ~ 0", () => {
    expect(similarity("abcdef", "uvwxyz")).toBe(0);
  });
  it("parecidos > 0.8", () => {
    expect(similarity("O rato roeu a roupa do rei", "O rato roeu a roupa do rel")).toBeGreaterThan(0.85);
  });
  it("simétrico e entre 0 e 1", () => {
    const a = similarity("leitura de texto", "leitura do texto");
    expect(a).toBe(similarity("leitura do texto", "leitura de texto"));
    expect(a).toBeGreaterThan(0);
    expect(a).toBeLessThan(1);
  });
  it("vazios", () => {
    expect(similarity("", "")).toBe(1);
    expect(similarity("", "abc")).toBe(0);
    expect(similarity("a", "b")).toBe(0);
  });
});

describe("splitSentences", () => {
  it("divide por frases e linhas, sem vazios", () => {
    expect(splitSentences("Olá. Tudo bem? Sim!\n\nOutra linha")).toEqual(["Olá.", "Tudo bem?", "Sim!", "Outra linha"]);
  });
  it("não corta palavras e respeita maxChars", () => {
    const text = "palavra ".repeat(100).trim();
    const parts = splitSentences(text, 50);
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(50);
      expect(p.split(" ").every((w) => w === "palavra")).toBe(true);
    }
    expect(parts.join(" ")).toBe(text);
  });
  it("palavra maior que o limite fica inteira", () => {
    expect(splitSentences("a supercalifragilistico b", 5)).toEqual(["a", "supercalifragilistico", "b"]);
  });
  it("reticências e pontuação solta", () => {
    expect(splitSentences("Então... vamos.")).toEqual(["Então...", "vamos."]);
    expect(splitSentences("Fim ...")).toEqual(["Fim ..."]);
  });
  it("texto vazio", () => {
    expect(splitSentences("  \n ")).toEqual([]);
  });
});

describe("stripAccents", () => {
  it("remove diacríticos", () => {
    expect(stripAccents("ação Ícone pão çà")).toBe("acao Icone pao ca");
  });
});
