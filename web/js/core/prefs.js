// Preferências do usuário: valores padrão e validação (sem acesso a localStorage).

export const DEFAULT_PREFS = Object.freeze({
  ocrLanguages: "por+eng", // "por" | "eng" | "por+eng"
  quality: "balanced", // "fast" (1 passe) | "balanced" (até 2) | "max" (3 passes)
  pageDetection: true,
  dictionary: true,
  ttsEngine: "system", // "system" | "piper"
  systemVoice: "", // voiceURI; "" = melhor voz pt-BR disponível
  speed: 1.0, // 0.5–2.0
  autoSpeak: false,
  saveHistory: true,
  theme: "auto", // "auto" | "light" | "dark"
});

const ENUMS = {
  ocrLanguages: ["por", "eng", "por+eng"],
  quality: ["fast", "balanced", "max"],
  ttsEngine: ["system", "piper"],
  theme: ["auto", "light", "dark"],
};

const LANG_ALIASES = { "eng+por": "por+eng", pt: "por", "pt-br": "por", en: "eng" };

/** Devolve um objeto completo e válido: ignora chaves desconhecidas, corrige tipos e limita faixas. */
export function validatePrefs(obj) {
  const src = obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {};
  const out = { ...DEFAULT_PREFS };

  for (const [key, allowed] of Object.entries(ENUMS)) {
    let v = src[key];
    if (typeof v !== "string") continue;
    v = v.trim().toLowerCase();
    if (key === "ocrLanguages") v = LANG_ALIASES[v] ?? v;
    if (allowed.includes(v)) out[key] = v;
  }

  for (const key of ["pageDetection", "dictionary", "autoSpeak", "saveHistory"]) {
    const v = src[key];
    if (typeof v === "boolean") out[key] = v;
    else if (v === "true" || v === 1) out[key] = true;
    else if (v === "false" || v === 0) out[key] = false;
  }

  if (typeof src.systemVoice === "string") out.systemVoice = src.systemVoice.slice(0, 500);

  const speed = typeof src.speed === "string" && src.speed.trim() !== "" ? Number(src.speed) : src.speed;
  if (typeof speed === "number" && Number.isFinite(speed)) {
    out.speed = Math.round(Math.min(2, Math.max(0.5, speed)) * 100) / 100;
  }

  return out;
}
