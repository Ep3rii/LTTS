import { describe, expect, it } from "vitest";
import { DEFAULT_PREFS, validatePrefs } from "../../web/js/core/prefs.js";

describe("validatePrefs", () => {
  it("entradas inválidas devolvem os padrões", () => {
    for (const v of [undefined, null, 42, "x", [], true]) {
      expect(validatePrefs(v)).toEqual(DEFAULT_PREFS);
    }
  });

  it("devolve cópia (não o objeto padrão)", () => {
    const p = validatePrefs({});
    expect(p).not.toBe(DEFAULT_PREFS);
    p.speed = 2;
    expect(DEFAULT_PREFS.speed).toBe(1);
  });

  it("ignora chaves desconhecidas", () => {
    const p = validatePrefs({ foo: 1, __proto__x: 2, quality: "max" });
    expect(p).not.toHaveProperty("foo");
    expect(p.quality).toBe("max");
    expect(Object.keys(p).sort()).toEqual(Object.keys(DEFAULT_PREFS).sort());
  });

  it("valida enums (com caixa/espaços) e rejeita valores fora da lista", () => {
    expect(validatePrefs({ quality: " MAX " }).quality).toBe("max");
    expect(validatePrefs({ quality: "ultra" }).quality).toBe("balanced");
    expect(validatePrefs({ ocrLanguages: "eng" }).ocrLanguages).toBe("eng");
    expect(validatePrefs({ ocrLanguages: "eng+por" }).ocrLanguages).toBe("por+eng");
    expect(validatePrefs({ ocrLanguages: "deu" }).ocrLanguages).toBe("por+eng");
    expect(validatePrefs({ ttsEngine: "piper" }).ttsEngine).toBe("piper");
    expect(validatePrefs({ ttsEngine: 1 }).ttsEngine).toBe("system");
    expect(validatePrefs({ theme: "dark" }).theme).toBe("dark");
    expect(validatePrefs({ theme: "neon" }).theme).toBe("auto");
  });

  it("limita a velocidade a 0,5–2,0", () => {
    expect(validatePrefs({ speed: 5 }).speed).toBe(2);
    expect(validatePrefs({ speed: 0.1 }).speed).toBe(0.5);
    expect(validatePrefs({ speed: "1.25" }).speed).toBe(1.25);
    expect(validatePrefs({ speed: Number.NaN }).speed).toBe(1);
    expect(validatePrefs({ speed: Infinity }).speed).toBe(1);
    expect(validatePrefs({ speed: "rápido" }).speed).toBe(1);
    expect(validatePrefs({ speed: "" }).speed).toBe(1);
  });

  it("booleanos aceitam true/false (e 'true'/'false', 0/1)", () => {
    expect(validatePrefs({ pageDetection: false }).pageDetection).toBe(false);
    expect(validatePrefs({ dictionary: "false" }).dictionary).toBe(false);
    expect(validatePrefs({ autoSpeak: 1 }).autoSpeak).toBe(true);
    expect(validatePrefs({ saveHistory: "talvez" }).saveHistory).toBe(true);
  });

  it("systemVoice só string, limitada", () => {
    expect(validatePrefs({ systemVoice: "Microsoft Francisca" }).systemVoice).toBe("Microsoft Francisca");
    expect(validatePrefs({ systemVoice: 3 }).systemVoice).toBe("");
    expect(validatePrefs({ systemVoice: "x".repeat(1000) }).systemVoice).toHaveLength(500);
  });
});
