# LTTS — Modo celular (rede local) — especificação

O celular (Android ou iPhone) acessa o LTTS que roda no PC pela **rede local**, em HTTPS,
usando a câmera traseira. O processamento (OCR/TTS) continua 100% no PC, sem internet e sem
nuvem. Alternativa sem código: usar o celular como webcam do PC (DroidCam / Iriun / "Câmera
conectada" do Windows 11) — só documentação.

Decisões do usuário: as duas abordagens; Android **e** iOS; certificado **autoassinado
automático**; pareamento por **QR code + PIN**; áudio no **celular**, no **PC** ou **ambos**;
**layout mobile** otimizado.

Novas dependências (já instaladas e fixadas em requirements.txt): `cryptography==50.0.2`
(certificado), `segno==1.6.6` (QR code, SVG e terminal). Nada acessa a internet.

## Execução

`python -m ltts --lan` (ou `start-lan.bat`, que chama `start.bat --lan`):
- Servidor A: HTTP em `127.0.0.1:<--port 8000>` (uso no próprio PC, sem aviso de certificado,
  sem pareamento, como hoje).
- Servidor B: HTTPS em `0.0.0.0:<--lan-port 8443>` com o certificado autoassinado.
- Os dois servem **a mesma instância** do app (`ltts.api.app`), rodando no mesmo processo:
  dois `uvicorn.Server(uvicorn.Config(...))` com `asyncio.gather(a.serve(), b.serve())`.
  `create_app` recebe a configuração de LAN por variável de ambiente (`LTTS_LAN=1`), como já
  é feito com `LTTS_ALLOW_REMOTE`.
- O console mostra: os IPs locais, a URL de pareamento de cada IP, o **PIN** e o **QR code**
  da URL principal no terminal (`segno` → `qr.terminal(compact=True)`; garantir UTF-8 no
  console do Windows), e uma dica de firewall (o Windows pergunta na 1ª vez; aceitar em
  "Redes privadas" e, em PC de empresa, "Redes de domínio"; exibir o comando
  `netsh advfirewall firewall add rule ... profile=private,domain` para rodar como
  administrador e, para o caso de o prompt ter sido recusado, o comando que apaga as regras de
  bloqueio do Python (bloqueio vence liberação) — **não** alterar o firewall
  automaticamente).
- Abre o navegador do PC em `http://127.0.0.1:8000/` (a página mostra o QR também).
- Sem `--lan`, tudo funciona exatamente como antes (só loopback). `--allow-remote` continua
  existindo por compatibilidade.

## `ltts/config.py` (acréscimos)

`CERT_DIR = PROJECT_ROOT/"certs"` (env `LTTS_CERT_DIR`), `LAN_PORT = 8443` (env
`LTTS_LAN_PORT`). `certs/` entra no `.gitignore`.

## `ltts/net.py` (novo)

```python
def local_ipv4_addresses() -> list[str]
    # IPv4 desta máquina utilizáveis na LAN: getaddrinfo(gethostname()) + truque de socket UDP
    # "connect" para 192.0.2.1 (TEST-NET-1: só a rota padrão o cobre, não rotas de VPN;
    # não envia pacotes). Exclui loopback (127/8), link-local
    # (169.254/16) e 0.0.0.0. Ordena privados RFC1918 primeiro (192.168 > 10 > 172.16/12),
    # depois CGNAT 100.64/10 (Tailscale). Sem duplicatas.
def primary_ipv4() -> str | None
def ensure_certificate(cert_dir: Path, ips: list[str], hostname: str) -> tuple[Path, Path]
    # Retorna (cert.pem, key.pem). Reaproveita se: existe, válido por mais 30 dias e o SAN
    # cobre localhost, hostname e o IP principal ips[0] (IPs secundários que mudam a cada
    # boot, como Hyper-V/WSL, não forçam outro certificado). Senão gera de novo (com todos): RSA 2048, SHA-256, CN "LTTS (local)",
    # SAN = DNS localhost, hostname, hostname.local + IP 127.0.0.1 e cada ip; validade 397
    # dias (limite aceito por iOS/Chrome); BasicConstraints CA=False; KeyUsage
    # digitalSignature+keyEncipherment; ExtendedKeyUsage serverAuth. Escrita atômica.
    # Também grava `ltts-local.crt` (DER) para instalação opcional (perfil no iOS).
```

## `ltts/pairing.py` (novo)

Estado em memória (vale até o servidor reiniciar), thread-safe:
- `token` (`secrets.token_urlsafe(24)`) e `pin` (6 dígitos, `secrets.randbelow`).
- Sessões: id `secrets.token_urlsafe(32)` → criada em / último uso; no máx. 20 (descarta a
  mais antiga); expiram após 7 dias sem uso.
- Limite de tentativas de PIN por IP: 5 erros → bloqueio de 60 s, dobrando a cada novo
  bloqueio (máx. 1 h); bloqueios ativos nunca são descartados ao limitar a tabela de IPs.
  Global: 30 erros em 10 min → suspende o pareamento por PIN para todos por 60 s (dobrando,
  máx. 1 h; o QR continua valendo, `reset()` libera), gira o PIN automaticamente e avisa no
  console.
- Comparações em tempo constante (`hmac.compare_digest`).
- API: `PairingManager.check_token(t) -> bool`, `check_pin(pin, client_ip) -> bool` (aplica
  rate limit; levanta `PairingLockedError(seconds)`), `create_session() -> str`,
  `validate_session(sid) -> bool`, `reset() -> None` (novo token/PIN, revoga sessões),
  `info() -> dict` (token, pin, nº de sessões).
- Singleton `get_pairing()`.

## Autenticação e filtro de rede (api.py)

Cliente **local** = `scope["client"][0]` é loopback (127.0.0.0/8 ou ::1). Não há proxy
reverso, então o IP do socket é confiável.

- Cliente local: comportamento atual (sem pareamento).
- Cliente remoto **só é aceito quando o modo LAN está ativo**; sem ele → 403.
- No modo LAN, o filtro de Host aceita: localhost/127.0.0.1/::1, os IPs de
  `local_ipv4_addresses()` (calculados na inicialização), `hostname` e `hostname.local`
  (com ou sem porta). Qualquer outro Host → 400 (proteção contra DNS rebinding), mesmo com
  `--allow-remote` (que só desliga o filtro de Host fora do modo LAN). A checagem
  de Origin continua: POST cross-origin → 403.
- Rotas públicas para remotos (sem sessão): `GET /pair`, `GET /static/*`,
  `GET /favicon.svg`, `GET /ltts-local.crt`, `POST /api/pair`, `GET /api/health` (sem dados
  sensíveis).
- Demais rotas para remoto sem cookie de sessão válido: `/api/*` → 401
  `{"detail":"Este aparelho não está pareado. Escaneie o QR code ou digite o PIN."}`;
  páginas (`GET /`) → 303 para `/pair`.
- Cookie: `ltts_session=<sid>; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=604800`,
  reenviado (mesmo sid) no máx. 1×/dia enquanto a sessão é usada, para expirar 7 dias após o
  último uso, como a sessão.

Rotas novas:

| Método/rota | Quem | Entrada | Saída |
|---|---|---|---|
| `GET /pair` | todos | `?token=...` opcional | com token válido: cria sessão, Set-Cookie, 303 → `/`. Sem token ou token inválido: página `static/pair.html` (PIN). |
| `POST /api/pair` | remoto | JSON `{"pin":"123456"}` | 200 `{"ok":true}` + Set-Cookie; 401 PIN errado; 429 `{"detail","retry_after"}` bloqueado |
| `GET /api/pairing` | **só local** | — | `{"enabled":bool,"lan_port","ips":[...],"urls":[{"ip","url","qr_svg"}],"pin","sessions":n,"cert_url":"/ltts-local.crt"}` (`url` = `https://IP:LAN_PORT/pair?token=...`; `qr_svg` gerado com segno, ~6 escala, sem XML declaration) — remoto → 403 |
| `POST /api/pairing/reset` | **só local** | — | novo token/PIN, sessões revogadas; devolve o mesmo formato de `GET /api/pairing` |
| `GET /ltts-local.crt` | todos | — | certificado DER, `application/x-x509-ca-cert` (404 sem modo LAN) |
| `POST /api/host-audio/play` | pareado/local | JSON `{"text","voice","speed"}` (mesmo modelo do /api/tts) | 202 `{"ok":true,"duration_s"}`; síntese no servidor e toca nos alto-falantes do PC. Se um stop (ou outro play) chegar durante a síntese: 200 `{"ok":false,"cancelled":true,"duration_s":0}` e nada toca |
| `POST /api/host-audio/stop` | pareado/local | — | 200 `{"ok":true}` |

`GET /api/health` ganha: `"client_is_local": bool`, `"lan": bool`, `"host_audio": bool`,
`"paired": bool` (remoto com sessão válida; local = true).

## `ltts/host_audio.py` (novo)

Toca WAV nos alto-falantes do PC (Windows) com `winsound` (stdlib):
`available() -> bool` (sys.platform == "win32" e winsound importável), `play(wav: bytes) -> float`
(para o som atual, grava num arquivo temporário e toca com
`SND_FILENAME | SND_ASYNC | SND_NODEFAULT`; apaga o temporário anterior; retorna a duração em s),
`stop() -> None` (`PlaySound(None, 0)`). Thread-safe. Em outros SOs `available()` é False e
as rotas respondem 501. Verificar o comportamento real do winsound no Windows (async + stop).

## Frontend

- **PC (cliente local) com modo LAN ativo:** botão "Conectar celular" no cabeçalho → diálogo
  com o QR code (`qr_svg` vindo do próprio servidor; inserir via `DOMParser` como SVG ou
  `<img src="data:image/svg+xml;...">` — nunca concatenar HTML de usuário), PIN em fonte
  grande, lista de URLs por IP, nº de aparelhos pareados, botão "Gerar novo PIN/QR"
  (`/api/pairing/reset`), instruções curtas (mesma Wi-Fi; aviso de certificado → "Avançado
  → Continuar" no Android / "Mostrar detalhes → visitar este site" no iPhone; firewall).
  Sem modo LAN: o botão explica como iniciar com `start-lan.bat`.
- **`static/pair.html` + `static/pair.js`** (CSP-friendly, sem inline script): campo de PIN
  numérico (`inputmode="numeric"`, `autocomplete="one-time-code"`), mensagens de erro e de
  bloqueio com contagem regressiva, explicação do aviso de certificado. Ao parear → `/`.
- **Qualquer 401** da API no app → redireciona para `/pair`.
- **Saída de áudio:** seletor "Tocar em: Este aparelho / Computador / Ambos", exibido só se
  o cliente for remoto e `host_audio` for true. "Computador" usa `/api/host-audio/play`;
  "Ambos" faz os dois; "Parar" para os dois. Persistir em localStorage.
- **Layout mobile** (`@media (max-width: 760px)`, e/ou `pointer: coarse`):
  - Abre direto na aba Câmera quando o cliente é remoto/mobile.
  - Vídeo ocupando a largura/altura útil (`100dvh` menos a barra), `object-fit: cover`,
    botões grandes (≥ 48px) flutuantes: Capturar, Leitura contínua, Lanterna, Trocar câmera.
  - Resultado em painel inferior (bottom sheet) que pode expandir; controles de voz/avançado
    recolhidos.
  - Respeitar `env(safe-area-inset-*)` (notch do iPhone).
- **Câmera no celular:** `facingMode: {ideal: "environment"}`; `<video playsinline muted
  autoplay>` (obrigatório no iOS); **lanterna** via
  `track.getCapabilities().torch` → `applyConstraints({advanced:[{torch:true}]})` (esconder
  o botão se não suportado — iOS não suporta); **Wake Lock** (`navigator.wakeLock`) durante
  a leitura contínua, readquirido em `visibilitychange`; foco contínuo se suportado.
- **Fallback "Tirar foto":** `<input type="file" accept="image/*" capture="environment">`
  (funciona mesmo sem getUserMedia).
- **Redução no cliente antes do envio:** imagens de câmera/foto reduzidas a ≤ 2560 px no maior
  lado, JPEG 0,9 (economiza Wi-Fi; respeitar orientação EXIF — `createImageBitmap(file,
  {imageOrientation:"from-image"})`).
- **iOS e autoplay de áudio:** "destravar" o `<audio>` no primeiro toque do usuário
  (tocar um WAV silencioso curto) para a fala automática da leitura contínua funcionar.
- Se `window.isSecureContext` for false e não houver getUserMedia: aviso explicando que é
  preciso abrir pelo endereço **https** e oferecer o botão "Tirar foto".

## Documentação

README: seção "Usar com o celular" (passo a passo com `start-lan.bat`, QR/PIN, aviso de
certificado no Android e no iPhone, instalar o certificado opcional `/ltts-local.crt` no iOS
— Ajustes → Geral → VPN e Gerenciamento de Dispositivos → instalar perfil, e depois Ajustes →
Geral → Sobre → Ajustes de Confiança de Certificados — firewall, solução de problemas:
"não abre no celular" (mesma rede, isolamento de AP/rede de convidados, firewall, IP mudou),
"câmera não liga" (precisa https, permissão do site), "sem som automático no iPhone" (tocar
uma vez na tela)). Seção "Alternativa: celular como webcam do PC" (DroidCam, Iriun, Windows
11 "Dispositivos móveis → Usar como câmera conectada" — depois escolher a câmera no seletor
do LTTS). Atualizar ARCHITECTURE.md (rotas e módulos novos) e a seção de privacidade
(modo LAN expõe o app só na rede local, com pareamento obrigatório).
