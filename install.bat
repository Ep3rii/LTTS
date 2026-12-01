@echo off
chcp 65001 >nul
setlocal
rem ==========================================================================
rem  LTTS 2.0 - instalador para Windows
rem  Cria o ambiente virtual (.venv), instala as dependencias (PyTorch CPU,
rem  EasyOCR, Piper TTS...) e baixa os modelos para a pasta models\.
rem  Esta e a UNICA etapa que usa a internet; depois o LTTS roda offline.
rem
rem  Uso: install.bat [--dev] [--voices all^|default^|id1,id2] [--force] [--no-pause] [--help]
rem ==========================================================================

cd /d "%~dp0"
set "PYTHONUTF8=1"
set "DEV="
set "FORCE="
set "NO_PAUSE="
set "VOICES=default"
set "PY="
set "VPY=%~dp0.venv\Scripts\python.exe"

rem Heuristica: aberto por duplo clique => cmdcmdline contem "/c" e o nome do script.
set "DO_PAUSE="
echo %cmdcmdline% | find /i "/c" >nul && echo %cmdcmdline% | find /i "%~nx0" >nul && set "DO_PAUSE=1"

for %%A in (%*) do if /i "%%~A"=="--no-pause" set "NO_PAUSE=1"
if defined NO_PAUSE set "DO_PAUSE="

:parse_args
if "%~1"=="" goto :args_done
if /i "%~1"=="--help" goto :help
if /i "%~1"=="-h" goto :help
if "%~1"=="/?" goto :help
if /i "%~1"=="--dev" (
    set "DEV=1"
    shift
    goto :parse_args
)
if /i "%~1"=="--no-pause" (
    set "NO_PAUSE=1"
    shift
    goto :parse_args
)
if /i "%~1"=="--force" (
    set "FORCE=--force"
    shift
    goto :parse_args
)
if /i "%~1"=="--voices" (
    if "%~2"=="" (
        echo [ERRO] --voices exige um valor: all, default ou ids separados por virgula entre aspas.
        set "EXITCODE=2"
        goto :end
    )
    set "VOICES=%~2"
    shift
    shift
    goto :parse_args
)
echo [ERRO] Argumento desconhecido: %1
echo Use install.bat --help para ver as opções.
set "EXITCODE=2"
goto :end

:args_done
if defined NO_PAUSE set "DO_PAUSE="

echo.
echo ============================================================
echo   LTTS 2.0 - Instalação
echo ============================================================
echo.

rem --------------------------------------------------------------------------
rem 1. Ambiente virtual
rem --------------------------------------------------------------------------
if not exist "%VPY%" goto :find_python
rem As dependências fixadas (numpy 2.5, scipy 1.18, torch 2.15...) exigem Python 3.12.
rem Um .venv criado com outra versão nunca vai instalar: recria do zero.
"%VPY%" -c "import sys; sys.exit(0 if sys.version_info[:2] == (3, 12) else 1)" >nul 2>&1
if not errorlevel 1 (
    echo [1/5] Ambiente virtual .venv já existe - mantendo.
    goto :venv_ready
)
echo [1/5] O .venv existente não usa Python 3.12 ou está quebrado - recriando...
rmdir /s /q .venv
if exist .venv (
    echo [ERRO] Não foi possível apagar a pasta .venv. Feche programas que a usem,
    echo        apague a pasta .venv manualmente e rode install.bat novamente.
    set "EXITCODE=1"
    goto :end
)

:find_python
echo [1/5] Procurando Python 3.12...
py -3.12 -c "import sys" >nul 2>&1 && set "PY=py -3.12"
if defined PY goto :python_found
python -c "import sys; sys.exit(0 if sys.version_info[:2] == (3, 12) else 1)" >nul 2>&1 && set "PY=python"
if defined PY goto :python_found

echo.
echo [ERRO] Python 3.12 não foi encontrado.
echo        O LTTS precisa do Python 3.12 - versões 3.10, 3.11 e 3.13 não servem,
echo        porque as dependências fixadas exigem exatamente o 3.12.
echo        Baixe em: https://www.python.org/downloads/release/python-3120/
echo        Lista de versões: https://www.python.org/downloads/windows/
echo        Durante a instalação, marque "Add python.exe to PATH" e mantenha o
echo        "py launcher" selecionado. Depois rode install.bat novamente.
set "EXITCODE=1"
goto :end

:python_found
for /f "delims=" %%V in ('%PY% -c "import sys; print(sys.version.split()[0])"') do echo       Usando Python %%V (%PY%)
echo       Criando ambiente virtual em .venv ...
%PY% -m venv .venv
if errorlevel 1 (
    echo [ERRO] Falha ao criar o ambiente virtual .venv.
    set "EXITCODE=1"
    goto :end
)
if not exist "%VPY%" (
    echo [ERRO] O ambiente virtual foi criado, mas .venv\Scripts\python.exe não existe.
    set "EXITCODE=1"
    goto :end
)

:venv_ready
rem --------------------------------------------------------------------------
rem 2. pip
rem --------------------------------------------------------------------------
echo.
echo [2/5] Atualizando o pip...
"%VPY%" -m pip install --upgrade pip
if errorlevel 1 (
    echo [ERRO] Falha ao atualizar o pip. Verifique sua conexão com a internet.
    set "EXITCODE=1"
    goto :end
)

rem --------------------------------------------------------------------------
rem 3. PyTorch (somente CPU)
rem --------------------------------------------------------------------------
echo.
echo [3/5] Instalando PyTorch (versão CPU, sem GPU)... isto pode demorar.
"%VPY%" -m pip install torch==2.15.0 torchvision==0.29.2 --index-url https://download.pytorch.org/whl/cpu
if errorlevel 1 (
    echo [ERRO] Falha ao instalar o PyTorch. Verifique sua conexão com a internet
    echo        e se há espaço livre em disco - cerca de 3 GB no total.
    set "EXITCODE=1"
    goto :end
)

rem --------------------------------------------------------------------------
rem 4. Demais dependências
rem --------------------------------------------------------------------------
echo.
echo [4/5] Instalando dependências - requirements.txt ...
"%VPY%" -m pip install -r requirements.txt
if errorlevel 1 (
    echo [ERRO] Falha ao instalar as dependências de requirements.txt.
    set "EXITCODE=1"
    goto :end
)
if not defined DEV goto :deps_done
echo       Instalando dependências de desenvolvimento - requirements-dev.txt ...
"%VPY%" -m pip install -r requirements-dev.txt
if errorlevel 1 (
    echo [ERRO] Falha ao instalar as dependências de requirements-dev.txt.
    set "EXITCODE=1"
    goto :end
)
:deps_done

rem --------------------------------------------------------------------------
rem 5. Modelos (EasyOCR + vozes Piper)
rem --------------------------------------------------------------------------
echo.
echo [5/5] Baixando modelos de OCR e voz para a pasta models\ - vozes: %VOICES%
if not exist "scripts\setup_models.py" (
    echo [ERRO] scripts\setup_models.py não encontrado. A cópia do projeto está incompleta.
    set "EXITCODE=1"
    goto :end
)
"%VPY%" scripts\setup_models.py --voices "%VOICES%" %FORCE%
if errorlevel 1 (
    echo [ERRO] Falha ao baixar ou verificar os modelos.
    echo        Rode install.bat novamente: o que já foi baixado e é válido é mantido,
    echo        e arquivos que não carregaram são descartados e baixados de novo.
    echo        Para baixar todos os modelos do zero, use: install.bat --force
    set "EXITCODE=1"
    goto :end
)

echo.
echo ============================================================
echo   Instalação concluída!
echo   Para usar o LTTS, rode start.bat (ou dê duplo clique nele).
echo   A partir de agora tudo funciona offline.
echo ============================================================
set "EXITCODE=0"
goto :end

:help
echo LTTS 2.0 - instalador
echo.
echo Uso: install.bat [opções]
echo.
echo   --dev              instala também as ferramentas de desenvolvimento
echo                      - pytest, httpx, ruff - de requirements-dev.txt
echo   --voices VALOR     vozes Piper a baixar: default, all ou ids separados
echo                      por vírgula ENTRE ASPAS, por exemplo:
echo                      --voices "pt_BR-faber-medium,es_ES-davefx-medium"
echo   --force            baixa os modelos de novo mesmo se já existirem
echo                      - use se um modelo estiver corrompido
echo   --no-pause         não espera uma tecla no final
echo   --help             mostra esta ajuda e sai sem fazer nada
echo.
echo Etapas: cria .venv com Python 3.12, atualiza o pip, instala o PyTorch CPU,
echo instala requirements.txt e baixa os modelos com scripts\setup_models.py.
echo Somente a instalação usa a internet; o LTTS roda 100%% offline depois.
set "EXITCODE=0"
set "DO_PAUSE="
goto :end

:end
if not defined EXITCODE set "EXITCODE=1"
if "%EXITCODE%" NEQ "0" if "%EXITCODE%" NEQ "2" (
    echo.
    echo A instalação não foi concluída. Veja a mensagem de erro acima.
)
if defined DO_PAUSE (
    echo.
    pause
)
endlocal & exit /b %EXITCODE%
