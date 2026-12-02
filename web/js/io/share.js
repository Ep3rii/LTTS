// Arquivos recebidos pelo Web Share Target (Android). O service worker, ao receber
// POST ./share-target, grava cada arquivo no cache "ltts-share":
//   chave:   new URL(`./__share__/${n}-${encodeURIComponent(file.name)}`, registration.scope)
//            (n = 0, 1, 2… na ordem recebida)
//   corpo:   o próprio File/Blob
//   headers: Content-Type = file.type || "application/octet-stream"
//            X-Filename   = encodeURIComponent(file.name)
// e redireciona para ./?tab=share. Aqui lemos, montamos File[] e apagamos do cache.

export const SHARE_CACHE = "ltts-share";

function parseKey(url) {
  const path = new URL(url).pathname;
  const i = path.lastIndexOf("/__share__/");
  if (i < 0) return null;
  const rest = path.slice(i + "/__share__/".length);
  const m = /^(\d+)-(.*)$/.exec(rest);
  const safeDecode = (s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  return m ? { n: Number(m[1]), name: safeDecode(m[2]) } : { n: Number.MAX_SAFE_INTEGER, name: safeDecode(rest) };
}

/** Lê e apaga do cache os arquivos compartilhados. [] se não houver. */
export async function takeSharedFiles() {
  if (typeof caches === "undefined") return [];
  if (!(await caches.has(SHARE_CACHE))) return [];
  const cache = await caches.open(SHARE_CACHE);
  const keys = await cache.keys();
  const items = [];
  for (const req of keys) {
    const info = parseKey(req.url);
    if (!info) continue;
    const res = await cache.match(req);
    if (!res) continue;
    let name = info.name;
    const header = res.headers.get("X-Filename");
    if (header) {
      try {
        name = decodeURIComponent(header);
      } catch {
        name = header;
      }
    }
    const blob = await res.blob();
    const type = (res.headers.get("Content-Type") || blob.type || "application/octet-stream").split(";")[0].trim();
    items.push({ n: info.n, file: new File([blob], name || `arquivo-${info.n + 1}`, { type, lastModified: Date.now() }) });
  }
  // Apaga tudo (inclusive chaves fora do formato) para não reprocessar.
  await caches.delete(SHARE_CACHE);
  items.sort((a, b) => a.n - b.n);
  return items.map((i) => i.file);
}
