# LTTS 2.0 — Arquitetura e contratos

LTTS lê texto de imagens/câmera/PDF (OCR) e fala em voz alta (TTS), **100% local**.
Nenhum código de runtime acessa a rede. Só `scripts/setup_models.py` (chamado pelo
`install.bat`) baixa modelos, uma única vez, para `models/`.

Stack: Python 3.12 (exatamente: numpy 2.5/scipy 1.18 exigem >= 3.12) · FastAPI + Uvicorn (127.0.0.1) · EasyOCR (CPU, PyTorch CPU) ·
Piper TTS (`piper-tts` 1.8, ONNX) · pypdfium2 · OpenCV headless · Pillow · NumPy.
Frontend: HTML/CSS/JS puro em `ltts/static/` (sem CDN, sem build, sem frameworks).
Modo celular (`--lan`): `cryptography` (certificado autoassinado) e `segno` (QR code). A
especificação completa desse modo está em [`docs/MOBILE.md`](MOBILE.md); o resumo está em
[Modo celular](#modo-celular-lan) abaixo.

## Estrutura

```
ltts/
  __init__.py        # __version__
  __main__.py        # `python -m ltts [--no-browser] [--port N] [--lan] [--lan-port N]` -> uvicorn
  config.py          # caminhos, limites, catálogo VOICES, OCR_LANGUAGES, CERT_DIR, LAN_PORT
  errors.py          # exceções                                           (PRONTO)
  preprocess.py      # decodificação/normalização de imagem + pré-processamento
  ocr.py             # EasyOCR, ordenação de linhas, classificação do texto
  tts.py             # Piper: listagem de vozes, síntese WAV
  pdf.py             # leitura de PDF: texto embutido ou OCR da página
  api.py             # app FastAPI (+ filtro local/remoto e pareamento do modo celular)
  net.py             # modo celular: IPs locais e certificado autoassinado
  pairing.py         # modo celular: token/PIN, sessões, limite de tentativas
  host_audio.py      # modo celular: tocar WAV nos alto-falantes do PC (winsound)
  static/index.html, static/app.js, static/styles.css
  static/pair.html, static/pair.js   # página de pareamento (PIN)
scripts/setup_models.py
tests/ (pytest)
certs/               # gerado no modo celular (cert.pem, key.pem, ltts-local.crt); fora do Git
install.bat, start.bat, start-lan.bat, requirements.txt, requirements-dev.txt, pyproject.toml
```

## Regras gerais

- Python 3.12, type hints, docstrings curtas em português, código limpo pelo `ruff`
  (config em `pyproject.toml`: line-length 100, regras E,F,W,I,UP,B,SIM).
- Mensagens para o usuário em **português do Brasil**.
- Imports pesados (`easyocr`, `torch`, `piper`) são **preguiçosos** (dentro das
  funções/métodos que carregam o modelo), para `import ltts.api` ser rápido e os testes
  rodarem sem modelos.
- Testes que exigem modelos reais usam `@pytest.mark.models` e são pulados
  automaticamente quando os modelos não existem (fixture em `tests/conftest.py`).
- Erros: usar as exceções de `ltts/errors.py`.

## `ltts/preprocess.py`

```python
@dataclass
class PreprocessOptions:
    mode: Literal["auto", "manual", "none"] = "auto"
    alpha: float = 1.2           # contraste (manual), 0.5–3.0
    beta: int = 0                # brilho (manual), -100–100
    threshold: int | None = None # manual: None = Otsu; 0–255 = limiar fixo
    binarize: bool = False       # manual: aplicar limiarização
    deskew: bool = True          # auto e manual: endireitar texto inclinado
    max_side: int = 12000        # redimensiona se o maior lado passar disso
    max_pixels: int = 16_000_000 # redimensiona se a área (L x A) passar disso
    # Limitar pela área (não só pelo maior lado) preserva imagens altas (prints, recibos).

def decode_image(data: bytes) -> np.ndarray
    # Pillow + ImageOps.exif_transpose; aceita JPG/PNG/WEBP/BMP/TIFF/GIF(1º quadro).
    # Retorna BGR uint8 com 3 canais. Levanta InvalidImageError.
    # Recusa (InvalidImageError, pt-BR) imagens acima de MAX_DECODE_PIXELS (60 MP) ANTES de
    # decodificar; JPEG grande usa draft() e imagens acima de MAX_WORK_PIXELS (16 MP) são
    # reduzidas já na decodificação (proteção contra bomba de pixels).
def ensure_bgr(img: np.ndarray) -> np.ndarray
    # gray(2D)/1 canal -> BGR; RGBA/BGRA -> compõe sobre fundo branco -> BGR; BGR passa.
def preprocess(img_bgr: np.ndarray, opts: PreprocessOptions | None = None) -> np.ndarray
    # Redimensiona para caber em max_side/max_pixels. "none": só redimensiona. "auto": cinza + CLAHE + denoise leve + deskew (sem binarizar,
    # EasyOCR prefere tons de cinza). "manual": cinza, convertScaleAbs(alpha,beta),
    # binarização opcional (Otsu ou limiar fixo), deskew opcional.
    # Retorno: uint8, 2D (cinza) ou BGR. Nunca altera a entrada.
def encode_png(img: np.ndarray) -> bytes
def options_from_form(mode, alpha, beta, threshold, binarize, deskew) -> PreprocessOptions
    # valida/limita faixas; aceita strings vazias como None. Usado pela API.
```

## `ltts/ocr.py`

```python
TEXT_TYPE_LABELS = {"empty": "Nenhum texto", "word": "Palavra única",
                    "sentence": "Frase", "paragraph": "Parágrafo"}

@dataclass
class OcrLine:
    text: str
    confidence: float             # 0–1
    box: list[list[float]]        # 4 pontos [x, y]

@dataclass
class OcrResult:
    text: str                     # linhas em ordem de leitura, unidas com "\n"
    lines: list[OcrLine]
    text_type: str                # chave de TEXT_TYPE_LABELS
    elapsed_ms: float
    def to_dict(self) -> dict     # {"text","lines":[{"text","confidence","box"}],
                                  #  "text_type","text_type_label","elapsed_ms"}

def classify_text(text: str) -> str      # 0 palavras->"empty", 1->"word",
                                          # 2–10 e no máx. 1 linha não vazia->"sentence",
                                          # senão "paragraph"
def normalize_languages(langs: Iterable[str] | str | None) -> tuple[str, ...]
    # aceita "pt,en"; filtra por config.OCR_LANGUAGES; ordena; vazio -> DEFAULT_OCR_LANGUAGES
def models_available() -> bool
    # True se EASYOCR_DIR contém craft_mlt_25k.pth e latin_g2.pth
def group_lines(detections: list[tuple[box, text, conf]], min_confidence: float) -> list[OcrLine]
    # filtra por confiança, agrupa palavras na mesma linha (sobreposição vertical),
    # ordena linhas de cima p/ baixo e palavras da esquerda p/ direita.

class OcrEngine:
    def __init__(self, languages: Iterable[str] | None = None, model_dir: Path | None = None)
    # model_dir=None -> config.EASYOCR_DIR lido na hora (permite override nos testes)
    def read(self, img: np.ndarray, min_confidence: float = 0.25) -> OcrResult
    # carrega easyocr.Reader(langs, gpu=False, recog_network="latin_g2",
    #   model_storage_directory=str(model_dir),
    #   user_network_directory=str(model_dir/"user_network"),
    #   download_enabled=False, verbose=False) na 1ª chamada; ModelsMissingError se faltar.
    # Thread-safe (threading.Lock em volta de readtext).
    # recog_network fixo em latin_g2: com langs == ["en"] o EasyOCR escolheria english_g2,
    # que não é baixado.

def get_engine(languages: Iterable[str] | None = None) -> OcrEngine
    # cache LRU por tupla normalizada de idiomas, no máximo MAX_CACHED_ENGINES (2) engines
    # (cada Reader ocupa ~110 MB).
```

## `ltts/tts.py`

```python
@dataclass
class VoiceInfo:
    id: str; lang: str; locale: str; name: str; quality: str; available: bool
    def to_dict(self) -> dict

def list_voices() -> list[VoiceInfo]          # catálogo de config.VOICES + available (arquivos existem)
def available_voice_ids() -> list[str]
def split_text(text: str, max_chars: int = 400) -> list[str]
    # divide por frases/linhas sem cortar palavras; ignora pedaços vazios.

class TtsEngine:
    def synthesize(self, text: str, voice_id: str = DEFAULT_VOICE_ID, speed: float = 1.0) -> bytes
    # Retorna um arquivo WAV completo (bytes, PCM 16-bit mono, sample rate da voz).
    # speed limitado a 0.5–2.0; length_scale = 1/speed (SynthesisConfig do piper 1.8).
    # Texto vazio -> ValueError. id fora do catálogo -> VoiceNotFoundError.
    # Arquivos ausentes -> ModelsMissingError. PiperVoice carregada sob demanda e cacheada; lock.
    # Texto longo: split_text e concatena o áudio PCM num único WAV.

def get_tts() -> TtsEngine                    # singleton
```

## `ltts/pdf.py`

```python
@dataclass
class PdfPage:
    index: int                                 # 0-based
    text: str
    source: Literal["embedded", "ocr"]
    def to_dict(self) -> dict                  # {"index","number"(1-based),"text","source"}

def count_pages(data: bytes) -> int            # InvalidPdfError
def iter_pages(data: bytes, *, ocr: OcrEngine | None = None,
               preprocess_options: PreprocessOptions | None = None,
               dpi: int = 200, force_ocr: bool = False,
               max_pages: int = MAX_PDF_PAGES) -> Iterator[PdfPage]
    # pypdfium2. Usa o texto embutido se tiver >= 20 caracteres úteis e force_ocr=False;
    # senão renderiza a página (dpi) -> BGR -> preprocess -> ocr.read.
    # ocr=None e precisar de OCR -> usa ocr.get_engine().
    # O PDFium não é thread-safe: TODA chamada ao pypdfium2 é feita sob _PDFIUM_LOCK
    # (RLock do módulo); preprocess e ocr.read rodam fora do lock. A escala de
    # renderização é limitada (MAX_RENDER_PIXELS = 16 MP, MAX_RENDER_SIDE = 8000 px) para
    # uma MediaBox enorme não alocar GBs. Quem consome o gerador pela metade deve fechá-lo
    # (contextlib.closing), para o documento ser fechado sob o lock.
```

## `ltts/api.py` (FastAPI)

`app = create_app()`. Serve `ltts/static` em `/static` e `GET /` -> `index.html`.
Rotas síncronas (`def`) para o trabalho de CPU rodar no threadpool. Streams com
`StreamingResponse` sobre geradores síncronos.

Mapeamento de erros (JSON `{"detail": "<mensagem pt-BR>"}`):
`ModelsMissingError`→503 · `InvalidImageError`/`InvalidPdfError`/`ValueError`→400 ·
`VoiceNotFoundError`→404 · upload acima do limite→413 · corpo da requisição acima do
limite da rota→413 (antes de gravar o upload no disco: Content-Length e contagem dos bytes
recebidos; lote até 512 MB no total) · Host fora de 127.0.0.1/localhost/[::1]→400 (exceto
com `--allow-remote`; no modo LAN, ver [Modo celular](#modo-celular-lan)) · POST com `Origin` de outro site→403 · texto acima de `MAX_TTS_CHARS` em
`/api/tts` e lote com mais de `MAX_BATCH_FILES` arquivos→413 · validação do FastAPI→422 (com
`detail` em texto pt-BR). Todas as respostas sob `/api` levam `Cache-Control: no-store`.
`/docs` e `/redoc` ficam desativados (a UI do FastAPI carrega de CDN). Faixas aceitas:
`dpi` 72–400, `min_confidence` 0–1 (valores não finitos, como `inf`/`nan`, dão 400).
Decodificação/OCR de imagem limitados a 2 em paralelo (semáforo).

| Método/rota | Entrada | Saída |
|---|---|---|
| `GET /api/health` | — | `{"status":"ok","version","ocr_models":bool,"voices_available":[ids]}` |
| `GET /api/config` | — | `{"ocr_languages":[{"code","name"}],"default_ocr_languages":[...],"voices":[VoiceInfo.to_dict()],"default_voice":id,"limits":{"max_image_mb","max_pdf_mb","max_batch_files","max_batch_mb","max_tts_chars"}}` |
| `POST /api/ocr` | multipart: `file` (imagem); form: `languages` ("pt,en"), `mode`, `alpha`, `beta`, `threshold`, `binarize`, `deskew`, `min_confidence` (0.25), `preview` (bool, default false) | `OcrResult.to_dict()` + `"preview": "data:image/png;base64,..."` quando `preview=true` |
| `POST /api/preview` | multipart `file` + mesmos campos de pré-processamento | `image/png` (imagem pré-processada, rápido, sem OCR) |
| `POST /api/tts` | JSON `{"text", "voice": id?, "speed": 1.0?}` | `audio/wav` |
| `POST /api/pdf` | multipart `file` (PDF); form: `languages`, campos de pré-proc., `force_ocr` (bool), `dpi` (200) | NDJSON (`application/x-ndjson`), ver abaixo |
| `POST /api/batch` | multipart `files` (várias imagens e/ou PDFs); mesmos campos | NDJSON, ver abaixo |

NDJSON de `/api/pdf` (uma linha JSON por evento):
```
{"type":"meta","pages":N}
{"type":"page","index":0,"number":1,"text":"...","source":"embedded"|"ocr"}
...
{"type":"done","text":"<todas as páginas unidas por \n\n>"}
{"type":"error","message":"..."}   # erro no meio do stream (depois do meta)
```
NDJSON de `/api/batch`:
```
{"type":"meta","files":N}
{"type":"item","file":"nome.jpg","page":null,"text":"...","text_type":"...","source":"ocr"}
{"type":"item","file":"doc.pdf","page":1,"text":"...","text_type":"...","source":"embedded"}
{"type":"error","file":"x.bin","message":"..."}   # por arquivo (inválido, vazio ou acima
                                                   # do limite de tamanho); o lote continua
{"type":"done"}
```
Validações feitas ANTES de abrir o stream (status HTTP correto): PDF inválido, limite de
tamanho, número de arquivos, modelos ausentes quando forem necessários.

## `ltts/__main__.py`

`python -m ltts [--host 127.0.0.1] [--port 8000] [--no-browser] [--reload] [--allow-remote]
[--lan] [--lan-port 8443]` (`--lan`: ver [Modo celular](#modo-celular-lan)).
Recusa host fora de 127.0.0.1/localhost/::1 sem `--allow-remote` (código 2). Sobe o uvicorn com
`ltts.api:app`; abre `http://127.0.0.1:PORT/` no navegador padrão (`webbrowser`) depois
que o servidor estiver pronto, a não ser com `--no-browser`. Avisa no console se faltam
modelos. O teste de prontidão (`/api/health`) usa um opener do urllib SEM proxy
(`ProxyHandler({})`): o loopback nunca passa pelo proxy do sistema. Exporta
`LTTS_ALLOW_REMOTE` para o filtro de Host da API.

## Frontend (`ltts/static/`)

Página única, em português, responsiva, modo claro/escuro (`prefers-color-scheme`),
acessível (labels, aria-live na área de texto, foco visível, atalhos de teclado).
Sem dependências externas. Abas:

1. **Câmera** — `getUserMedia` (localhost é contexto seguro). Botão "Capturar e ler" e
   **leitura contínua**: compara quadros reduzidos (diferença média de pixels); quando a
   cena fica estável por ~0,8s e mudou desde a última leitura, envia o quadro (JPEG) para
   `/api/ocr`. Uma requisição por vez; ignora texto igual/muito parecido ao último lido
   (similaridade normalizada); com "falar automaticamente" ativo, enfileira a fala.
   Seletor de câmera (quando houver mais de uma).
2. **Imagens** — arrastar e soltar / escolher uma ou várias imagens. Uma imagem ->
   `/api/ocr` com preview; várias -> `/api/batch` com progresso por item.
3. **PDF** — escolher um PDF -> `/api/pdf`, progresso página a página, opção "forçar OCR".

Painel lateral de **Voz e idioma**: idiomas do OCR (checkboxes de `/api/config`), voz
(select, indisponíveis desabilitadas com aviso), velocidade (0.5–2.0×), "falar
automaticamente".
Painel **Avançado** (recolhido): modo (auto/manual/nenhum), alpha, beta, binarizar,
limiar (vazio = Otsu), endireitar; com preview ao vivo da imagem atual via `/api/preview`
(debounce ~250 ms).
Resultado: texto editável (textarea), tipo do texto, tempo, confiança média; botões
**Ouvir** (`/api/tts` -> `<audio>`), **Parar**, **Copiar**, **Baixar .txt**,
**Baixar .wav**. Banner de aviso se `/api/health` indicar modelos ausentes.
Leitura de NDJSON com `fetch` + `ReadableStream` + `TextDecoder`, tratando linhas partidas.
"Leitura atual" única (imagem, lote, PDF ou câmera): cada nova leitura aborta a anterior
(AbortController) e só a mais recente escreve no resultado, mexe nos indicadores ou fala.
PDF e lote têm botão Cancelar. No lote, arquivos acima de `max_image_mb`/`max_pdf_mb` são
marcados como erro sem serem enviados. A câmera usa um token de abertura (getUserMedia
pendente não liga a câmera se ela foi desligada, a aba mudou ou a página ficou oculta).
O atalho Espaço (capturar) não age quando o foco está em botão, aba, link ou campo.

## Modo celular (LAN)

Contratos completos em [`docs/MOBILE.md`](MOBILE.md). Resumo:

- `python -m ltts --lan` (ou `start-lan.bat`, que chama `start.bat --lan` repassando os
  argumentos) sobe **dois** `uvicorn.Server` no mesmo processo, servindo a mesma instância de
  `ltts.api.app` (`asyncio.gather`): HTTP em `127.0.0.1:<--port 8000>` (PC, como sem `--lan`)
  e HTTPS em `0.0.0.0:<--lan-port 8443>` (env `LTTS_LAN_PORT`) com o certificado de
  `ltts.net.ensure_certificate` em `CERT_DIR` (env `LTTS_CERT_DIR`, padrão `certs/`).
  `create_app` recebe o modo por `LTTS_LAN=1`. O console mostra IPs, URLs de pareamento, PIN,
  QR code (segno, terminal) e a dica de firewall (`netsh ... profile=private,domain` e como
  apagar as regras de bloqueio do Python, sem alterar o firewall). Se um dos servidores não
  conseguir abrir a porta, ambos param e o processo sai com código 1 e mensagem em pt-BR.
- Sem `--lan`, nada muda: só loopback; `--allow-remote` continua por compatibilidade. Os dois
  modos sobem o uvicorn com `proxy_headers=False` (X-Forwarded-For nunca muda o IP do cliente).

Módulos novos:

| Módulo | Contrato |
|---|---|
| `ltts/net.py` | `local_ipv4_addresses() -> list[str]` (sem loopback/link-local; a interface da rota padrão — sondada com UDP "connect" para 192.0.2.1, TEST-NET-1, que rotas de VPN não cobrem — vem primeiro se for privada; depois RFC1918 e CGNAT), `primary_ipv4() -> str \| None`, `ensure_certificate(cert_dir, ips, hostname) -> (cert.pem, key.pem)` (reaproveita se válido por mais 30 dias e o SAN cobre localhost, o hostname e o IP principal `ips[0]` — IPs secundários que mudam a cada boot, como Hyper-V/WSL, não forçam outro certificado; senão RSA 2048/SHA-256, 397 dias, serverAuth; grava também `ltts-local.crt` DER) |
| `ltts/pairing.py` | `PairingManager` (em memória, thread-safe): `check_token`, `check_pin(pin, client_ip)` (5 erros/IP → bloqueio de 60 s dobrando até 1 h, `PairingLockedError(seconds)`; 30 erros em 10 min → PIN novo e pareamento por PIN suspenso para todos os IPs por 60 s, dobrando até 1 h; bloqueios ativos nunca são descartados da tabela de IPs), `create_session`, `validate_session` (máx. 20 sessões, 7 dias sem uso), `cookie_refresh_due(sid)` (cookie a reenviar, no máx. 1×/dia), `reset`, `info`; singleton `get_pairing()` |
| `ltts/host_audio.py` | `available()` (Windows + `winsound`), `begin() -> int` (geração de um novo pedido), `play(wav, generation=None) -> float \| None` (duração em s; assíncrono; None sem tocar se houve `stop()`/pedido mais novo depois de `begin()`), `stop()` (também cancela sínteses em andamento); thread-safe |

Regras de acesso em `api.py`: cliente **local** = IP do socket em loopback (sem proxy reverso).
Local: como antes, sem pareamento. Remoto sem modo LAN → 403. No modo LAN, `Host` precisa ser
localhost/127.0.0.1/::1, um IP de `local_ipv4_addresses()`, `hostname` ou `hostname.local`
(senão 400, anti-DNS-rebinding — vale também com `--allow-remote`, que só desliga o filtro
de Host fora do modo LAN); POST cross-origin → 403. Rotas públicas para remotos:
`GET /pair`, `GET /static/*`, `GET /favicon.svg`, `GET /ltts-local.crt`, `POST /api/pair`,
`GET /api/health`. Demais rotas sem sessão: `/api/*` → 401 (`"Este aparelho não está
pareado. Escaneie o QR code ou digite o PIN."`), páginas → 303 para `/pair`. Cookie
`ltts_session` (`HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=604800`), reenviado com o
mesmo id no máx. uma vez por dia enquanto a sessão é usada (expira 7 dias após o último uso).

Rotas novas:

| Método/rota | Quem | Entrada | Saída |
|---|---|---|---|
| `GET /pair` | todos | `?token=` opcional | token válido: sessão + Set-Cookie + 303 → `/`; senão `static/pair.html` |
| `POST /api/pair` | remoto | JSON `{"pin"}` | 200 `{"ok":true}` + Set-Cookie; 401; 429 `{"detail","retry_after"}` |
| `GET /api/pairing` | só local | — | `{"enabled","lan_port","ips","urls":[{"ip","url","qr_svg"}],"pin","sessions","cert_url"}` |
| `POST /api/pairing/reset` | só local | — | novo token/PIN, sessões revogadas; mesmo formato |
| `GET /ltts-local.crt` | todos | — | DER `application/x-x509-ca-cert` (404 sem modo LAN) |
| `POST /api/host-audio/play` | pareado/local | JSON `{"text","voice","speed"}` | 202 `{"ok":true,"duration_s"}`; 200 `{"ok":false,"cancelled":true,"duration_s":0}` se um stop/pedido mais novo chegou durante a síntese (nada toca); 501 fora do Windows |
| `POST /api/host-audio/stop` | pareado/local | — | 200 `{"ok":true}` (também cancela um play ainda sintetizando) |

`GET /api/health` ganha `client_is_local`, `lan`, `host_audio` e `paired`.

Frontend do modo celular: botão "Conectar celular" (PC com LAN: QR `qr_svg`, PIN, URLs,
"Gerar novo PIN/QR"); qualquer 401 → `/pair`; seletor "Tocar em: Este aparelho / Computador /
Ambos" (remoto com `host_audio`); layout mobile (`max-width: 760px` / `pointer: coarse`) com
vídeo em tela cheia, botões flutuantes ≥ 48 px, bottom sheet e `safe-area-inset`; câmera
`facingMode: environment`, lanterna (`torch`, se suportada), Wake Lock na leitura contínua;
fallback "Tirar foto" (`capture="environment"`); redução para ≤ 2560 px / JPEG 0,9 no cliente;
destravar o `<audio>` no 1º toque (iOS).

## `scripts/setup_models.py`

Única parte que usa a internet. Idempotente (pula o que já existe e é válido).
`python scripts/setup_models.py [--voices all|default|id1,id2] [--skip-ocr] [--skip-tts] [--force]`.
- EasyOCR: instancia `easyocr.Reader(["pt","en"], gpu=False, model_storage_directory=EASYOCR_DIR,
  user_network_directory=EASYOCR_DIR/"user_network", download_enabled=True, verbose=False)`
  (baixa `craft_mlt_25k.pth` e `latin_g2.pth`).
- Piper: baixa `.onnx` e `.onnx.json` de cada voz (`VoiceSpec.onnx_url/config_url`) com
  `urllib.request`, gravando em `.part` e renomeando ao final; mostra progresso.
- Ao final, faz uma verificação offline (carrega o Reader com `download_enabled=False` e
  cada voz com Piper) e imprime um resumo. Arquivo que não carrega é renomeado para
  `<nome>.bad` (a próxima execução baixa de novo); páginas HTML salvas no lugar do modelo
  são tratadas como inválidas. O `install.bat` repassa `--force`.
