# LTTS — Leitor de Texto

**LTTS lê texto da câmera, de imagens e de PDFs e fala em voz alta.**
Tudo acontece **no seu aparelho**: nenhuma foto, documento ou texto é enviado para servidor
algum. Depois do primeiro acesso, funciona **offline** e pode ser **instalado** como app no
Android, no iPhone e no computador.

**▶ Abrir o app: <https://ep3rii.github.io/LTTS/>**

---

## Sumário

- [100% no seu aparelho](#100-no-seu-aparelho)
- [Como instalar](#como-instalar)
- [Recursos](#recursos)
- [Privacidade](#privacidade)
- [Qualidade do OCR](#qualidade-do-ocr)
- [Vozes: sistema × Piper (neural)](#vozes-sistema--piper-neural)
- [Compatibilidade](#compatibilidade)
- [Limites](#limites)
- [Desenvolvimento](#desenvolvimento)
- [Deploy (GitHub Pages)](#deploy-github-pages)
- [Estrutura](#estrutura)
- [Versão anterior (Python)](#versão-anterior-python)
- [Licenças](#licenças)

## 100% no seu aparelho

- O LTTS é um **PWA** (Progressive Web App): HTML, CSS e JavaScript servidos como arquivos
  estáticos pelo GitHub Pages. **Não existe servidor de aplicação.**
- O OCR (Tesseract compilado em WebAssembly), o tratamento de imagem (OpenCV), a leitura de PDF
  (PDF.js) e a voz neural (Piper + ONNX Runtime) rodam **dentro do navegador**, em Web Workers.
- O app **não faz requisições a nenhum outro site**: sem CDN, sem fontes da web, sem analytics.
  Todas as bibliotecas e modelos ficam neste repositório (`web/vendor/`, `web/models/`).
- Um **service worker** guarda o app e os modelos no aparelho. Depois do primeiro uso, ele abre e
  lê textos **sem internet** (modo avião inclusive).

## Como instalar

Abra <https://ep3rii.github.io/LTTS/> e espere a mensagem de que o app está pronto para uso
offline (baixa ~40 MB uma única vez).

| Aparelho | Como instalar |
| --- | --- |
| **Android** (Chrome, Edge, Samsung Internet) | Toque em **Instalar app** no LTTS, ou no menu **⋮ → Instalar app / Adicionar à tela inicial**. Depois de instalado, o LTTS aparece em **Compartilhar** de outros apps (galeria, arquivos, WhatsApp…) para imagens e PDFs. |
| **iPhone / iPad** (Safari, iOS 16.4+) | Toque em **Compartilhar** (quadrado com seta) → **Adicionar à Tela de Início** → **Adicionar**. |
| **Computador** (Chrome, Edge) | Clique no ícone de instalar na barra de endereço (ou **⋮ → Instalar LTTS**). |
| **Computador** (Firefox, Safari no Mac) | Use pelo navegador normalmente (funciona offline). No Safari do macOS 14+: **Arquivo → Adicionar ao Dock**. |

Segure o ícone do app instalado para os **atalhos**: Câmera, Imagens, PDF e Histórico.

## Recursos

- **Câmera**: aponte e toque em **Capturar**, ou ative a **leitura contínua** — o app detecta
  quando a imagem está estável, lê, evita repetir o mesmo texto e fala em sequência. Lanterna
  (onde suportado), tela sempre ligada durante a leitura, troca de câmera e **Tirar foto** como
  alternativa.
- **Imagens**: arraste e solte, escolha várias ou cole (Ctrl+V). Uma imagem mostra o original e a
  versão processada; várias viram um **lote** com progresso por item e texto combinado.
- **PDF**: usa o texto embutido quando existe (rápido e exato) e faz OCR das páginas
  digitalizadas; mostra o progresso página a página, permite **forçar OCR** e cancelar.
- **Resultado**: texto editável, tipo (palavra, frase, parágrafo), confiança, passes e palavras
  corrigidas; **Ouvir, Parar, Copiar, Compartilhar, Baixar .txt** e **Baixar .wav** (voz Piper).
- **Histórico** local com busca (sem diferenciar acentos), miniaturas, exportação em JSON/TXT e
  limpeza.
- **Configurações**: idiomas do OCR (português, inglês ou ambos), qualidade (rápida, equilibrada,
  máxima), detecção de página, correção por dicionário, motor e voz, velocidade, falar
  automaticamente, salvar histórico, tema claro/escuro e **Dados offline** (o que está baixado,
  quanto ocupa, baixar/remover).
- **Aviso de nova versão**: quando houver atualização, o app oferece **Atualizar** — nada muda
  no meio de uma leitura.

## Privacidade

- Imagens, PDFs, textos e áudio **nunca saem do aparelho**. Não há conta, login, cookies de
  rastreamento ou analytics.
- O histórico fica no **IndexedDB** do navegador, só neste aparelho; pode ser desligado em
  Configurações e apagado a qualquer momento.
- Os únicos downloads são os arquivos do próprio app (do GitHub Pages, no primeiro acesso e em
  atualizações). O GitHub, como qualquer hospedagem, recebe o pedido desses arquivos (endereço IP,
  navegador) — nunca o conteúdo que você lê.
- Arquivos compartilhados para o LTTS (Android) ficam num cache local só até serem lidos.

## Qualidade do OCR

O LTTS usa o **Tesseract 5 (LSTM)** com os modelos **tessdata_best** de português e inglês — os
mais precisos do projeto Tesseract — e várias etapas para fotos do mundo real:

1. **Detecção e recorte da página** (OpenCV): encontra o documento na foto e corrige a
   **perspectiva** (foto tirada de lado vira um retângulo reto).
2. **Correção de iluminação**: estima o fundo e o divide, removendo **sombras** e gradientes de
   **reflexo**.
3. **Endireitamento (deskew)** de textos inclinados (0,5°–30°) e **ampliação** de letras pequenas.
4. **Variantes** da mesma imagem (cinza normalizado, binarização adaptativa, Otsu/invertida para
   texto claro em fundo escuro).
5. **Multi-passe com votação**: cada variante é lida e, palavra por palavra, vence a leitura de
   maior confiança.
6. **Correção por dicionário pt-BR** (SymSpell, 50 mil palavras) só nas palavras de **baixa
   confiança**, considerando confusões típicas de OCR (`rn`↔`m`, `cl`↔`d`, `0`↔`o`…) e
   restaurando acentos (`acao` → `ação`).

A qualidade **Rápida** faz um passe; **Equilibrada** faz um segundo passe só se a confiança ficar
baixa; **Máxima** usa as três variantes. A leitura contínua da câmera usa o caminho rápido.

**Medição** (`node tests/harness/ocr-bench.mjs`; 14 imagens geradas com texto pt-BR conhecido,
Edge num PC; CER = taxa de erro por caractere, menor é melhor):

| Cenário | Tesseract puro | Equilibrada | Máxima |
| --- | ---: | ---: | ---: |
| Texto limpo | 0,0% | 0,0% | 0,0% |
| Folha em perspectiva sobre fundo escuro | 79,7% | 0,0% | 0,0% |
| Sombra em gradiente | 59,6% | 0,0% | 0,0% |
| Reflexo | 16,9% | 0,5% | 0,5% |
| Ruído forte | 100% | 1,7% | 1,7% |
| Rotação de 8° | 100% | 0,0% | 0,0% |
| Letra pequena (11 px) | 42,5% | 0,0% | 0,0% |
| Foto combinada (perspectiva + sombra + ruído + JPEG) | 56,3% | 0,0% | 0,0% |
| **Média das 14 imagens** | **33,1%** | **0,4%** | **0,2%** |
| Tempo médio por imagem | 0,4 s | 0,6 s | 1,6 s |

São imagens sintéticas: fotos reais variam mais, mas a tendência é a mesma.

Dicas: boa luz, texto ocupando boa parte da imagem e câmera parada. Manuscrito e fontes muito
decorativas têm resultado limitado.

## Vozes: sistema × Piper (neural)

| | Vozes do sistema (padrão) | Voz neural Piper (opcional) |
| --- | --- | --- |
| O que é | Web Speech API: as vozes já instaladas no Android, iOS, Windows, macOS | Modelo **pt_BR “Faber”** do projeto Piper rodando no navegador (ONNX Runtime) |
| Download | Nenhum | ~93 MB uma vez (Configurações → Dados offline) |
| Offline | Depende da voz (o app marca as “offline”; algumas vozes do Chrome/Edge usam a internet do fabricante) | **Sempre** offline |
| Qualidade | Varia por aparelho | Natural e igual em todos os aparelhos |
| Baixar áudio (.wav) | Não (o navegador não permite) | **Sim** |
| Velocidade | Instantânea | Começa a falar em ~1 s; mais lenta em celulares antigos |

## Compatibilidade

Mínimo: Chrome/Edge 110+, Android Chrome 110+, Safari/iOS 16.4+, Firefox 115+. Recursos que o
navegador não oferece ficam escondidos.

| Recurso | Chrome/Edge (PC) | Chrome Android | Safari iOS/iPadOS | Safari macOS | Firefox (PC) | Firefox Android |
| --- | --- | --- | --- | --- | --- | --- |
| OCR de imagens e PDF | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Funciona offline | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Câmera | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Lanterna | — (raro em webcams) | ✅ (maioria dos aparelhos) | ❌ | ❌ | ❌ | ❌ |
| Tela sempre ligada (Wake Lock) | ✅ | ✅ | ✅ (16.4+) | ✅ (16.4+) | ✅ (126+) | ✅ (126+) |
| Instalar como app | ✅ | ✅ | ✅ (Tela de Início) | ✅ (Dock, macOS 14+) | ❌ | ✅ (Adicionar à tela inicial) |
| Atalhos do ícone | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ |
| Receber “Compartilhar” (Share Target) | ❌ (só ChromeOS) | ✅ (app instalado) | ❌ | ❌ | ❌ | ❌ |
| Compartilhar o resultado | ✅ (Windows/ChromeOS) | ✅ | ✅ | ✅ | ❌ | ✅ |
| Voz do sistema | ✅ | ✅ | ✅ (após tocar em Ouvir) | ✅ | ✅ (depende do SO) | ✅ |
| Voz neural Piper + .wav | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |

## Limites

- **Download inicial**: ~40 MB para o OCR (feito automaticamente no primeiro uso) + ~93 MB
  **opcionais** para a voz Piper. Fica guardado; atualizações do app não baixam os modelos de novo.
- **Armazenamento**: o navegador pode apagar dados de sites pouco usados quando falta espaço; o
  LTTS pede armazenamento **persistente** (Configurações → Dados offline). No iOS, dados de sites
  não instalados podem ser apagados após semanas sem uso — instale na Tela de Início.
- **Desempenho**: em celulares antigos (2–3 GB de RAM) o OCR pode levar vários segundos por
  página e a qualidade **Máxima** pode ficar lenta; prefira **Rápida/Equilibrada**. PDFs grandes
  são processados página a página.
- **Sem multithread**: o GitHub Pages não permite os cabeçalhos de isolamento (COOP/COEP), então
  o WebAssembly roda em uma thread por worker.
- Idiomas do OCR: português e inglês.

## Desenvolvimento

Requisitos: **Node.js 24+** e Git. Não há build: os arquivos de `web/` são servidos como estão.

```sh
npm ci                 # dependências de desenvolvimento (Vitest, Playwright, bibliotecas para o vendor)
npm run serve          # http://127.0.0.1:8080/LTTS/  (servidor estático igual ao Pages)
npm test               # testes unitários (Vitest, Node) — tests/unit/
npm run test:e2e       # testes E2E (Playwright): desktop Chromium, Pixel 7 (Chromium), iPhone 14 (WebKit)
npm run check          # verificações estáticas (ids, URLs externas, tamanhos, manifest, lista do SW)
npm run vendor         # recopia web/vendor de node_modules e baixa os modelos (precisa de internet)
npm run icons          # gera os PNGs/ICO de web/icons/icon.svg (usa o Edge instalado)
```

E2E:

- Primeira vez: `npx playwright install chromium webkit` (no Linux, `--with-deps`).
- Sem os navegadores do Playwright no Windows: `LTTS_E2E_CHANNEL=msedge npm run test:e2e`
  (PowerShell: `$env:LTTS_E2E_CHANNEL="msedge"; npm run test:e2e`) usa o Edge instalado e pula o
  WebKit se ele não estiver instalado.
- Os testes sobem `node scripts/serve.mjs --port 8090` e verificam, entre outras coisas, que o
  app **não faz nenhuma requisição a outro host**. Se um antivírus do seu PC injeta scripts no
  navegador (alguns antivírus fazem isso), ignore só esse host localmente:
  `LTTS_E2E_IGNORE_HOSTS=antivirus.example.com`.

Câmera e service worker exigem contexto seguro: `http://127.0.0.1` e `http://localhost` contam
como seguros. Para testar no celular pela rede local, use HTTPS (por exemplo, um túnel) ou o
próprio GitHub Pages.

Ao adicionar ou remover arquivos em `web/js/` ou `web/css/`, atualize a lista `SHELL` em
`web/sw.js` — o `npm run check` acusa a diferença.

## Deploy (GitHub Pages)

O workflow [`.github/workflows/pages.yml`](.github/workflows/pages.yml) roda a cada push na
`main` (ou manualmente em **Actions → Pages → Run workflow**):

1. **test**: `npm ci`, `npm test`, `npm run check`, instala Chromium + WebKit e roda
   `npm run test:e2e` (relatório anexado se falhar);
2. **deploy**: troca `__BUILD__` em `web/sw.js` pelo SHA curto do commit (isso faz os
   aparelhos receberem o aviso de nova versão) e publica a pasta `web/`.

Configuração única no GitHub: **Settings → Pages → Build and deployment → Source: GitHub
Actions**.

Arquivos grandes: o maior arquivo é o modelo da voz Piper (~60 MB), que gera um aviso no push
(o limite rígido do GitHub é 100 MB por arquivo; o Pages aceita sites de até 1 GB). O
`npm run check` falha se algum arquivo passar de 100 MB.

## Estrutura

```text
web/                    raiz publicada no GitHub Pages
  index.html            interface
  manifest.webmanifest  PWA: ícones, atalhos, share target
  sw.js                 service worker (offline, cache dos modelos, share target, nova versão)
  icons/                icon.svg + PNGs gerados (192, 512, maskable, apple-touch-icon)
  css/                  estilos
  js/
    main.js             inicialização, registro do SW, aviso de atualização
    core/               lógica pura (sem DOM), com testes unitários: texto, votação, dicionário, preferências
    ocr/                Tesseract (worker), pré-processamento OpenCV (worker), pipeline multi-passe
    tts/                vozes do sistema, Piper (worker), fachada
    io/                 imagens, PDF, histórico (IndexedDB), dados offline, share target
    ui/                 abas, câmera, resultado, configurações
  vendor/               bibliotecas de terceiros (npm run vendor)
  models/               modelos: tessdata_best por/eng, voz Piper pt_BR, dicionário pt-BR
scripts/                serve.mjs, vendor.mjs, icons.mjs, check.mjs
tests/unit/             Vitest
tests/e2e/              Playwright
docs/ARCHITECTURE.md    arquitetura e contratos dos módulos
```

## Versão anterior (Python)

A versão 2 (servidor Python com FastAPI + EasyOCR + Piper, com modo celular pela rede local) está
preservada na tag **[`v2.0.0`](https://github.com/Ep3rii/LTTS/releases/tag/v2.0.0)**:

```sh
git checkout v2.0.0
```

## Licenças

- Bibliotecas e modelos de terceiros incluídos em `web/vendor/` e `web/models/` mantêm suas
  próprias licenças — veja **[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)** (Apache-2.0, MIT,
  CC-BY-SA 4.0, CC0 e **GPL-3.0** do espeak-ng).
- ⚠️ **GPL do espeak-ng**: a voz neural Piper usa o **espeak-ng** (GPL-3.0-or-later), compilado em
  `web/vendor/piper/piper_phonemize.wasm`/`.data`. Quem **redistribuir** esses arquivos (publicar um
  fork do site, empacotar o app, copiar a pasta `web/`) precisa cumprir a GPL-3.0 para essa parte:
  manter os avisos de licença e oferecer o código-fonte correspondente (links no
  THIRD_PARTY_NOTICES). Se isso for um problema para o seu uso, remova a voz Piper — o OCR e as
  vozes do sistema não dependem dela.
- O dicionário `pt_br_50k.txt` (FrequencyWords, © Hermit Dave) é **CC-BY-SA 4.0**: mantenha a
  atribuição.
- O código do próprio LTTS é distribuído sob a licença [MIT](LICENSE). Para relatar uma
  vulnerabilidade, veja a [política de segurança](SECURITY.md).
