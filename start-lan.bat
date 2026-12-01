@echo off
chcp 65001 >nul
setlocal
rem ==========================================================================
rem  LTTS 2.0 - modo celular (rede local)
rem  Inicia o LTTS como o start.bat e tambem abre o acesso pela rede local,
rem  em HTTPS (porta 8443), para usar a camera do celular. No console aparecem
rem  o QR code, o PIN e os enderecos para abrir no celular.
rem  Uso: start-lan.bat [--no-pause] [argumentos de "python -m ltts"]
rem  Ex.: start-lan.bat --lan-port 9443 --no-browser
rem  Equivale a: start.bat --lan [argumentos]
rem
rem  Atencao: caminhos podem ter parenteses - ex.: "LTTS-main (1)". Por isso
rem  nenhum caminho e expandido dentro de blocos if (...).
rem ==========================================================================

cd /d "%~dp0"
set "STARTBAT=%~dp0start.bat"

rem Heuristica: aberto por duplo clique => cmdcmdline contem "/c" e o nome do script.
rem (O start.bat procura o proprio nome, por isso a pausa e decidida aqui.)
set "DO_PAUSE="
echo %cmdcmdline% | find /i "/c" >nul && echo %cmdcmdline% | find /i "%~nx0" >nul && set "DO_PAUSE=1"

rem Separa --no-pause dos argumentos repassados ao start.bat.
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

if not exist "%STARTBAT%" goto :no_start
call "%STARTBAT%" --no-pause --lan %ARGS%
set "EXITCODE=%ERRORLEVEL%"
if "%EXITCODE%"=="0" set "DO_PAUSE="
goto :end

:no_start
echo [ERRO] start.bat não encontrado na pasta do LTTS.
set "EXITCODE=1"

:end
if defined DO_PAUSE echo.
if defined DO_PAUSE pause
endlocal & exit /b %EXITCODE%
