# LTTS 3.0 — PWA: arquitetura e contratos

LTTS lê texto (OCR) de **câmera, imagens e PDFs** e o **fala em voz alta**. Tudo roda
**dentro do navegador do aparelho** (celular ou PC): nenhum dado sai do aparelho e não existe
servidor de aplicação. O GitHub Pages só entrega arquivos estáticos; depois do 1º acesso o
service worker guarda tudo e o app funciona **offline**. Instalável (PWA).

A versão anterior (Python/FastAPI/EasyOCR) está preservada na tag `v2.0.0` (release v2.0.0).

## Decisões (do usuário)

- Substituir o backend Python por PWA; manter a qualidade do OCR com Tesseract.js +
  **tessdata_best (por+eng)**, **multi-passe com votação**, **correção por dicionário pt-BR**,
  **detecção/recorte de página** (perspectiva, sombra/reflexo, deskew).
- Voz: **vozes do sistema (Web Speech API)** por padrão + **Piper pt-BR (Faber)** opcional, 100% offline.
- Modelos **commitados no repositório** (`web/models/`), servidos pelo próprio Pages.
- Recursos: leitura contínua da câmera (lanterna, tela ligada), PDF, imagens em lote,
  **histórico local** (IndexedDB).
- PWA: offline + instalável, **compartilhar para o LTTS** (Web Share Target, Android),
  **aviso de nova versão**, **atalhos do ícone**.

## Regras gerais

- **Sem build**: HTML + CSS + JavaScript ES2022 em módulos nativos (`<script type="module">`),
  rodando direto do `web/`. Sem frameworks. Bibliotecas de terceiros só de `web/vendor/`.
- **Nenhuma requisição a outro domínio** em runtime (sem CDN, fontes web, analytics).
  Todas as URLs são **relativas** (o site vive em `https://ep3rii.github.io/LTTS/`; em dev,
  `http://127.0.0.1:8080/LTTS/` via `npm run serve`). Use `new URL("./x", import.meta.url)`
  ou `new URL("./x", document.baseURI)`.
- Sem cross-origin isolation (o Pages não permite COOP/COEP): **ONNX Runtime com
  `numThreads = 1`**; nada depende de `SharedArrayBuffer`.
- Trabalho pesado em **Web Workers** (OCR, pré-processamento OpenCV, Piper, pdf.js) para a
  interface não travar no celular.
- Textos da interface em **português do Brasil**; acessível (labels, `aria-live`, foco visível,
  alvos de toque ≥ 48px); tema claro/escuro (`prefers-color-scheme`).
- Módulos puros (sem DOM) ficam em `web/js/core/` e têm testes unitários (Vitest, ambiente
  node). Código com DOM fica em `web/js/ui/`.
- Compatibilidade mínima: Chrome/Edge 110+, Android Chrome 110+, Safari/iOS 16.4+,
  Firefox 115+ (Share Target e lanterna só onde o navegador suporta — esconder se não houver).

## Estrutura

```
web/                       # raiz publicada no GitHub Pages
  index.html
  manifest.webmanifest
  sw.js                    # service worker (na raiz para ter escopo ./)
  icons/                   # icon.svg, icon-192.png, icon-512.png, maskable-512.png, apple-touch-icon.png
  css/app.css
  js/
    main.js                # bootstrap: registra SW, aviso de atualização, abas, share target
    core/                  # SEM DOM — testável em node
      text.js              # classifyText, similarity, splitSentences, normalizeWhitespace
      vote.js              # votação multi-passe (linhas/palavras)
      dictionary.js        # corretor pt-BR (SymSpell) para palavras de baixa confiança
      prefs.js             # schema/defaults/validação das preferências (sem localStorage direto)
    ocr/
      engine.js            # cliente: cria/gerencia o worker do Tesseract
      preprocess.js        # cliente do worker OpenCV
      preprocess.worker.js # OpenCV.js: página, perspectiva, iluminação, deskew, variantes
      pipeline.js          # orquestra: preprocess -> N passes -> votação -> dicionário
    tts/
      speech.js            # Web Speech API (vozes do sistema)
      piper.js             # cliente do worker Piper (streaming de PCM, AudioContext, WAV)
      piper.worker.js      # piper_phonemize (WASM) + onnxruntime-web
      index.js             # fachada: speak/stop/queue/exportWav, escolha do motor
    io/
      image.js             # carregar arquivo/blob -> ImageBitmap/canvas com EXIF, reduzir
      pdf.js               # pdf.js: páginas -> texto embutido ou imagem para OCR
      history.js           # IndexedDB
      offline.js           # status/baixar/remover dados offline (Cache Storage), storage.persist()
      share.js             # lê arquivos recebidos pelo Share Target (Cache 'ltts-share')
    ui/
      app.js, camera.js, images.js, pdf-tab.js, history-tab.js, result.js,
      settings.js, toast.js, dom.js
  vendor/                  # bibliotecas (geradas por `npm run vendor`, commitadas)
    tesseract/{tesseract.esm.min.js, worker.min.js, core/tesseract-core-{simd-,}lstm.wasm.js}
    pdfjs/{pdf.min.mjs, pdf.worker.min.mjs, cmaps/, standard_fonts/}
    ort/{ort.wasm.min.mjs, ort-wasm-simd-threaded.mjs, ort-wasm-simd-threaded.wasm}
    opencv/opencv.js
    piper/{piper_phonemize.mjs, piper_phonemize.wasm, piper_phonemize.data}
  models/                  # modelos (commitados)
    tesseract/{por,eng}.traineddata.gz   # tessdata_best (LSTM float)
    piper/pt_BR-faber-medium.onnx(.json)
    dict/pt_br_50k.txt                   # "palavra frequência" por linha (FrequencyWords, CC-BY-SA 4.0)
    manifest.json                        # {files:[{path,bytes,sha256}]}
scripts/  vendor.mjs, serve.mjs, icons.mjs, check.mjs
tests/    unit/*.test.js (Vitest)   e2e/*.spec.js (Playwright)
.github/workflows/pages.yml
```

## Fatos verificados (não re-investigar)

- `tesseract.esm.min.js` exporta **default** → `const { createWorker } = (await import(...)).default`.
- **Não usar o núcleo `relaxedsimd`** (falta `DotProductSSE` para os modelos float do
  tessdata_best). Passar `corePath` apontando para o **arquivo** `tesseract-core-simd-lstm.wasm.js`
  e, se o navegador não suportar WASM SIMD (`WebAssembly.validate` de um módulo SIMD mínimo),
  `tesseract-core-lstm.wasm.js`.
- Config que funcionou (Edge, 2026-12): `createWorker(["por","eng"], 1 /* OEM LSTM */, { workerPath,
  corePath, langPath: "<base>/models/tesseract/", gzip: true, cacheMethod: "none",
  workerBlobURL: false })`. Leu "Olá mundo, leitura de ação" com conf 95 em ~0,7 s.
  `cacheMethod: "none"` porque o cache é do service worker (não duplicar no IndexedDB).
- Piper no navegador funcionou: `createPiperPhonemize({print, printErr, locateFile})` de
  `vendor/piper/piper_phonemize.mjs`, depois
  `module.callMain(["-l", cfg.espeak.voice /* "pt-br" */, "--input", JSON.stringify([{text}]),
  "--espeak_data", "/espeak-ng-data"])`; o `print` recebe JSON com `phoneme_ids`.
  ONNX: `ort.env.wasm.wasmPaths = <base>/vendor/ort/`, `numThreads = 1`,
  feeds `input` int64 [1,N], `input_lengths` int64 [1], `scales` float32 [noise_scale,
  length_scale, noise_w] (de `cfg.inference`; `length_scale /= speed`); sem `sid` (1 locutor).
  Saída `output` Float32 PCM, `cfg.audio.sample_rate` = 22050. Carga ~2,2 s, 1,65 s de áudio em ~0,33 s (PC).
  Atenção: `createPiperPhonemize` é uma fábrica Emscripten — criar **um módulo por chamada**
  é o que o pacote original faz (callMain encerra o programa); reutilizar exige cuidado.
- O pacote npm `phonemizer` NÃO serve (só tem dados de inglês).

## Contratos dos módulos

### `js/core/text.js`
```js
export const TEXT_TYPES = { empty: "Nenhum texto", word: "Palavra única", sentence: "Frase", paragraph: "Parágrafo" };
export function classifyText(text): "empty"|"word"|"sentence"|"paragraph"
  // 0 palavras -> empty; 1 -> word; 2–10 e ≤1 linha não vazia -> sentence; senão paragraph
export function normalizeWhitespace(text): string // \r\n->\n, tira espaços finais, colapsa 3+ linhas vazias em 1 vazia
export function similarity(a, b): number          // 0..1, Dice de bigramas sobre texto normalizado (minúsculas, sem acento, sem pontuação)
export function splitSentences(text, maxChars = 300): string[] // por frase/linha, sem cortar palavras, sem vazios
```

### `js/core/vote.js`
Entrada: resultados de N passes **sobre imagens de mesma geometria** (variantes do mesmo
recorte). Cada passe: `{ lines: [{ text, confidence (0–100), bbox:{x0,y0,x1,y1},
words:[{ text, confidence, bbox }] }] }`.
```js
export function voteLines(passes, { minLineConfidence = 30 } = {}): { lines, confidence }
  // agrupa linhas de passes diferentes por sobreposição vertical (IoU em y ≥ 0.5 e sobreposição
  // horizontal > 0); para cada grupo, alinha palavras por sobreposição em x e escolhe, palavra a
  // palavra, a de maior confiança (empate: a do passe de referência, índice 0); linhas presentes
  // só num passe entram se a confiança ≥ minLineConfidence. Ordena por y, depois x.
  // confidence = média ponderada pelo nº de caracteres.
export function linesToText(lines): string
```

### `js/core/dictionary.js`
```js
export function parseFrequencyList(text): Map<string, number>   // "palavra 1234" por linha, minúsculas
export class Corrector {
  constructor(freqMap, { maxEditDistance = 2, prefixLength = 7 } = {})
  lookup(word): { term, distance, count } | null   // SymSpell (deletes) + Damerau-Levenshtein,
     // com custo reduzido para confusões típicas de OCR (rn↔m, cl↔d, li↔h, vv↔w, 0↔o, 1↔l/i, 5↔s, 8↔b, ç↔c, acentos)
  correctWord(word, confidence, { threshold = 75 } = {}): string
     // só corrige se: confiança < threshold, só letras (com acentos), len ≥ 3, palavra (minúscula, sem acento)
     // não está no dicionário; prefere candidato de menor distância e maior frequência;
     // restaura acentos (ex.: "acao" -> "ação"); preserva caixa (Título, MAIÚSCULA) e pontuação ao redor.
  correctLines(lines, opts): lines   // aplica em words[] e recompõe line.text; marca word.corrected = true
}
```
Deve construir o índice de 50k palavras em < 1,5 s e < 150 MB no desktop (medir; se não
couber, usar `maxEditDistance = 1` para palavras < 6 letras). Construção feita no worker de OCR
ou sob demanda, uma vez.

### `js/core/prefs.js`
```js
export const DEFAULT_PREFS = {
  ocrLanguages: "por+eng",        // "por" | "eng" | "por+eng"
  quality: "balanced",            // "fast" (1 passe) | "balanced" (até 2) | "max" (3 passes)
  pageDetection: true, dictionary: true,
  ttsEngine: "system",            // "system" | "piper"
  systemVoice: "",                // voiceURI; "" = melhor voz pt-BR disponível
  speed: 1.0,                     // 0.5–2.0
  autoSpeak: false, saveHistory: true,
  theme: "auto",
};
export function validatePrefs(obj): typeof DEFAULT_PREFS   // ignora chaves desconhecidas, limita faixas
```
(O UI persiste em `localStorage` com try/catch, chave `ltts.prefs.v1`.)

### `js/ocr/preprocess.js` (cliente) + `preprocess.worker.js` (OpenCV.js)
O worker carrega `vendor/opencv/opencv.js` com `importScripts` (worker clássico) e espera o
runtime (`cv.onRuntimeInitialized` ou `cv` como Promise, conforme a build — verificar).
```js
export async function preprocess(imageBitmapOrImageData, {
  pageDetection = true, variants = 3, maxSide = 3000, signal } = {})
 -> { base: ImageBitmap|ImageData, variants: [{ name, image }], info: { pageFound, angle, scale, inverted, ms } }
```
Passos: redimensiona para ≤ maxSide → **detecção de página** (Canny + contornos, maior
quadrilátero convexo com ≥ 20% da área e ângulos plausíveis → `warpPerspective` para retângulo
com proporção estimada) → cinza → **correção de iluminação** (fundo estimado por
`morphologyEx(CLOSE)`/blur grande, divisão normalizada: remove sombra e gradiente de reflexo) →
**deskew** (minAreaRect/Hough do texto, corrige só 0,5°–30°) → **upscale** se a altura mediana dos
componentes de texto for < 20 px (alvo ~30 px, limite 4000 px) → CLAHE leve.
Variantes (mesma geometria): `gray` (normalizada), `adaptive` (binarização adaptativa Gaussian
ou Sauvola, janela proporcional à altura do texto), `otsu-or-inverted` (se fundo escuro/texto claro
→ inverte e binariza Otsu; senão Otsu). `variants` limita quantas gerar (1 = só `gray`).
Falha do OpenCV (memória etc.) → devolve a imagem original como única variante (nunca quebra o OCR).

### `js/ocr/engine.js`
```js
export async function getOcrEngine({ languages = "por+eng", onProgress } = {}) -> OcrEngine (singleton por idiomas)
class OcrEngine {
  async recognize(image, { signal } = {}) -> { text, confidence, lines:[{text, confidence, bbox, words:[...]}], ms }
     // tesseract.js v7: worker.recognize(image, {}, { blocks: true }) e achata blocks->paragraphs->lines->words
  async terminate()
}
export function supportsSimd(): boolean
```
Progresso do carregamento (download do modelo) via `logger` do tesseract.js → `onProgress({ stage, progress })`.

### `js/ocr/pipeline.js`
```js
export async function readImage(source /* Blob|File|ImageBitmap|HTMLCanvasElement|ImageData */, {
  prefs, signal, onProgress, fastPath = false /* câmera contínua: 1 passe, sem página */ })
 -> { text, textType, confidence, lines, passes: n, corrected: n, preview: Blob(PNG da variante gray), info, ms }
```
`quality`: fast → 1 passe (`gray`); balanced → passe `gray`, e só roda o 2º (`adaptive`) se
confiança < 85; max → 3 variantes. Votação com `voteLines`; depois dicionário (se `prefs.dictionary`
e o idioma incluir `por`). `signal` cancela entre passes.

### `js/tts/index.js`
```js
export async function listVoices() -> [{ id, name, lang, engine: "system"|"piper", offline: bool, installed: bool }]
export async function speak(text, { engine, voiceId, speed, onStart, onEnd, onError, signal })
export function stop()
export function isSpeaking(): boolean
export async function synthesizeWav(text, { speed }) -> Blob   // só Piper (Web Speech não exporta áudio)
export async function piperStatus() -> { installed: bool, bytes, downloading: bool }
```
- **system**: `speechSynthesis` com a voz escolhida (ou a melhor `pt-BR`, preferindo
  `localService === true`), `rate = speed`; contornar bugs conhecidos (Chrome para falas longas
  após ~15 s → falar por frases com `splitSentences`; `voiceschanged` assíncrono; iOS exige gesto).
- **piper**: worker sintetiza por frase e envia PCM Float32 por mensagem à medida que fica pronto;
  o cliente toca em sequência com `AudioContext` (sem esperar o texto todo) e acumula para WAV.
  Exige o modelo em cache (`offline.js`); se não estiver, `speak` lança erro com mensagem pt-BR
  orientando a baixar a voz em Configurações.

### `js/io/image.js`
```js
export async function loadImage(blob) -> ImageBitmap   // createImageBitmap(blob, { imageOrientation: "from-image" }) com fallback via <img>
export async function downscale(bitmap, maxSide = 3000) -> ImageBitmap
export async function toBlob(bitmapOrCanvas, type = "image/jpeg", quality = 0.9) -> Blob
export function isPdf(file) -> boolean                  // tipo ou assinatura %PDF-
```

### `js/io/pdf.js`
```js
export async function openPdf(blob) -> { pages: n, iterate({ signal, forceOcr, scale }) : AsyncIterable<{ index, number, text?, image? }> , close() }
  // pdf.js legacy em worker (GlobalWorkerOptions.workerSrc = vendor/pdfjs/pdf.worker.min.mjs; cMapUrl,
  // standardFontDataUrl locais). Texto embutido se ≥ 20 caracteres úteis e !forceOcr; senão
  // renderiza (escala 2, limite 16 MP) e devolve `image` (ImageBitmap) para o pipeline de OCR.
  // PDF com senha/corrompido -> Error com mensagem pt-BR.
```

### `js/io/history.js` (IndexedDB `ltts`, store `readings`)
```js
export async function addReading({ source: "camera"|"image"|"pdf"|"batch"|"share", title, text, confidence, thumbnail? /* Blob ≤ 30 KB */ }) -> id
export async function listReadings({ query = "", limit = 50, offset = 0 } = {}) -> [{ id, createdAt, source, title, text, confidence, thumbnailUrl? }]
export async function getReading(id); export async function deleteReading(id); export async function clearHistory()
export async function exportHistory() -> Blob (JSON)
// limite 500 leituras (apaga as mais antigas). Busca por texto sem acento/caixa.
```

### `js/io/offline.js`
```js
export const OCR_ASSETS, PIPER_ASSETS   // listas de URLs relativas (vendor + models)
export async function status() -> { ocr: { cached, bytes }, piper: { cached, bytes }, usage, quota, persisted }
export async function download(group: "ocr"|"piper", { onProgress, signal })   // fetch + cache.put no cache 'ltts-models-v1'
export async function remove(group)
export async function requestPersist() -> boolean
```
Os modelos ficam no cache **`ltts-models-v1`** (não muda a cada deploy — não baixa ~130 MB de novo).

### `js/io/share.js`
```js
export async function takeSharedFiles() -> File[]  // lê e apaga do cache 'ltts-share' o que o SW guardou
```

## PWA

- `manifest.webmanifest`: `name` "LTTS — Leitor de Texto", `short_name` "LTTS",
  `start_url` "./?source=pwa", `scope` "./", `id` "./", `display` "standalone",
  `theme_color`/`background_color`, ícones (192, 512, maskable 512), `lang` "pt-BR",
  `shortcuts`: Câmera `./?tab=camera`, Imagens `./?tab=images`, PDF `./?tab=pdf`,
  Histórico `./?tab=history`;
  `share_target`: `{ action: "./share-target", method: "POST", enctype: "multipart/form-data",
  params: { title, text, files: [{ name: "files", accept: ["image/*", "application/pdf"] }] } }`.
- `sw.js` (clássico, na raiz de `web/`):
  - `const VERSION = "__BUILD__"` (o workflow troca pelo SHA do commit; em dev fica `__BUILD__`).
  - Cache `ltts-shell-<VERSION>`: precache do shell (HTML, CSS, JS, manifest, ícones,
    vendor pequenos) no `install`. **Não** chamar `skipWaiting()` automaticamente — esperar
    a mensagem `{type:"SKIP_WAITING"}` (aviso de nova versão).
  - Cache `ltts-models-v1`: vendor grande + models; estratégia **cache-first**; o app pede
    download explícito/automático via `offline.js` (OCR baixa automaticamente no 1º uso;
    Piper só quando o usuário ativar a voz neural).
  - Navegação: network-first com fallback ao `index.html` do cache (offline).
  - Demais GET do mesmo escopo: stale-while-revalidate no cache do shell.
  - `POST ./share-target`: lê `formData()`, guarda os arquivos no cache `ltts-share`
    (chaves `./__share__/<n>-<nome>` com o tipo), responde `Response.redirect("./?tab=share", 303)`.
  - `activate`: apaga caches `ltts-shell-*` antigos; `clients.claim()`.
- `main.js`: registra `./sw.js` (`{ scope: "./" }`); se houver SW `waiting` → toast
  "Nova versão disponível" [Atualizar] → `postMessage({type:"SKIP_WAITING"})` →
  recarrega em `controllerchange`. Checa atualização a cada 30 min e ao voltar ao app.

## Interface

Abas: **Câmera · Imagens · PDF · Histórico** + **Configurações** (painel/diálogo).
- **Câmera**: como na versão anterior (leitura contínua com detecção de estabilidade e
  deduplicação por `similarity ≥ 0.85`, uma requisição de OCR por vez, fila de fala, lanterna
  via `track.getCapabilities().torch`, Wake Lock durante a leitura contínua, trocar câmera,
  `<video playsinline muted autoplay>`, recorte do que está visível com `object-fit: cover`),
  botão **Tirar foto** (`<input type=file accept=image/* capture=environment>`) como fallback.
  Contínua usa `fastPath`; "Capturar" usa a qualidade escolhida.
- **Imagens**: arrastar/soltar, escolher várias, colar (Ctrl+V); 1 → resultado com preview
  (original × processada); várias → lote com progresso por item, cancelar, texto combinado.
- **PDF**: progresso N/M, forçar OCR, cancelar.
- **Histórico**: lista com busca, miniatura, data, fonte; abrir, ouvir, copiar, apagar,
  exportar JSON/TXT, limpar tudo (com confirmação).
- **Resultado** (comum): textarea editável, tipo do texto, confiança, nº de passes e palavras
  corrigidas, tempo; **Ouvir / Parar / Copiar / Compartilhar** (`navigator.share`, se houver) /
  **Baixar .txt** / **Baixar .wav** (só Piper).
- **Configurações**: idiomas do OCR, qualidade, detecção de página, correção por dicionário,
  motor de voz, voz do sistema (lista filtrada por idioma, marca "offline"), velocidade,
  falar automaticamente, salvar histórico, tema; **Dados offline**: status e tamanho do OCR e da
  voz Piper, baixar/remover, uso de armazenamento, `navigator.storage.persist()`.
- Primeira visita: banner curto "Preparando para uso offline… (OCR ~40 MB)" com progresso.
- Layout mobile: câmera em tela cheia com botões flutuantes grandes, resultado em bottom sheet,
  `100dvh`, `env(safe-area-inset-*)`. Instalação: botão "Instalar app" quando houver
  `beforeinstallprompt`; no iOS, dica "Compartilhar → Adicionar à Tela de Início".

## Testes

- `npm test` (Vitest, node): `tests/unit/` cobre `core/*` (text, vote, dictionary, prefs).
- `npm run test:e2e` (Playwright, `playwright.config.js`, webServer `node scripts/serve.mjs --port 8080`):
  projetos **desktop Chromium**, **Pixel 7 (Chromium, câmera falsa)** e **iPhone 14 (WebKit)**.
  Localmente pode usar `channel: "msedge"` se os browsers do Playwright não estiverem instalados
  (variável `LTTS_E2E_CHANNEL`). Cenários: carrega sem erros de console; SW registra e o app abre
  offline (context.setOffline(true) + reload); OCR de imagem gerada em canvas com acentos;
  PDF com texto embutido e PDF só-imagem; lote; histórico salva e busca; voz Piper gera WAV
  (`synthesizeWav`) após baixar; câmera falsa + Capturar (Chromium); manifest válido com
  share_target e shortcuts; nenhuma requisição a outro host.
- `npm run check`: verificações estáticas (ids usados no JS existem no HTML; nenhuma URL
  externa em `web/` fora de comentários/licenças; tamanhos < 100 MB por arquivo; manifest/ícones
  presentes).

## Deploy (GitHub Pages)

`.github/workflows/pages.yml`: em push na `main` → job `test` (npm ci, `npm test`,
`npm run check`, `npx playwright install --with-deps chromium webkit`, `npm run test:e2e`) →
job `deploy` (troca `__BUILD__` em `web/sw.js` pelo SHA curto, `actions/upload-pages-artifact`
com `path: web`, `actions/deploy-pages`). Requer, uma vez, **Settings → Pages → Source:
GitHub Actions**. Arquivos > 50 MB geram aviso no push (limite rígido do GitHub: 100 MB); o
Pages aceita sites de até 1 GB.
