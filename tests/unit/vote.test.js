import { describe, expect, it } from "vitest";
import { linesToText, voteLines } from "../../web/js/core/vote.js";

const box = (x0, y0, x1, y1) => ({ x0, y0, x1, y1 });
function word(text, confidence, x0, y0 = 0, h = 20) {
  return { text, confidence, bbox: box(x0, y0, x0 + text.length * 10, y0 + h) };
}
function line(words, y0 = 0) {
  const ws = words.map(([t, c, x]) => word(t, c, x, y0));
  const conf = ws.reduce((s, w) => s + w.confidence * w.text.length, 0) / ws.reduce((s, w) => s + w.text.length, 0);
  return {
    text: ws.map((w) => w.text).join(" "),
    confidence: conf,
    bbox: box(Math.min(...ws.map((w) => w.bbox.x0)), y0, Math.max(...ws.map((w) => w.bbox.x1)), y0 + 20),
    words: ws,
  };
}

describe("voteLines", () => {
  it("passe único devolve as mesmas linhas", () => {
    const p = { lines: [line([["Olá", 90, 0], ["mundo", 80, 40]], 0)] };
    const r = voteLines([p]);
    expect(linesToText(r.lines)).toBe("Olá mundo");
    expect(r.confidence).toBeCloseTo((90 * 3 + 80 * 5) / 8, 5);
  });

  it("escolhe palavra a palavra a de maior confiança", () => {
    const a = { lines: [line([["O", 95, 0], ["rato", 40, 20], ["roeu", 90, 70]], 0)] };
    const b = { lines: [line([["0", 30, 0], ["gato", 85, 20], ["roeu", 92, 70]], 2)] };
    const r = voteLines([a, b]);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0].text).toBe("O gato roeu");
    // "roeu" igual nos dois passes: fica a palavra do passe de referência
    expect(r.lines[0].words.map((w) => w.pass)).toEqual([0, 1, 0]);
  });

  it("com 3 passes, a concordância de dois vence um único passe mais confiante", () => {
    const a = { lines: [line([["Às", 70, 0], ["vezes", 90, 40]], 0)] };
    const b = { lines: [line([["Às", 60, 0], ["vezes", 90, 40]], 0)] };
    const c = { lines: [line([["As", 95, 0], ["vezes", 90, 40]], 0)] };
    expect(voteLines([a, b, c]).lines[0].text).toBe("Às vezes");
  });

  it("associa cada linha ao grupo de maior sobreposição (sem duplicar linhas)", () => {
    const a = { lines: [line([["lixo", 20, 0]], -6), line([["texto", 90, 0]], 12)] };
    const b = { lines: [line([["texto", 92, 0]], 12)] };
    const r = voteLines([a, b], { minLineConfidence: 10 });
    expect(r.lines.map((l) => l.text)).toEqual(["lixo", "texto"]);
  });

  it("empate fica com o passe de referência (índice 0)", () => {
    const a = { lines: [line([["ação", 80, 0]], 0)] };
    const b = { lines: [line([["acao", 80, 0]], 0)] };
    expect(voteLines([a, b]).lines[0].text).toBe("ação");
  });

  it("linha faltando num passe: entra se confiança ≥ mínimo", () => {
    const a = { lines: [line([["primeira", 90, 0]], 0), line([["segunda", 70, 0]], 40)] };
    const b = { lines: [line([["primeira", 88, 0]], 0)] };
    const r = voteLines([a, b]);
    expect(linesToText(r.lines)).toBe("primeira\nsegunda");
  });

  it("linha só num passe e fraca é descartada", () => {
    const a = { lines: [line([["texto", 90, 0]], 0)] };
    const b = { lines: [line([["texto", 90, 0]], 0), line([["~;:", 12, 0]], 60)] };
    expect(linesToText(voteLines([a, b]).lines)).toBe("texto");
    expect(linesToText(voteLines([a, b], { minLineConfidence: 10 }).lines)).toBe("texto\n~;:");
  });

  it("linha que só existe no 2º passe entra na posição certa (por y)", () => {
    const a = { lines: [line([["um", 90, 0]], 0), line([["tres", 90, 0]], 80)] };
    const b = { lines: [line([["um", 90, 0]], 0), line([["dois", 90, 0]], 40), line([["tres", 90, 0]], 80)] };
    expect(linesToText(voteLines([a, b]).lines)).toBe("um\ndois\ntres");
  });

  it("palavras segmentadas diferente: usa o grupo de maior confiança", () => {
    const a = { lines: [line([["guarda", 50, 0], ["chuva", 50, 70]], 0)] };
    const b = { lines: [{ ...line([["guarda-chuva", 90, 0]], 0) }] };
    expect(voteLines([a, b]).lines[0].text).toBe("guarda-chuva");
  });

  it("preserva a ordem de leitura do passe de referência (duas colunas)", () => {
    // coluna esquerda (x 0..100) linhas y=0,40 ; coluna direita (x 300..) y=0,40 — tesseract lê coluna a coluna
    const p = {
      lines: [
        line([["esq1", 90, 0]], 0),
        line([["esq2", 90, 0]], 40),
        line([["dir1", 90, 300]], 0),
        line([["dir2", 90, 300]], 40),
      ],
    };
    expect(linesToText(voteLines([p, p]).lines)).toBe("esq1\nesq2\ndir1\ndir2");
  });

  it("linha partida em pedaços num passe e inteira no outro: não duplica", () => {
    const a = { lines: [line([["Ontem", 90, 0], ["à", 90, 60]], 0), line([["brilhavam", 90, 300]], 0)] };
    const b = { lines: [line([["Ontem", 85, 0], ["à", 85, 60], ["noite", 80, 120], ["brilhavam", 85, 300]], 1)] };
    const r = voteLines([a, b]);
    expect(r.lines.map((l) => l.text)).toEqual(["Ontem à noite brilhavam"]);
  });

  it("linha extra de outro passe sobre uma linha votada é descartada (duplicata)", () => {
    const a = { lines: [line([["texto", 90, 0], ["bom", 90, 60]], 0)] };
    const b = { lines: [line([["texto", 90, 0], ["bom", 90, 60]], 0)] };
    const c = { lines: [{ ...line([["texto", 80, 0], ["bom", 80, 60]], 0), bbox: box(0, -30, 90, 25) }] };
    expect(linesToText(voteLines([a, b, c]).lines)).toBe("texto bom");
  });

  it("palavra vista por um só passe numa linha lida por vários: exige confiança ≥ 60", () => {
    const a = { lines: [line([["-", 49, 0], ["Maria", 96, 20]], 0)] };
    const b = { lines: [line([["Maria", 96, 20]], 0)] };
    expect(voteLines([a, b]).lines[0].text).toBe("Maria");
    const d = { lines: [line([["Maria", 96, 100]], 0)] };
    const c = { lines: [line([["estrelas", 90, 0], ["Maria", 96, 100]], 0)] };
    expect(voteLines([d, c]).lines[0].text).toBe("estrelas Maria");
  });

  it("entradas vazias/inválidas", () => {
    expect(voteLines([])).toEqual({ lines: [], confidence: 0 });
    expect(voteLines(undefined)).toEqual({ lines: [], confidence: 0 });
    expect(voteLines([{ lines: [] }, { lines: [{ text: "  ", confidence: 90, bbox: box(0, 0, 1, 1) }] }]).lines).toEqual([]);
    expect(voteLines([{}, { lines: [line([["oi", 90, 0]], 0)] }]).lines[0].text).toBe("oi");
  });

  it("linha sem words usa o texto da linha", () => {
    const p = { lines: [{ text: "sem palavras", confidence: 77, bbox: box(0, 0, 100, 20) }] };
    const r = voteLines([p]);
    expect(r.lines[0].text).toBe("sem palavras");
    expect(r.confidence).toBeCloseTo(77);
  });
});

describe("linesToText", () => {
  it("junta com quebra de linha e ignora vazias", () => {
    expect(linesToText([{ text: "a \n" }, { text: "" }, { text: "b" }])).toBe("a\nb");
    expect(linesToText(null)).toBe("");
  });
});
