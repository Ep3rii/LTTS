import { describe, expect, it } from "vitest";
import {
  applyEdgeFade,
  concatFloat32,
  encodeWav,
  floatToPcm16,
  parseWavHeader,
  pickVoice,
  rankVoices,
  silence,
} from "../../web/js/core/audio.js";

describe("concatFloat32", () => {
  it("junta na ordem", () => {
    const out = concatFloat32([Float32Array.from([1, 2]), new Float32Array(0), Float32Array.from([3])]);
    expect(Array.from(out)).toEqual([1, 2, 3]);
  });
});

describe("floatToPcm16", () => {
  it("converte e satura", () => {
    expect(Array.from(floatToPcm16(Float32Array.from([0, 1, -1, 2, -2, 0.5, NaN])))).toEqual([
      0, 32767, -32768, 32767, -32768, 16384, 0,
    ]);
  });
});

describe("encodeWav", () => {
  it("gera cabeçalho RIFF/PCM16 mono correto", () => {
    const buf = encodeWav([Float32Array.from([0, 0.5]), Float32Array.from([-0.5])], 22050);
    expect(buf.byteLength).toBe(44 + 6);
    const h = parseWavHeader(buf);
    expect(h).toEqual({ format: 1, channels: 1, sampleRate: 22050, bitsPerSample: 16, dataBytes: 6, samples: 3 });
    const view = new DataView(buf);
    expect(view.getUint32(4, true)).toBe(36 + 6);
    expect(view.getUint32(28, true)).toBe(44100);
    expect(view.getInt16(46, true)).toBe(16384);
    expect(view.getInt16(48, true)).toBe(-16384);
  });
  it("aceita Float32Array único e vazio", () => {
    expect(parseWavHeader(encodeWav(new Float32Array(0))).samples).toBe(0);
  });
  it("parseWavHeader rejeita lixo", () => {
    expect(parseWavHeader(new ArrayBuffer(10))).toBeNull();
  });
});

describe("silence / applyEdgeFade", () => {
  it("silêncio tem o nº certo de amostras", () => {
    expect(silence(0.2, 22050).length).toBe(4410);
  });
  it("fade zera as bordas e mantém o meio", () => {
    const s = applyEdgeFade(new Float32Array(1000).fill(1), 10);
    expect(s[0]).toBe(0);
    expect(s[999]).toBe(0);
    expect(s[500]).toBe(1);
  });
});

describe("rankVoices / pickVoice", () => {
  const voices = [
    { voiceURI: "en", name: "English", lang: "en-US", localService: true, default: true },
    { voiceURI: "pt-online", name: "Francisca Online (Natural)", lang: "pt-BR", localService: false },
    { voiceURI: "pt-pt", name: "Portugal", lang: "pt-PT", localService: true },
    { voiceURI: "pt-local", name: "Maria", lang: "pt_BR", localService: true },
  ];
  it("prefere pt-BR local, depois pt-BR online, depois pt-PT; ignora outros idiomas", () => {
    expect(rankVoices(voices).map((v) => v.voiceURI)).toEqual(["pt-local", "pt-online", "pt-pt"]);
  });
  it("respeita a voz escolhida, se existir", () => {
    expect(pickVoice(voices, { voiceURI: "en" }).voiceURI).toBe("en");
    expect(pickVoice(voices, { voiceURI: "sumiu" }).voiceURI).toBe("pt-local");
  });
  it("sem voz do idioma -> null", () => {
    expect(pickVoice([voices[0]])).toBeNull();
  });
});
