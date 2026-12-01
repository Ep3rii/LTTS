# LTTS 2.0: Leitura de Texto para Fala

O LTTS lê texto de **imagens, da webcam e de PDFs** (OCR) e o **fala em voz alta** com vozes
neurais. Tudo roda no seu computador, por uma interface web local aberta no navegador.

> **100% local e offline.** O reconhecimento de texto (EasyOCR) e a síntese de voz (Piper TTS)
> rodam na sua máquina, só com a CPU. Nenhuma imagem, texto ou áudio sai do computador. A
> internet só é usada **uma vez**, pelo `install.bat`, para baixar as dependências e os modelos.
> Depois disso o LTTS funciona sem conexão.

## Recursos

- **Câmera com leitura contínua.** Aponte a webcam para um texto: quando a cena fica parada, o
  LTTS lê sozinho. Textos repetidos são ignorados, e com "falar automaticamente" ligado cada
  leitura nova é falada em sequência. Há também o botão "Capturar e ler" e um seletor de câmera.
- **Imagens, uma ou em lote.** Arraste e solte (ou escolha) várias imagens
  (JPG, PNG, WEBP, BMP, TIFF, GIF). O progresso aparece arquivo por arquivo.
- **PDF.** Usa o texto embutido quando o PDF tem um; quando é digitalizado, faz OCR página por
  página. A opção "forçar OCR" está disponível.
- **Vozes neurais Piper**: pt-BR (Faber), en-US (Lessac) e es-ES (Davefx), com
  **velocidade** ajustável de 0,5× a 2,0×.
- **Idiomas do OCR**: português, inglês, espanhol, francês, alemão e italiano, combináveis.
- **Pré-processamento automático** (contraste adaptativo, redução de ruído, endireitamento do
  texto). O **modo avançado** traz contraste, brilho, binarização e limiar manuais, com prévia
  ao vivo.
- Texto editável, tipo do texto (palavra, frase, parágrafo), tempo e confiança média.
- Botões **Ouvir**, **Parar**, **Copiar**, **Baixar .txt** e **Baixar .wav**.
- Interface em português, responsiva, com modo claro/escuro e atalhos de teclado.
- **Modo celular.** Use a câmera do celular (Android ou iPhone) pela Wi-Fi de casa: pareamento
  por QR code ou PIN, layout próprio para tela pequena, lanterna, leitura contínua com a tela
  sempre ligada e a fala no celular, no computador ou nos dois. O OCR e a voz continuam rodando
  no PC. Veja [Usar com o celular](#usar-com-o-celular).

## Requisitos

| Item | Requisito |
| --- | --- |
| Sistema | Windows 10 ou 11 (64 bits) |
| Python | **3.12**, exatamente ([python.org/downloads](https://www.python.org/downloads/windows/)). 3.10, 3.11 e 3.13 **não** servem: as dependências fixadas (numpy 2.5, scipy 1.18, torch 2.15) exigem o 3.12 |
| Disco | cerca de **3 GB** (PyTorch CPU, dependências e modelos) |
| Hardware | qualquer CPU x64 moderna. **GPU não é necessária** |
| Webcam | opcional (só para a aba Câmera). Um celular na mesma rede Wi-Fi também serve |
| Celular (opcional) | Android com Chrome, Edge ou Firefox recente, ou iPhone/iPad com Safari (iOS 16.4 ou mais novo recomendado) |
| Internet | só durante a instalação (o modo celular usa só a rede local) |

Ao instalar o Python, marque **"Add python.exe to PATH"** e mantenha o **py launcher**.

## Instalação

1. Baixe ou clone este repositório.
2. Dê **duplo clique em `install.bat`** (ou rode no terminal).

O instalador:

1. encontra o Python 3.12 (`py -3.12`; se não houver, tenta `python`, desde que seja 3.12);
2. cria o ambiente virtual `.venv` (mantém o atual se ele usar Python 3.12; um `.venv` de
   outra versão ou quebrado é apagado e recriado);
3. atualiza o `pip`;
4. instala o PyTorch **CPU** (`torch==2.15.0`, `torchvision==0.29.2`) do índice
   `https://download.pytorch.org/whl/cpu`;
5. instala `requirements.txt` (inclui `cryptography` e `segno`, usados só pelo modo celular);
6. baixa os modelos para `models\` com `scripts\setup_models.py` (EasyOCR + vozes Piper).

Opções:

```bat
install.bat --dev                 :: inclui pytest, httpx e ruff (requirements-dev.txt)
install.bat --voices all          :: baixa todas as vozes do catálogo
install.bat --voices default      :: só as vozes padrão (pt-BR e en-US). É o padrão
install.bat --voices "pt_BR-faber-medium,es_ES-davefx-medium"   :: ids entre aspas
install.bat --force               :: baixa os modelos de novo mesmo se já existirem
install.bat --no-pause            :: não espera uma tecla no final
install.bat --help                :: ajuda (não instala nada)
```

Pode rodar o `install.bat` de novo sem medo: o que já foi baixado e carrega corretamente é
mantido. Um modelo que não carrega na verificação final (download corrompido, página de proxy
salva no lugar do arquivo) é renomeado para `.bad` e baixado de novo na próxima execução. Para
baixar tudo do zero, use `install.bat --force`.

## Uso

Dê **duplo clique em `start.bat`**. O navegador abre em **<http://127.0.0.1:8000>**.

O `start.bat` confere se o `.venv` e os modelos existem
(`models\easyocr\latin_g2.pth`, `models\easyocr\craft_mlt_25k.pth` e ao menos um `.onnx` em
`models\piper`). Se faltar algo, ele avisa para rodar o `install.bat`. Para encerrar, feche a
janela do terminal ou pressione `Ctrl+C`.

1. Escolha a aba **Câmera**, **Imagens** ou **PDF**.
2. No painel **Voz e idioma**, marque os idiomas do texto, escolha a voz e a velocidade.
3. O texto reconhecido aparece na caixa de resultado (dá para editar) e é lido com **Ouvir**.

### Linha de comando

Os argumentos do `start.bat` são repassados para `python -m ltts`, exceto `--no-pause`, que é do
próprio `start.bat` (não espera uma tecla quando o LTTS termina com erro; útil ao chamá-lo de
outro script ou do PowerShell):

```bat
start.bat --no-pause           :: não pausa no final, nem em caso de erro
start.bat --port 8080          :: outra porta
start.bat --no-browser         :: não abre o navegador automaticamente
start.bat --host 127.0.0.1     :: endereço de escuta (padrão: só a própria máquina)
start.bat --lan                :: modo celular: também abre HTTPS na rede local (porta 8443)
start.bat --lan --lan-port 9443   :: modo celular em outra porta HTTPS
start-lan.bat                  :: atalho para "start.bat --lan" (aceita os mesmos argumentos)

:: equivalente, direto pelo Python do ambiente virtual:
.venv\Scripts\python -m ltts --port 8080 --no-browser
.venv\Scripts\python -m ltts --lan --lan-port 8443
```

Variáveis de ambiente opcionais:

| Variável | Padrão | Uso |
| --- | --- | --- |
| `LTTS_PORT` | `8000` | porta do servidor |
| `LTTS_HOST` | `127.0.0.1` | endereço de escuta |
| `LTTS_MODELS_DIR` | `models\` do projeto | pasta dos modelos |
| `LTTS_LAN_PORT` | `8443` | porta HTTPS do modo celular (`--lan`) |
| `LTTS_CERT_DIR` | `certs\` do projeto | pasta do certificado autoassinado do modo celular |

Exemplo (no `cmd`): `set "LTTS_PORT=8080" && start.bat`.

## Usar com o celular

O celular (Android ou iPhone) abre o LTTS que está rodando no PC, pela **rede local**, e usa a
câmera traseira para fotografar o texto. A imagem vai do celular direto para o PC pela Wi-Fi; o
OCR e a voz rodam no PC, como sempre. **Nada passa pela internet.**

O navegador do celular só libera a câmera em páginas **https**. Por isso, no modo celular, o
LTTS cria sozinho um **certificado autoassinado** (fica em `certs\`, vale 397 dias e é refeito
quando vence ou quando o IP principal do PC muda) e abre uma segunda porta, HTTPS, só para a rede local.
O PC continua usando `http://127.0.0.1:8000`, sem aviso e sem pareamento.

### Passo a passo

1. Ligue o PC e o celular na **mesma rede Wi-Fi** (de preferência a rede principal, não a de
   convidados).
2. No PC, dê **duplo clique em `start-lan.bat`** (é o mesmo que `start.bat --lan`).
3. Na primeira vez, o **Firewall do Windows** pergunta se o Python pode se comunicar na rede:
   marque **Redes privadas** (e também **Redes de domínio**, se aparecer — PC de empresa) e
   clique em **Permitir acesso**. Se a sua Wi-Fi de casa estiver marcada como rede *pública* no
   Windows, troque para *privada* em *Configurações › Rede e Internet › Wi-Fi › (sua rede) ›
   Tipo de perfil de rede*. Numa rede de **empresa (domínio)** o tipo é *Domínio* e não dá para
   mudar: veja [Firewall do Windows](#firewall-do-windows).
4. O console mostra os endereços do PC na rede (ex.: `https://192.168.0.15:8443/pair?...`), o
   **PIN** de 6 dígitos e um **QR code**. No navegador do PC, o botão **Conectar celular** no
   cabeçalho mostra o mesmo QR code e o PIN.
5. No celular, **aponte a câmera para o QR code** (app Câmera do iPhone ou do Android, ou o
   Google Lens) e toque no link. Sem QR code, digite no navegador do celular o endereço
   `https://IP-DO-PC:8443` que aparece no console e informe o **PIN**.
6. O navegador avisa que a conexão "não é particular/segura" — é esperado, porque o certificado
   foi criado pelo seu próprio PC, e não por uma autoridade da internet:
   - **Android (Chrome/Edge):** toque em **Avançado** e depois em **Continuar para
     192.168.x.x (não seguro)**.
   - **iPhone/iPad (Safari):** toque em **Mostrar Detalhes** e depois em **visitar este site**
     (confirme em **Visitar Site**).
7. Pronto: o celular fica **pareado** até passar 7 dias sem usar o LTTS (o prazo recomeça a
   cada uso) ou até o LTTS ser reiniciado, e abre direto na aba **Câmera**. Permita o acesso à câmera quando o navegador pedir.

Dicas de uso:

- **Capturar** lê a imagem atual; **Leitura contínua** lê sozinha quando a imagem fica parada e
  mantém a **tela sempre ligada** enquanto está ativa (quando o navegador suporta Wake Lock).
- **Lanterna:** aparece no Android quando a câmera tem flash controlável. O iPhone não permite
  controlar a lanterna pelo navegador, então o botão fica escondido.
- **Trocar câmera** alterna entre a traseira e a frontal (ou outras lentes).
- **Tirar foto** usa o app de câmera do próprio celular — útil se a câmera ao vivo não abrir.
- **Tocar em:** escolha onde a fala sai: **Este aparelho** (celular), **Computador**
  (alto-falantes do PC) ou **Ambos**. **Parar** interrompe os dois. A escolha fica salva no
  celular.
- As fotos são reduzidas no próprio celular (até 2560 px no maior lado) antes do envio, para
  economizar Wi-Fi.
- **Gerar novo PIN/QR** (no diálogo *Conectar celular* do PC) desconecta todos os celulares
  pareados e cria um novo código. O PIN e o QR também mudam toda vez que o LTTS é reiniciado;
  os celulares já pareados precisam parear de novo.
- Errar o PIN 5 vezes bloqueia novas tentativas daquele aparelho por 60 s (o tempo dobra a cada
  novo bloqueio, até 1 h). Se a rede toda errar o PIN 30 vezes em 10 minutos, o PIN é trocado e
  o pareamento **por PIN** fica suspenso para todos por 60 s (dobrando, até 1 h); o QR code
  continua funcionando, e **Gerar novo PIN/QR** no PC libera na hora.

### Certificado opcional no iPhone/iPad

Para não ver o aviso de certificado no iPhone, instale o certificado do LTTS como confiável
(opcional; só vale para o certificado deste PC):

1. No Safari do iPhone, abra `https://IP-DO-PC:8443/ltts-local.crt` e toque em **Permitir**
   para baixar o perfil de configuração.
2. Abra **Ajustes › Geral › VPN e Gerenciamento de Dispositivos**, toque no perfil
   **LTTS (local)** e em **Instalar** (pede o código do iPhone).
3. Abra **Ajustes › Geral › Sobre › Ajustes de Confiança de Certificados** e ative a chave do
   **LTTS (local)**.

Se o **LTTS (local)** não aparecer nessa lista, o iOS não aceitou o certificado como confiável:
continue usando **Mostrar Detalhes › visitar este site**, que funciona do mesmo jeito.

Se o certificado for refeito (IP do PC mudou ou passou da validade), repita os passos e apague o
perfil antigo em *VPN e Gerenciamento de Dispositivos*. No Android não é preciso instalar nada:
use **Avançado › Continuar** no aviso.

### Firewall do Windows

O LTTS **não** altera o firewall sozinho. Se o celular não conecta, siga os passos abaixo
(todos como **administrador**).

**1. Se o aviso do Windows foi recusado** (ou não apareceu, comum em contas sem
administrador), o Windows criou regras de entrada que **bloqueiam** o Python. No firewall do
Windows, bloqueio vence liberação: a regra do passo 2 sozinha não resolve. Apague essas
regras num **PowerShell como administrador**:

```powershell
Get-NetFirewallRule -Direction Inbound | Where-Object { $_.DisplayName -like 'Python*' -and $_.Action -eq 'Block' } | Remove-NetFirewallRule
```

(Ou pelo `wf.msc` › *Regras de Entrada*: apague ou desative as regras **Python** com o ícone
de bloqueio.)

**2. Libere a porta 8443** nas redes privada e de domínio (nunca na pública), num **Prompt de
Comando como administrador**:

```bat
netsh advfirewall firewall add rule name="LTTS (celular)" dir=in action=allow protocol=TCP localport=8443 profile=private,domain
```

Para saber o tipo da sua rede, rode `Get-NetConnectionProfile` no PowerShell:
`NetworkCategory` mostra `Private` (privada), `Public` (pública) ou `DomainAuthenticated`
(domínio, PC de empresa — o tipo é definido pelo domínio e não dá para trocar). Numa rede
**pública** a regra não vale: troque a rede para privada (passo 3 do passo a passo).

**PC de empresa:** uma política de grupo (GPO) da TI pode ignorar regras criadas localmente.
Se, mesmo com os passos acima, o celular não conectar numa rede de domínio, peça à TI para
liberar a porta 8443/TCP para o LTTS (ou use a [alternativa da webcam](#alternativa-celular-como-webcam-do-pc)).

Para desfazer: `netsh advfirewall firewall delete rule name="LTTS (celular)"`. Se usar
`--lan-port`, troque `8443` pela porta escolhida.

### Problemas com o celular

| Problema | O que fazer |
| --- | --- |
| **A página não abre no celular** | Confira se o celular está na **mesma Wi-Fi** do PC (não nos dados móveis). Redes de **convidados** e roteadores com **isolamento de AP / isolamento de clientes** impedem que um aparelho veja o outro: use a rede principal ou desative o isolamento no roteador. Confira o **firewall** (acima: regras de bloqueio do Python, regra da porta para *privada* e *domínio*) e se a rede não está como *pública* no Windows. Em PC de empresa (rede de **domínio**), a TI pode ter bloqueado regras locais. Se o PC tem mais de um endereço (Wi-Fi e cabo, VPN, máquina virtual), teste os outros endereços listados no console. |
| **Funcionava e parou** | O **IP do PC mudou** (roteador reiniciou, outra rede). Reinicie o `start-lan.bat` e leia o QR code de novo: o certificado é refeito automaticamente para o novo IP. Para evitar, reserve um IP fixo para o PC no roteador (DHCP reservado). |
| **"Este aparelho não está pareado"** | O LTTS foi reiniciado ou o PIN foi trocado no PC. Leia o QR code de novo ou digite o novo PIN. |
| **A câmera não liga** | Use o endereço **https**://… (em http o navegador bloqueia a câmera). Permita a câmera para o site: no Chrome, cadeado/ícone ao lado do endereço › Permissões; no iPhone, *Ajustes › Safari › Câmera* ou o botão "aA" na barra de endereço › Ajustes do Site. Feche outros apps que estejam usando a câmera. Se nada funcionar, use **Tirar foto**. |
| **Sem som automático no iPhone** | O iOS só libera o áudio depois de um toque na página. Toque uma vez em qualquer botão (ex.: Capturar) antes de ligar a leitura contínua. Confira também a chave de silencioso do iPhone e o volume. |
| **Bloqueio por PIN errado** | Espere a contagem regressiva terminar ou leia o QR code, que não precisa de PIN. |
| **Som no computador não funciona** | A opção *Computador* só existe com o LTTS rodando no Windows. Confira o volume e o dispositivo de saída padrão do PC. |

## Alternativa: celular como webcam do PC

Se preferir não usar o modo celular, transforme o celular numa webcam do PC e use o LTTS
normalmente com `start.bat`. Depois de conectar, escolha a câmera no **seletor de câmera** da aba
Câmera do LTTS.

- **Windows 11 — Câmera conectada (Android):** em *Configurações › Bluetooth e dispositivos ›
  Dispositivos móveis*, ative *Permitir que este PC acesse seus dispositivos móveis*, clique em
  *Gerenciar dispositivos*, adicione o celular (app *Link para o Windows* no Android) e ative
  **Usar como câmera conectada**. Não precisa de programa extra no PC.
- **[DroidCam](https://www.dev47apps.com/)** (Android e iPhone): app no celular + cliente no PC;
  funciona por Wi-Fi ou USB.
- **[Iriun Webcam](https://iriun.com/)** (Android e iPhone): app no celular + programa no PC;
  conecta sozinho pela Wi-Fi.

Esses programas são de terceiros e não fazem parte do LTTS; confira a privacidade e a licença de
cada um.

## Arquitetura

```text
 Navegador (http://127.0.0.1:8000)          HTML/CSS/JS puro em ltts/static/ (sem CDN)
   câmera · imagens · PDF · voz · avançado
        │  fetch (multipart / JSON)  ▲  JSON · NDJSON (stream) · WAV · PNG
        ▼                            │
 ┌──────────────────────────────────────────────────────────────┐
 │ FastAPI + Uvicorn (ltts/api.py), só em 127.0.0.1             │
 └──────┬──────────────────┬───────────────────┬────────────────┘
        ▼                  ▼                   ▼
 preprocess.py        pdf.py (pypdfium2)    tts.py (Piper TTS, ONNX)
 Pillow + OpenCV      texto embutido ou ──┐       │
        │             render da página    │       ▼
        ▼                                 │   models/piper/*.onnx
 ocr.py (EasyOCR, PyTorch CPU) ◄──────────┘
        │
        ▼
 models/easyocr/ (craft_mlt_25k.pth, latin_g2.pth)
```

| Módulo | Responsabilidade |
| --- | --- |
| `ltts/__main__.py` | `python -m ltts`: sobe o Uvicorn e abre o navegador (com `--lan`, também o servidor HTTPS da rede local, o QR code e o PIN) |
| `ltts/config.py` | caminhos, limites, catálogo de vozes e idiomas do OCR |
| `ltts/errors.py` | exceções do projeto |
| `ltts/preprocess.py` | decodificação de imagens e pré-processamento (auto/manual/nenhum) |
| `ltts/ocr.py` | EasyOCR, ordem de leitura das linhas, classificação do texto |
| `ltts/tts.py` | vozes Piper e síntese em WAV |
| `ltts/pdf.py` | leitura de PDF: texto embutido ou OCR da página |
| `ltts/api.py` | aplicação FastAPI (rotas abaixo), filtro de rede e pareamento |
| `ltts/net.py` | IPs locais do PC e certificado autoassinado do modo celular |
| `ltts/pairing.py` | pareamento por QR code/PIN, sessões e limite de tentativas |
| `ltts/host_audio.py` | toca a fala nos alto-falantes do PC (opção *Tocar em › Computador*) |
| `ltts/static/` | interface web (`index.html`, `app.js`, `styles.css`) e página de pareamento (`pair.html`, `pair.js`) |
| `scripts/setup_models.py` | download dos modelos. **É a única parte que usa a internet** |

Os contratos detalhados de cada módulo estão em [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md);
os do modo celular, em [`docs/MOBILE.md`](docs/MOBILE.md).

No modo celular (`--lan`), o mesmo app atende em dois endereços, no mesmo processo:
`http://127.0.0.1:8000` (o próprio PC, sem pareamento) e `https://<IP do PC>:8443` (celulares
na rede local, com certificado autoassinado e pareamento obrigatório).

## API

Todas as rotas ficam em `http://127.0.0.1:8000` (e, no modo celular, também em
`https://<IP do PC>:8443`). Os erros vêm como `{"detail": "<mensagem>"}`: 400 (entrada
inválida), 401 (celular não pareado), 403 (requisição de outro site ou de fora do PC sem o modo
celular), 404 (voz inexistente), 413 (arquivo ou requisição grande demais), 429 (PIN bloqueado
por excesso de tentativas), 501 (som no PC indisponível neste sistema) e 503 (modelos
ausentes).

Limites: imagem até 25 MB e 60 megapixels; PDF até 100 MB e 300 páginas; lote com até 50
arquivos e 512 MB no total (um arquivo acima do limite vira erro só dele, o lote continua).
Imagens e páginas de PDF grandes são reduzidas para até ~16 megapixels antes do OCR.

Proteção do servidor local: só são aceitos os endereços `127.0.0.1`, `localhost` e `[::1]`
(cabeçalho `Host`; protege contra *DNS rebinding*), e requisições `POST` com cabeçalho `Origin`
de outro site recebem 403 (um site aberto no navegador não consegue disparar leituras no
LTTS). Ferramentas como `curl` não mandam `Origin` e funcionam normalmente.

No modo celular, requisições vindas de fora do PC só são aceitas com `Host` igual a um IP local
do PC, `localhost`, o nome do computador ou `<nome>.local`, e só depois do pareamento (cookie de
sessão `HttpOnly`, `Secure`, `SameSite=Strict`). Sem pareamento, as rotas `/api/*` respondem
401 e a página inicial redireciona para `/pair`. Sem o modo celular, qualquer acesso de fora do
PC recebe 403.

| Método e rota | Entrada | Saída |
| --- | --- | --- |
| `GET /` | | interface web |
| `GET /api/health` | | `{"status","version","ocr_models","voices_available","client_is_local","lan","host_audio","paired"}` |
| `GET /api/config` | | idiomas do OCR, vozes, voz padrão, limites |
| `POST /api/ocr` | multipart `file` (imagem) + `languages`, `mode`, `alpha`, `beta`, `threshold`, `binarize`, `deskew`, `min_confidence`, `preview` | JSON com `text`, `lines`, `text_type`, `elapsed_ms` (e `preview` em PNG base64) |
| `POST /api/preview` | multipart `file` + campos de pré-processamento | `image/png` pré-processada (sem OCR) |
| `POST /api/tts` | JSON `{"text", "voice"?, "speed"?}` | `audio/wav` |
| `POST /api/pdf` | multipart `file` (PDF) + `languages`, pré-processamento, `force_ocr`, `dpi` | NDJSON: `meta`, `page`…, `done` (ou `error`) |
| `POST /api/batch` | multipart `files` (imagens e/ou PDFs) + mesmos campos | NDJSON: `meta`, `item`/`error` por arquivo, `done` |
| `GET /pair` | `?token=` opcional (vem no QR code) | token válido: pareia e redireciona para `/`; senão, página de PIN |
| `POST /api/pair` | JSON `{"pin"}` (celular) | `{"ok":true}` + cookie de sessão; 401 PIN errado; 429 `{"detail","retry_after"}` |
| `GET /api/pairing` | só no PC | `{"enabled","lan_port","ips","urls":[{"ip","url","qr_svg"}],"pin","sessions","cert_url"}` |
| `POST /api/pairing/reset` | só no PC | novo PIN/QR, desconecta os celulares; mesmo formato de `GET /api/pairing` |
| `GET /ltts-local.crt` | | certificado do modo celular (DER), para instalar no iPhone; 404 sem `--lan` |
| `POST /api/host-audio/play` | JSON `{"text","voice"?,"speed"?}` (PC ou celular pareado) | 202 `{"ok":true,"duration_s"}`: fala nos alto-falantes do PC |
| `POST /api/host-audio/stop` | | `{"ok":true}`: para o som no PC |

Exemplo:

```bat
curl -F "file=@foto.jpg" -F "languages=pt,en" http://127.0.0.1:8000/api/ocr
curl -H "Content-Type: application/json" -d "{\"text\":\"Olá, mundo\"}" -o fala.wav http://127.0.0.1:8000/api/tts
```

## Desenvolvimento

```bat
install.bat --dev
.venv\Scripts\python -m pytest                 :: testes rápidos (os que exigem modelos são pulados se faltarem)
.venv\Scripts\python -m pytest -m models       :: só os testes com modelos reais
.venv\Scripts\python -m ruff check .
.venv\Scripts\python -m ruff format .
```

Regras do projeto: Python 3.12 com type hints, `ruff` (linha de 100 colunas), mensagens ao
usuário em português do Brasil e **nenhum acesso à rede em código de runtime**. O frontend
não usa CDN nem etapa de build. Os arquivos `.bat` usam CRLF (veja `.gitattributes`).

## Solução de problemas

| Problema | O que fazer |
| --- | --- |
| **A câmera não aparece / permissão negada** | Clique no ícone de câmera/cadeado na barra de endereço e permita o acesso para `127.0.0.1`. Feche outros programas que estejam usando a webcam (Teams, Zoom, OBS). Em *Configurações do Windows › Privacidade › Câmera*, deixe os aplicativos da área de trabalho usarem a câmera. Use o endereço `http://127.0.0.1:8000` ou `http://localhost:8000`: outros endereços não são "contexto seguro" e o navegador bloqueia a câmera. |
| **Porta 8000 ocupada** ("address already in use") | `start.bat --port 8080` ou `set LTTS_PORT=8080`. Para ver quem usa a porta: `netstat -ano \| findstr :8000`. |
| **"Modelos ausentes"** (aviso na página ou no `start.bat`) | Rode `install.bat` com internet. Ele só baixa o que falta (e o que não carregou). Para baixar tudo de novo: `install.bat --force`. |
| **Modelo ou voz corrompido** (ex.: "não carregou offline") | Rode `install.bat` de novo: o arquivo inválido é descartado e baixado outra vez. Se persistir, `install.bat --force`. |
| **Python não encontrado / versão errada** | Instale o Python 3.12 do python.org marcando "Add python.exe to PATH" e rode o `install.bat` de novo. Um `.venv` criado com outra versão é recriado automaticamente. |
| **`start.bat` fecha na hora** | Se o caminho da pasta tiver caracteres especiais além de parênteses (ex.: `&`, `%`, `!`), mova o projeto para uma pasta simples, como `C:\LTTS`. |
| **O navegador não abre sozinho** | Abra `http://127.0.0.1:8000` manualmente. O LTTS testa o servidor sem usar o proxy do sistema, então proxies corporativos não interferem. |
| **Antivírus bloqueia ou deixa lento** | Alguns antivírus analisam cada `.dll`/`.pyd` do PyTorch na primeira execução. Se o início estiver muito lento ou algo for bloqueado, adicione a pasta do projeto às exclusões. Com `start.bat`, o LTTS só escuta em `127.0.0.1` e não precisa de liberação no firewall (o modo celular precisa; veja [Firewall do Windows](#firewall-do-windows)). |
| **Lentidão na CPU** | A 1ª leitura carrega os modelos (alguns segundos). Depois disso: marque só os idiomas necessários, use imagens menores ou recortadas, prefira o modo de pré-processamento "auto" e, em PDFs com texto embutido, deixe "forçar OCR" desligado. Fotos de câmera muito grandes são reduzidas automaticamente. |
| **Erro ao instalar o PyTorch** | Verifique o espaço em disco (cerca de 3 GB) e a conexão, e rode `install.bat` de novo. Confirme que o Python é de 64 bits. |
| **Caracteres estranhos no terminal** | Os scripts usam `chcp 65001` (UTF-8). Use o Windows Terminal ou uma fonte com suporte a acentos. |

## Privacidade

- Imagens, PDFs, textos e áudios são processados **só na memória da sua máquina** e não são
  enviados para nenhum servidor. Os arquivos enviados não são guardados pelo LTTS.
- Com `start.bat`, o servidor escuta apenas em `127.0.0.1`, então outros computadores da rede
  não o acessam.
- No **modo celular** (`start-lan.bat`), o LTTS também fica acessível **só na rede local**, por
  HTTPS, e cada aparelho precisa ser **pareado** (QR code ou PIN) antes de usar qualquer função.
  O PIN e as sessões ficam só na memória e são apagados quando o LTTS fecha. As fotos vão do
  celular direto para o PC; **nada sai para a internet**. O certificado e a chave ficam em
  `certs\` (fora do Git). Para parar de compartilhar, feche o LTTS ou use **Gerar novo PIN/QR**.
- Não há telemetria, contas, CDN nem fontes externas. A interface é servida localmente.
- A rede só é usada pelo `install.bat` (pip, índice do PyTorch, Hugging Face para as vozes e
  servidores do EasyOCR para os modelos de OCR).

## Licenças de terceiros

| Componente | Licença |
| --- | --- |
| [EasyOCR](https://github.com/JaidedAI/EasyOCR) e seus modelos | Apache-2.0 |
| [Piper TTS](https://github.com/OHF-Voice/piper1-gpl) (`piper-tts` 1.8, OHF-Voice/piper1-gpl) | **GPL-3.0** (a partir da versão 1.3) |
| Vozes Piper ([rhasspy/piper-voices](https://huggingface.co/rhasspy/piper-voices)) | licença própria de cada voz, no *model card* (`MODEL_CARD`) de cada uma |
| [PyTorch](https://pytorch.org/) / torchvision | BSD-3-Clause |
| [pypdfium2](https://github.com/pypdfium2-team/pypdfium2) / PDFium | Apache-2.0 / BSD-3-Clause |
| FastAPI, Starlette, Uvicorn, python-multipart | MIT / BSD-3-Clause |
| OpenCV (opencv-python-headless) | Apache-2.0 |
| NumPy / Pillow | BSD-3-Clause / MIT-CMU (HPND) |
| [cryptography](https://github.com/pyca/cryptography) (certificado do modo celular) | Apache-2.0 ou BSD-3-Clause (à escolha) |
| [segno](https://github.com/heuer/segno) (QR code) | BSD-3-Clause |

O `piper-tts` é GPL-3.0. Ao redistribuir o LTTS junto com ele, respeite os termos da GPL.
Confira a licença de cada voz antes de usar o áudio gerado em fins comerciais.

## Changelog

### 2.0: reescrita local

- Tudo roda **localmente e offline**: OCR com **EasyOCR** (CPU) e vozes neurais com **Piper**.
- Interface web local (FastAPI + HTML/JS puro) no lugar do Streamlit.
- Leitura contínua pela câmera, imagens em lote, PDF (texto embutido ou OCR), vários idiomas,
  várias vozes, controle de velocidade, pré-processamento automático com modo avançado.
- Instalação em um clique (`install.bat`) e início com `start.bat`.
- **Modo celular** (`start-lan.bat`): câmera do Android/iPhone pela rede local, em HTTPS com
  certificado autoassinado, pareamento por QR code + PIN, layout mobile, lanterna, tela sempre
  ligada na leitura contínua e fala no celular, no PC ou nos dois.
- Removidos `app.py`, `packages.txt` e `.devcontainer/` da versão 1.x. Eles continuam no
  histórico do repositório.

### 1.x

- App **Streamlit** (`app.py`) com OCR via **Tesseract** (instalado à parte) e voz via
  **gTTS**, que depende da internet (serviço online do Google). Foi publicado em
  `lttsai.streamlit.app`.
