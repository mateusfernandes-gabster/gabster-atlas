@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"
title Gabster Atlas - Importacao Receita Federal

echo.
echo  ================================================
echo   GABSTER ATLAS - Base Receita Federal 2026-03
echo  ================================================
echo.

:: ── Verificar .env ─────────────────────────────────────────────────────────────
if not exist ".env" (
    echo [ERRO] Arquivo .env nao encontrado.
    echo        Execute setup.bat primeiro.
    pause
    exit /b 1
)

:: ── Verificar node_modules ─────────────────────────────────────────────────────
if not exist "node_modules" (
    echo [INFO] Instalando dependencias npm...
    call npm install
    if errorlevel 1 (
        echo [ERRO] Falha no npm install.
        pause
        exit /b 1
    )
)

:: ── Instalar unzipper ──────────────────────────────────────────────────────────
echo [INFO] Verificando pacote unzipper...
node -e "import('unzipper').then(() => process.exit(0)).catch(() => process.exit(1))" >nul 2>&1
if errorlevel 1 (
    echo [INFO] Instalando unzipper...
    call npm install unzipper
    if errorlevel 1 (
        echo [ERRO] Falha ao instalar unzipper.
        pause
        exit /b 1
    )
    echo [OK] unzipper instalado.
) else (
    echo [OK] unzipper ja instalado.
)

:: ── Pasta dos ZIPs ─────────────────────────────────────────────────────────────
echo.
set "RF_DIR=%USERPROFILE%\Documents\2026-03"
if not "%~1"=="" set "RF_DIR=%~1"

if not exist "!RF_DIR!" (
    echo [AVISO] Pasta padrao nao encontrada: !RF_DIR!
    echo.
    set /p RF_DIR=  Informe o caminho completo da pasta com os ZIPs da RF:
)

if not exist "!RF_DIR!" (
    echo [ERRO] Pasta nao encontrada: !RF_DIR!
    pause
    exit /b 1
)

echo [OK] Pasta RF: !RF_DIR!
echo.

:: ── Pergunta limpeza ───────────────────────────────────────────────────────────
set "LIMPAR=s"
set /p LIMPAR=  Limpar duplicatas HubSpot antes de importar? [S/n]:

if /i "!LIMPAR!"=="n" goto :pular_limpeza

echo.
echo [INFO] Limpando duplicatas...
node scripts\cleanup-duplicatas.js
if errorlevel 1 (
    echo [ERRO] Falha na limpeza. Verifique a conexao com o banco.
    pause
    exit /b 1
)

echo.
echo [INFO] Re-importando clientes HubSpot...
set "CSV_DEFAULT=%USERPROFILE%\Documents\Busca Instagram\clientes_gabster_para_enricher.csv"
set "CSV_PATH=!CSV_DEFAULT!"

if not exist "!CSV_PATH!" (
    set /p CSV_PATH=  Caminho do CSV de clientes HubSpot:
)

if exist "!CSV_PATH!" (
    node scripts\import-clientes-gabster.js "!CSV_PATH!"
) else (
    echo [AVISO] CSV nao encontrado, pulando re-importacao do HubSpot.
)

:pular_limpeza

:: ── Confirmacao importacao RF ──────────────────────────────────────────────────
echo.
echo [AVISO] A importacao pode levar 20-60 minutos.
echo         Os arquivos Estabelecimentos sao varios GB cada um.
echo.
set "CONFIRMAR=s"
set /p CONFIRMAR=  Iniciar importacao agora? [S/n]:

if /i "!CONFIRMAR!"=="n" goto :fim

echo.
node scripts\import-receita-federal.js "!RF_DIR!"
if errorlevel 1 (
    echo.
    echo [ERRO] Falha na importacao. Verifique o log acima.
    pause
    exit /b 1
)

:fim
echo.
echo  ================================================
echo   Concluido!
echo  ================================================
echo.
echo   Atlas: http://localhost:5173
echo   API:   http://localhost:4000/api/v1/dashboard/kpis
echo.
endlocal
pause
