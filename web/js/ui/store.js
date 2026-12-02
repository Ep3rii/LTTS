// Preferências (persistidas em localStorage, validadas por core/prefs.js) e estado de UI.
import { DEFAULT_PREFS, validatePrefs } from "../core/prefs.js";

const PREFS_KEY = "ltts.prefs.v1";
const UI_KEY = "ltts.ui.v1";

function readJson(key) {
  try {
    const raw = localStorage.getItem(key);
    const data = raw ? JSON.parse(raw) : null;
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

function writeJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // armazenamento indisponível (modo privado/bloqueado): segue sem salvar
  }
}

function safeValidate(obj) {
  try {
    return validatePrefs({ ...DEFAULT_PREFS, ...obj });
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

let prefs = safeValidate(readJson(PREFS_KEY));
const listeners = new Set();

export function getPrefs() {
  return prefs;
}

export function setPrefs(patch) {
  const prev = prefs;
  prefs = safeValidate({ ...prefs, ...patch });
  writeJson(PREFS_KEY, prefs);
  for (const fn of listeners) {
    try {
      fn(prefs, prev);
    } catch (err) {
      console.error(err);
    }
  }
  return prefs;
}

export function onPrefsChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// Estado de interface que não faz parte do schema de preferências (última aba, dicas vistas).
const ui = readJson(UI_KEY);

export function getUi(key, fallback) {
  return key in ui ? ui[key] : fallback;
}

export function setUi(key, value) {
  ui[key] = value;
  writeJson(UI_KEY, ui);
}
