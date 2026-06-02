@echo off
title Gabster Atlas - Stack Completa

echo.
echo  ================================================
echo   GABSTER ATLAS - Stack Completa
echo.
echo   Backend API  -> http://localhost:4000
echo   Front-end    -> http://localhost:5173
echo   Enricher-v1  -> http://localhost:3099
echo  ================================================
echo.

:: Backend
echo [1/3] Iniciando Backend API (porta 4000)...
start "Atlas API" cmd /k "cd /d "%~dp0" && npm run dev"
timeout /t 3 /nobreak >nul

:: Front-end
echo [2/3] Iniciando Front-end (porta 5173)...
start "Atlas Frontend" cmd /k "cd /d "%~dp0.." && npm run dev"
timeout /t 2 /nobreak >nul

:: Enricher-v1
echo [3/3] Iniciando Enricher-v1 (porta 3099)...
set ENRICHER=%~dp0..\..\
if exist "%ENRICHER%start.bat" (
    start "Enricher-v1" cmd /k "cd /d "%ENRICHER%" && start.bat"
) else (
    echo [AVISO] Enricher-v1 nao encontrado. Pulando.
)

timeout /t 3 /nobreak >nul
echo.
echo  Abrindo dashboard...
start http://localhost:5173

echo.
echo  Todos os servicos iniciados.
pause
