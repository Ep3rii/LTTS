// Utilitários de áudio puros (sem DOM): WAV PCM16, concatenação de PCM e escolha de voz.
// Testados em tests/unit/audio.test.js.

/** Junta vários Float32Array num só. */
export function concatFloat32(chunks) {
  let length = 0;
  for (const c of chunks) length += c.length;
  const out = new Float32Array(length);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/** Converte amostras float (-1..1) em PCM16 little-endian com saturação. */
export function floatToPcm16(samples) {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    let s = samples[i];
    if (!(s === s)) s = 0; // NaN
    s = s < -1 ? -1 : s > 1 ? 1 : s;
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}

/**
 * Gera um arquivo WAV (RIFF, PCM16, mono) a partir de amostras float.
 * @param {Float32Array|Float32Array[]} samples
 * @param {number} sampleRate
 * @returns {ArrayBuffer}
 */
export function encodeWav(samples, sampleRate = 22050) {
  const pcm = floatToPcm16(Array.isArray(samples) ? concatFloat32(samples) : samples);
  const dataBytes = pcm.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const ascii = (offset, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true); // tamanho do bloco fmt
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits por amostra
  ascii(36, "data");
  view.setUint32(40, dataBytes, true);
  new Int16Array(buffer, 44).set(pcm);
  return buffer;
}

/** Lê o cabeçalho de um WAV PCM simples (para testes/validação). */
export function parseWavHeader(buffer) {
  const view = new DataView(buffer);
  const ascii = (o, n) => String.fromCharCode(...new Uint8Array(buffer, o, n));
  if (buffer.byteLength < 44 || ascii(0, 4) !== "RIFF" || ascii(8, 4) !== "WAVE") return null;
  return {
    format: view.getUint16(20, true),
    channels: view.getUint16(22, true),
    sampleRate: view.getUint32(24, true),
    bitsPerSample: view.getUint16(34, true),
    dataBytes: view.getUint32(40, true),
    samples: view.getUint32(40, true) / 2,
  };
}

/** Silêncio de `seconds` segundos. */
export function silence(seconds, sampleRate = 22050) {
  return new Float32Array(Math.max(0, Math.round(seconds * sampleRate)));
}

/** Fade-in/out curto (in place) para evitar estalos nas emendas entre frases. */
export function applyEdgeFade(samples, fadeSamples = 64) {
  const n = Math.min(fadeSamples, Math.floor(samples.length / 2));
  for (let i = 0; i < n; i++) {
    const g = i / n;
    samples[i] *= g;
    samples[samples.length - 1 - i] *= g;
  }
  return samples;
}

/** "pt_BR" / "PT-br" -> "pt-br" */
export function normalizeLang(lang) {
  return String(lang || "").replace(/_/g, "-").toLowerCase();
}

/**
 * Ordena vozes (formato SpeechSynthesisVoice: {voiceURI, name, lang, localService, default})
 * da melhor para a pior para o idioma pedido: idioma exato > mesmo idioma-base;
 * localService (offline) > online; depois a voz padrão do sistema.
 */
export function rankVoices(voices, lang = "pt-BR") {
  const want = normalizeLang(lang);
  const base = want.split("-")[0];
  const score = (v) => {
    const l = normalizeLang(v.lang);
    let s = 0;
    if (l === want) s += 100;
    else if (l.split("-")[0] === base) s += want === "pt-br" && l === "pt-pt" ? 40 : 50;
    else return -1;
    if (v.localService) s += 20;
    if (v.default) s += 5;
    if (/natural|neural|premium|enhanced|aprimorad/i.test(v.name || "")) s += 3;
    return s;
  };
  return voices
    .map((v, i) => ({ v, s: score(v), i }))
    .filter((x) => x.s >= 0)
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.v);
}

/** Melhor voz: a de `voiceURI` se existir; senão a primeira de rankVoices; senão null. */
export function pickVoice(voices, { voiceURI = "", lang = "pt-BR" } = {}) {
  if (voiceURI) {
    const exact = voices.find((v) => v.voiceURI === voiceURI);
    if (exact) return exact;
  }
  return rankVoices(voices, lang)[0] || null;
}
