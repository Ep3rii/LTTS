# Avisos de terceiros (THIRD_PARTY_NOTICES)

O LTTS redistribui, em `web/vendor/` e `web/models/`, bibliotecas e modelos de terceiros.
Eles são servidos pelo GitHub Pages junto com o app e executados **no navegador de quem usa**.
Cada componente continua sob a sua própria licença, listada abaixo. Os textos completos das
licenças estão nos repositórios de origem (e, quando o pacote os traz, em `web/vendor/**`).

> Este arquivo lista licenças **de terceiros**. Ele não define a licença do código do próprio
> LTTS (veja a seção "Licenças" do [README](README.md)).

| Componente | Versão | Onde está | Licença | Origem |
| --- | --- | --- | --- | --- |
| tesseract.js | 7.0.0 | `web/vendor/tesseract/tesseract.esm.min.js`, `worker.min.js` | Apache-2.0 | https://github.com/naptha/tesseract.js |
| tesseract.js-core (Tesseract OCR + Leptonica compilados em WASM) | 7.0.0 | `web/vendor/tesseract/core/` | Apache-2.0 (Tesseract); Leptonica: licença BSD de 2 cláusulas | https://github.com/naptha/tesseract.js-core · https://github.com/tesseract-ocr/tesseract · http://www.leptonica.org |
| tessdata_best (`por`, `eng`) | main | `web/models/tesseract/*.traineddata.gz` (recompactados com gzip) | Apache-2.0 | https://github.com/tesseract-ocr/tessdata_best |
| PDF.js (`pdfjs-dist`, build legacy) | 6.5.438 | `web/vendor/pdfjs/` | Apache-2.0 | https://github.com/mozilla/pdf.js |
| ↳ core-js (embutido no build legacy) | 3.x | dentro de `pdf.min.mjs` / `pdf.worker.min.mjs` | MIT | https://github.com/zloirock/core-js |
| ↳ CMaps da Adobe | — | `web/vendor/pdfjs/cmaps/` | BSD-3-Clause (Adobe) | https://github.com/adobe-type-tools/cmap-resources |
| ↳ Fontes Foxit | — | `web/vendor/pdfjs/standard_fonts/Foxit*.pfb` | ver `LICENSE_FOXIT` (permissiva, estilo BSD) | (pdf.js) |
| ↳ Fontes Liberation | — | `web/vendor/pdfjs/standard_fonts/Liberation*.ttf` | SIL Open Font License 1.1 (`LICENSE_LIBERATION`) | https://github.com/liberationfonts |
| ONNX Runtime Web (`onnxruntime-web`, backend WASM) | 1.31.1 | `web/vendor/ort/` | MIT | https://github.com/microsoft/onnxruntime |
| OpenCV.js (`@techstark/opencv-js`) | 5.0.0-release.1 | `web/vendor/opencv/opencv.js` | Apache-2.0 | https://github.com/opencv/opencv · https://github.com/TechStark/opencv-js |
| piper-tts-web (`@mintplex-labs/piper-tts-web`) — módulo JS do `piper_phonemize` | 1.0.5 | `web/vendor/piper/piper_phonemize.mjs` | MIT | https://github.com/Mintplex-Labs/piper-tts-web |
| piper-wasm (`@diffusionstudio/piper-wasm`) — `piper_phonemize` em WASM | 1.0.0 | `web/vendor/piper/piper_phonemize.wasm` | MIT (o pacote) — **mas contém o espeak-ng, GPL-3.0** (abaixo) | https://github.com/diffusion-studio/piper-wasm |
| ↳ piper-phonemize | — | dentro do `.wasm` | MIT | https://github.com/rhasspy/piper-phonemize |
| ↳ **espeak-ng** (programa + dados de idiomas) | — | dentro de `piper_phonemize.wasm` e `piper_phonemize.data` | **GPL-3.0-or-later** | https://github.com/espeak-ng/espeak-ng |
| Voz Piper `pt_BR-faber-medium` | piper-voices v1.0.0 | `web/models/piper/pt_BR-faber-medium.onnx(.json)` | Dataset: CC0 (segundo o MODEL_CARD). Ajustada a partir da voz `en_US-lessac-medium` (ver nota) | https://huggingface.co/rhasspy/piper-voices/blob/v1.0.0/pt/pt_BR/faber/medium/MODEL_CARD · dataset: https://github.com/NabuCasa/voice-datasets |
| FrequencyWords `pt_br_50k` | 2018 | `web/models/dict/pt_br_50k.txt` | **CC-BY-SA 4.0** — © Hermit Dave; derivado de legendas do OpenSubtitles | https://github.com/hermitdave/FrequencyWords |

## Notas importantes

### espeak-ng (GPL-3.0)

A voz neural Piper precisa converter texto em fonemas, e isso é feito pelo **espeak-ng**,
licenciado sob **GPL versão 3 ou posterior**. Ele está compilado dentro de
`web/vendor/piper/piper_phonemize.wasm` (com os dados em `piper_phonemize.data`).

Ao **distribuir** esses arquivos (publicar o site, copiar a pasta `web/`, empacotar o app),
valem as obrigações da GPL-3.0 para essa parte: manter o aviso de licença, informar onde
obter o **código-fonte correspondente** (espeak-ng: https://github.com/espeak-ng/espeak-ng;
compilação para WASM: https://github.com/diffusion-studio/piper-wasm e
https://github.com/rhasspy/piper-phonemize) e não impor restrições adicionais a quem recebe.
Quem tiver dúvidas sobre o efeito disso no restante do projeto deve buscar orientação jurídica;
a voz Piper é **opcional** e o restante do app (OCR, vozes do sistema) não depende dela.

### Voz `pt_BR-faber-medium`

O MODEL_CARD do rhasspy/piper-voices informa o dataset de origem (NabuCasa voice-datasets)
com licença **CC0**, e que o modelo foi **ajustado (fine-tuning) a partir da voz en_US
"lessac" medium**. O dataset Lessac (Blizzard Challenge 2011) tem termos de uso próprios,
voltados a pesquisa/uso não comercial. Antes de qualquer uso comercial, verifique esses termos.

### FrequencyWords (CC-BY-SA 4.0)

A lista `pt_br_50k.txt` é usada sem modificação como dicionário de frequência para a correção
ortográfica do OCR. Atribuição: **Hermit Dave — FrequencyWords**
(https://github.com/hermitdave/FrequencyWords), licença
[CC-BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). Versões modificadas dessa lista
devem ser compartilhadas sob a mesma licença.

### Apache-2.0

tesseract.js, tesseract.js-core, tessdata_best, PDF.js e OpenCV.js são distribuídos sob a
[Licença Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0). Os arquivos foram copiados
sem modificação a partir dos pacotes npm (`npm run vendor`), exceto os `.traineddata`, que foram
apenas comprimidos com gzip.

### MIT

ONNX Runtime Web, piper-tts-web, piper-wasm, piper-phonemize e core-js são distribuídos sob a
licença MIT: o aviso de copyright e de permissão de cada projeto deve acompanhar cópias
substanciais do software (ver os repositórios de origem).
