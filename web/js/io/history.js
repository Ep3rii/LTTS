// Histórico de leituras em IndexedDB (banco "ltts", store "readings"), sem bibliotecas.
import { matchesQuery, normalizeSearch, queryTerms } from "../core/search.js";

const DB_NAME = "ltts";
const DB_VERSION = 1;
const STORE = "readings";
export const HISTORY_LIMIT = 500;
const SOURCES = new Set(["camera", "image", "pdf", "batch", "share"]);

let dbPromise = null;
const thumbUrls = new Map(); // id -> object URL (revogada ao apagar)

function promisify(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new DOMException("Transação abortada", "AbortError"));
  });
}

/** Migrações por versão: cada entrada leva o banco da versão i para i+1. */
const MIGRATIONS = [
  // 0 -> 1
  (db) => {
    const store = db.createObjectStore(STORE, { keyPath: "id", autoIncrement: true });
    store.createIndex("createdAt", "createdAt");
  },
];

function openDb() {
  if (dbPromise) return dbPromise;
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("Este navegador não permite salvar o histórico (IndexedDB indisponível)."));
  }
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      for (let v = event.oldVersion; v < DB_VERSION; v++) MIGRATIONS[v](db, req.transaction);
    };
    req.onsuccess = () => {
      const db = req.result;
      // Outra aba abriu versão nova: fecha para não bloquear a migração.
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(new Error(`Não foi possível abrir o histórico: ${req.error?.message || req.error}`));
    };
    req.onblocked = () => {
      /* aguarda a outra aba fechar */
    };
  });
  return dbPromise;
}

/**
 * Miniatura guardada como { type, buffer: ArrayBuffer } — o WebKit (Safari em navegação
 * privada) recusa Blob em IndexedDB ("Error preparing Blob/File data..."). Registros antigos
 * com Blob continuam sendo lidos.
 */
function thumbBlob(thumb) {
  if (!thumb) return null;
  if (thumb instanceof Blob) return thumb;
  if (thumb.buffer instanceof ArrayBuffer) return new Blob([thumb.buffer], { type: thumb.type || "image/jpeg" });
  return null;
}

function toPublic(rec) {
  if (!rec) return null;
  let thumbnailUrl;
  const blob = thumbBlob(rec.thumbnail);
  if (blob) {
    thumbnailUrl = thumbUrls.get(rec.id);
    if (!thumbnailUrl) {
      thumbnailUrl = URL.createObjectURL(blob);
      thumbUrls.set(rec.id, thumbnailUrl);
    }
  }
  const { search, thumbnail, ...rest } = rec;
  return thumbnailUrl ? { ...rest, thumbnailUrl } : rest;
}

function revokeThumb(id) {
  const url = thumbUrls.get(id);
  if (url) {
    URL.revokeObjectURL(url);
    thumbUrls.delete(id);
  }
}

/** Salva uma leitura. Mantém no máximo 500 (apaga as mais antigas). Devolve o id. */
export async function addReading({ source = "image", title = "", text = "", confidence = null, thumbnail = null } = {}) {
  // Lido ANTES de abrir a transação (um await dentro dela a encerraria).
  let thumb = null;
  if (thumbnail instanceof Blob) {
    try {
      thumb = { type: thumbnail.type || "image/jpeg", buffer: await thumbnail.arrayBuffer() };
    } catch {
      thumb = null;
    }
  }
  const db = await openDb();
  const rec = {
    createdAt: Date.now(),
    source: SOURCES.has(source) ? source : "image",
    title: String(title || "").slice(0, 200),
    text: String(text || ""),
    confidence: Number.isFinite(confidence) ? Math.round(confidence * 10) / 10 : null,
    search: normalizeSearch(`${title || ""} ${text || ""}`),
  };
  if (thumb) rec.thumbnail = thumb;
  const tx = db.transaction(STORE, "readwrite");
  const store = tx.objectStore(STORE);
  const id = await promisify(store.add(rec));
  const count = await promisify(store.count());
  if (count > HISTORY_LIMIT) {
    let excess = count - HISTORY_LIMIT;
    const cursorReq = store.index("createdAt").openCursor(null, "next");
    await new Promise((resolve, reject) => {
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor || excess <= 0) return resolve();
        revokeThumb(cursor.primaryKey);
        cursor.delete();
        excess--;
        cursor.continue();
      };
      cursorReq.onerror = () => reject(cursorReq.error);
    });
  }
  await txDone(tx);
  return id;
}

/** Lista (mais recentes primeiro), filtrando por texto sem acento/caixa. */
export async function listReadings({ query = "", limit = 50, offset = 0 } = {}) {
  const db = await openDb();
  const terms = queryTerms(query);
  const tx = db.transaction(STORE, "readonly");
  const req = tx.objectStore(STORE).index("createdAt").openCursor(null, "prev");
  const out = [];
  let skipped = 0;
  await new Promise((resolve, reject) => {
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor || out.length >= limit) return resolve();
      const rec = cursor.value;
      if (matchesQuery(rec.search ?? normalizeSearch(`${rec.title} ${rec.text}`), terms)) {
        if (skipped < offset) skipped++;
        else out.push(toPublic(rec));
      }
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });
  return out;
}

export async function countReadings() {
  const db = await openDb();
  return promisify(db.transaction(STORE, "readonly").objectStore(STORE).count());
}

/** Leitura completa (inclui `thumbnail` Blob e `thumbnailUrl`). */
export async function getReading(id) {
  const db = await openDb();
  const rec = await promisify(db.transaction(STORE, "readonly").objectStore(STORE).get(Number(id)));
  if (!rec) return null;
  return { ...toPublic(rec), thumbnail: thumbBlob(rec.thumbnail) };
}

export async function deleteReading(id) {
  const db = await openDb();
  const tx = db.transaction(STORE, "readwrite");
  tx.objectStore(STORE).delete(Number(id));
  await txDone(tx);
  revokeThumb(Number(id));
}

export async function clearHistory() {
  const db = await openDb();
  const tx = db.transaction(STORE, "readwrite");
  tx.objectStore(STORE).clear();
  await txDone(tx);
  for (const id of [...thumbUrls.keys()]) revokeThumb(id);
}

/** Exporta tudo como JSON (sem miniaturas). */
export async function exportHistory() {
  const db = await openDb();
  const all = await promisify(db.transaction(STORE, "readonly").objectStore(STORE).getAll());
  all.sort((a, b) => b.createdAt - a.createdAt);
  const readings = all.map((r) => ({
    id: r.id,
    createdAt: new Date(r.createdAt).toISOString(),
    source: r.source,
    title: r.title,
    text: r.text,
    confidence: r.confidence,
  }));
  const json = JSON.stringify({ app: "LTTS", format: 1, exportedAt: new Date().toISOString(), readings }, null, 2);
  return new Blob([json], { type: "application/json" });
}

/** Fecha a conexão (testes). */
export async function closeHistory() {
  if (!dbPromise) return;
  const db = await dbPromise.catch(() => null);
  db?.close();
  dbPromise = null;
}
