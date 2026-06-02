@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"
title Gabster Atlas - Backend API

echo.
echo  ================================================
echo   GABSTER ATLAS - Backend API  (porta 4000)
echo  ================================================
echo.

if not exist .env (
    echo [ERRO] Arquivo .env nao encontrado.
    echo        Execute setup.bat primeiro.
    pause
    exit /b 1
)

if not exist node_modules (
    echo [INFO] Instalando dependencias...
    call npm install
    if errorlevel 1 (
        echo [ERRO] Falha no npm install.
        pause
        exit /b 1
    )
)

echo  API:     http://localhost:4000/api/v1
echo  Health:  http://localhost:4000/health
echo  Front:   http://localhost:5173  (rode npm run dev no front-end)
echo.
echo  Pressione Ctrl+C para parar.
echo.

npm run dev
