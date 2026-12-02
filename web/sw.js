/* LTTS — service worker (clássico, na raiz de web/ para ter escopo "./").
 *
 * Caches:
 *   ltts-shell-<VERSION>  shell do app (HTML/CSS/JS/manifest/ícones). Trocado a cada deploy.
 *   ltts-models-v1        bibliotecas grandes (vendor/**) e modelos (models/**). Cache-first,
 *                         NÃO muda a cada deploy (não baixar ~100 MB de novo). offline.js gerencia.
 *   ltts-share            arquivos recebidos pelo Web Share Target (lidos e apagados por io/share.js).
 *
 * Nunca guarda respostas com erro (!ok), opacas ou parciais (206).
 */
"use strict";

// O workflow de deploy troca __BUILD__ pelo SHA curto do commit; em dev fica "__BUILD__".
const VERSION = "__BUILD__";
const SHELL_CACHE = `ltts-shell-${VERSION}`;
const MODELS_CACHE = "ltts-models-v1";
const SHARE_CACHE = "ltts-share";

const SCOPE = new URL("./", self.registration ? self.registration.scope : self.location.href);
const url = (path) => new URL(path, SCOPE).href;

// Lista explícita do shell (não há build). `npm run check` compara esta lista com os arquivos
// reais de web/js/** e web/css/** — se adicionar/remover um arquivo, atualize aqui.
const SHELL = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./favicon.ico",
  "./icons/icon.svg",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/maskable-512.png",
  "./icons/apple-touch-icon.png",
  // Tamanhos/hashes dos modelos (pequeno; versionado com o shell para "Dados offline" funcionar offline)
  "./models/manifest.json",
  // SHELL-FILES-BEGIN (css + js; mantido em sincronia com web/ por scripts/check.mjs)
  "./css/app.css",
  "./js/main.js",
  "./js/core/audio.js",
  "./js/core/dictionary.js",
  "./js/core/prefs.js",
  "./js/core/search.js",
  "./js/core/text.js",
  "./js/core/vote.js",
  "./js/io/history.js",
  "./js/io/image.js",
  "./js/io/offline.js",
  "./js/io/pdf.js",
  "./js/io/share.js",
  "./js/ocr/engine.js",
  "./js/ocr/pipeline.js",
  "./js/ocr/preprocess.js",
  "./js/ocr/preprocess.worker.js",
  "./js/tts/index.js",
  "./js/tts/piper.js",
  "./js/tts/piper.worker.js",
  "./js/tts/speech.js",
  "./js/ui/app.js",
  "./js/ui/camera.js",
  "./js/ui/dom.js",
  "./js/ui/history-tab.js",
  "./js/ui/images.js",
  "./js/ui/pdf-tab.js",
  "./js/ui/reading.js",
  "./js/ui/result.js",
  "./js/ui/settings.js",
  "./js/ui/speech.js",
  "./js/ui/store.js",
  "./js/ui/toast.js",
  // SHELL-FILES-END
];

const isModelAsset = (u) => u.pathname.startsWith(SCOPE.pathname + "vendor/") || u.pathname.startsWith(SCOPE.pathname + "models/");
const cacheable = (res) => res && res.ok && res.status === 200 && res.type === "basic";

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      // cache: "reload" ignora o cache HTTP do navegador (pega a versão do deploy atual).
      await cache.addAll(SHELL.map((p) => new Request(url(p), { cache: "reload" })));
      // Sem skipWaiting() automático: o app mostra "Nova versão disponível" e manda SKIP_WAITING.
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((k) => k.startsWith("ltts-shell-") && k !== SHELL_CACHE).map((k) => caches.delete(k)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.type === "SKIP_WAITING") self.skipWaiting();
  else if (data.type === "GET_VERSION") {
    const reply = { type: "VERSION", version: VERSION };
    if (event.ports && event.ports[0]) event.ports[0].postMessage(reply);
    else if (event.source) event.source.postMessage(reply);
  }
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const u = new URL(req.url);
  if (u.origin !== SCOPE.origin || !u.pathname.startsWith(SCOPE.pathname)) return; // outro site: não mexe

  if (req.method === "POST" && u.pathname === SCOPE.pathname + "share-target") {
    event.respondWith(receiveShare(req));
    return;
  }
  if (req.method !== "GET") return;
  // Páginas de teste do servidor de desenvolvimento: sempre rede.
  if (u.pathname.startsWith(SCOPE.pathname + "__test__/")) return;

  if (req.mode === "navigate") {
    event.respondWith(navigate(event));
  } else if (isModelAsset(u)) {
    event.respondWith(cacheFirst(req));
  } else {
    event.respondWith(staleWhileRevalidate(event));
  }
});

// Navegação: rede primeiro (pega o index.html novo); offline -> index.html do cache.
async function navigate(event) {
  const req = event.request;
  const cache = await caches.open(SHELL_CACHE);
  try {
    const res = await fetch(req);
    const u = new URL(req.url);
    if (cacheable(res) && (u.pathname === SCOPE.pathname || u.pathname === SCOPE.pathname + "index.html")) {
      event.waitUntil(cache.put(url("./index.html"), res.clone()));
    }
    return res;
  } catch (err) {
    const cached =
      (await cache.match(req, { ignoreSearch: true })) ||
      (await cache.match(url("./index.html"))) ||
      (await caches.match(url("./index.html"), { ignoreSearch: true }));
    if (cached) return cached;
    return new Response(
      "<!doctype html><meta charset=utf-8><title>LTTS</title><p>Sem conexão e o app ainda não foi salvo para uso offline. Conecte-se e abra o LTTS novamente.</p>",
      { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } },
    );
  }
}

// vendor/** e models/**: cache-first no ltts-models-v1 (também aceita o que estiver no shell).
async function cacheFirst(req) {
  const range = req.headers.get("range");
  const plain = range ? new Request(req.url, { credentials: req.credentials }) : req;
  let cached = await caches.match(plain, { ignoreVary: true });
  if (cached) return range ? rangeResponse(cached, range) : cached;
  let res;
  try {
    res = await fetch(plain);
  } catch {
    // Offline e fora do cache: erro de rede "limpo" (o WebKit trata respondWith rejeitado
    // como erro da página).
    return Response.error();
  }
  if (cacheable(res)) {
    const cache = await caches.open(MODELS_CACHE);
    try {
      await cache.put(plain, res.clone());
    } catch (err) {
      // Cota cheia etc.: segue sem cache (o app avisa em "Dados offline").
    }
  }
  return range && res.ok ? rangeResponse(res, range) : res;
}

// Demais arquivos do app: responde do cache e atualiza em segundo plano.
async function staleWhileRevalidate(event) {
  const req = event.request;
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match(req);
  const network = fetch(req)
    .then(async (res) => {
      if (cacheable(res)) await cache.put(req, res.clone());
      return res;
    })
    .catch(() => null);
  if (cached) {
    event.waitUntil(network);
    return cached;
  }
  const res = await network;
  return res || Response.error();
}

// Requisições com Range (ex.: <audio>/<video>) sobre uma resposta completa em cache.
async function rangeResponse(res, rangeHeader) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  const buf = await res.arrayBuffer();
  const size = buf.byteLength;
  let start = 0;
  let end = size - 1;
  if (m) {
    if (m[1] === "" && m[2] !== "") {
      start = Math.max(0, size - Number(m[2]));
    } else {
      start = Number(m[1] || 0);
      if (m[2] !== "") end = Math.min(Number(m[2]), size - 1);
    }
  }
  if (!m || start > end || start >= size) {
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  }
  const headers = new Headers(res.headers);
  headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
  headers.set("Content-Length", String(end - start + 1));
  return new Response(buf.slice(start, end + 1), { status: 206, statusText: "Partial Content", headers });
}

/* Web Share Target (Android). Formato combinado com js/io/share.js:
 *   cache "ltts-share", chave `<escopo>__share__/<n>-<nome codificado>` (n = 0, 1, ...),
 *   corpo = o arquivo; cabeçalhos: Content-Type = tipo do arquivo (ou application/octet-stream),
 *   X-Filename = encodeURIComponent(nome original), X-Shared-At = Date.now().
 *   Só arquivos são guardados (title/text do compartilhamento são ignorados).
 * Depois responde 303 para ./?tab=share.
 */
async function receiveShare(req) {
  let ok = true;
  try {
    const form = await req.formData();
    const cache = await caches.open(SHARE_CACHE);
    // Compartilhamento novo substitui um anterior não lido.
    for (const key of await cache.keys()) await cache.delete(key);
    const files = form.getAll("files").filter((f) => f && typeof f === "object" && "name" in f && f.size > 0);
    const now = String(Date.now());
    let n = 0;
    for (const file of files) {
      const name = file.name || `arquivo-${n}`;
      const key = url(`./__share__/${n}-${encodeURIComponent(name)}`);
      await cache.put(
        key,
        new Response(file, {
          headers: {
            "Content-Type": file.type || "application/octet-stream",
            "Content-Length": String(file.size),
            "X-Filename": encodeURIComponent(name),
            "X-Shared-At": now,
          },
        }),
      );
      n++;
    }
  } catch (err) {
    ok = false;
  }
  return Response.redirect(url(ok ? "./?tab=share" : "./?tab=share&error=1"), 303);
}
