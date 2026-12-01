@echo off
chcp 65001 >nul
setlocal
rem ==========================================================================
rem  LTTS 2.0 - inicia a interface web local em http://127.0.0.1:8000
rem  Uso: start.bat [--no-pause] [argumentos de "python -m ltts"]
rem  Os argumentos (ex.: --port 8080, --no-browser) sao repassados para
rem  "python -m ltts"; --no-pause e consumido aqui (nao espera tecla no final).
rem  Variaveis opcionais: LTTS_PORT, LTTS_HOST, LTTS_MODELS_DIR.
rem
rem  Atencao: caminhos podem ter parenteses - ex.: "LTTS-main (1)" ou
rem  "Program Files (x86)". Por isso nenhum caminho e expandido dentro de
rem  blocos if (...); as mensagens com caminho usam "call :missing".
rem ==========================================================================

cd /d "%~dp0"
set "PYTHONUTF8=1"
set "VPY=%~dp0.venv\Scripts\python.exe"
set "MODELS=%~dp0models"
if defined LTTS_MODELS_DIR set "MODELS=%LTTS_MODELS_DIR%"

rem Heuristica: aberto por duplo clique => cmdcmdline contem "/c" e o nome do script.
set "DO_PAUSE="
echo %cmdcmdline% | find /i "/c" >nul && echo %cmdcmdline% | find /i "%~nx0" >nul && set "DO_PAUSE=1"

rem Separa --no-pause dos argumentos repassados ao python -m ltts.
set "NO_PAUSE="
set "ARGS="
:parse_args
if "%~1"=="" goto :args_done
if /i "%~1"=="--no-pause" goto :opt_no_pause
set "ARGS=%ARGS% %1"
shift
goto :parse_args
:opt_no_pause
set "NO_PAUSE=1"
shift
goto :parse_args
:args_done
if defined NO_PAUSE set "DO_PAUSE="

set "MISSING="
if not exist "%VPY%" goto :no_venv
if not exist "%MODELS%\easyocr\latin_g2.pth" call :missing "Modelo de OCR ausente: %MODELS%\easyocr\latin_g2.pth"
if not exist "%MODELS%\easyocr\craft_mlt_25k.pth" call :missing "Modelo de OCR ausente: %MODELS%\easyocr\craft_mlt_25k.pth"
dir /b "%MODELS%\piper\*.onnx" >nul 2>&1 || call :missing "Nenhuma voz Piper - arquivo .onnx - encontrada em %MODELS%\piper"
goto :report

:no_venv
echo [ERRO] Ambiente virtual .venv não encontrado.
set "MISSING=1"

:report
if not defined MISSING goto :run
echo.
echo Parece que a instalação não foi feita ou não terminou.
echo Rode install.bat (duplo clique ou no terminal) com internet e tente de novo.
set "EXITCODE=1"
goto :end

:run
echo Iniciando o LTTS... (Ctrl+C para encerrar)
"%VPY%" -m ltts %ARGS%
set "EXITCODE=%ERRORLEVEL%"
if "%EXITCODE%"=="0" set "DO_PAUSE="
if not "%EXITCODE%"=="0" echo.
if not "%EXITCODE%"=="0" echo [ERRO] O LTTS foi encerrado com código %EXITCODE%. Veja as mensagens acima.

:end
if defined DO_PAUSE echo.
if defined DO_PAUSE pause
endlocal & exit /b %EXITCODE%

:missing
echo [ERRO] %~1
set "MISSING=1"
exit /b 0
