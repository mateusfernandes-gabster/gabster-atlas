@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"
title Gabster Atlas - Setup Inicial

echo.
echo  ================================================
echo   GABSTER ATLAS - Setup do Backend
echo  ================================================
echo.

:: ── 1. Node.js ───────────────────────────────────────────────
echo [1/6] Verificando Node.js...
node --version >nul 2>&1
if errorlevel 1 (
    echo [ERRO] Node.js nao encontrado.
    echo        Baixe em: https://nodejs.org  ^(versao 22 LTS^)
    pause
    exit /b 1
)
for /f "tokens=*" %%i in ('node --version') do set NODE_VER=%%i
echo [OK] Node.js !NODE_VER! encontrado.

:: ── 2. PostgreSQL ─────────────────────────────────────────────
echo.
echo [2/6] Verificando PostgreSQL...
set "PSQL_PATH="

where psql >nul 2>&1
if not errorlevel 1 (
    set "PSQL_PATH=psql"
    goto :psql_ok
)

for %%v in (17 16 15 14) do (
    if exist "C:\Program Files\PostgreSQL\%%v\bin\psql.exe" (
        set "PSQL_PATH=C:\Program Files\PostgreSQL\%%v\bin\psql.exe"
        goto :psql_ok
    )
)

:: Nao encontrado
echo [AVISO] PostgreSQL nao encontrado automaticamente.
echo.
echo   Opcoes:
echo   A^) Instale PostgreSQL 16: https://www.postgresql.org/download/windows/
echo   B^) Informe o caminho manualmente abaixo
echo.
set /p PSQL_PATH=  Caminho do psql.exe ^(ENTER para pular banco^):
if "!PSQL_PATH!"=="" goto :skip_db

:psql_ok
echo [OK] PostgreSQL: !PSQL_PATH!

:: ── 3. Criar banco ────────────────────────────────────────────
echo.
echo [3/6] Configurando banco de dados...
echo.
set /p PG_USER=  Usuario PostgreSQL ^[postgres^]:
if "!PG_USER!"=="" set "PG_USER=postgres"

set /p PG_PASS=  Senha do usuario !PG_USER!:

set /p PG_HOST=  Host ^[localhost^]:
if "!PG_HOST!"=="" set "PG_HOST=localhost"

set /p PG_PORT=  Porta ^[5432^]:
if "!PG_PORT!"=="" set "PG_PORT=5432"

set "DB_NAME=gabster_atlas"
set "DATABASE_URL=postgresql://!PG_USER!:!PG_PASS!@!PG_HOST!:!PG_PORT!/!DB_NAME!"
set "PGPASSWORD=!PG_PASS!"

echo.
echo  Criando banco '!DB_NAME!'...
"!PSQL_PATH!" -h !PG_HOST! -p !PG_PORT! -U !PG_USER! -c "CREATE DATABASE !DB_NAME!;" >nul 2>&1

echo  Aplicando schema...
"!PSQL_PATH!" -h !PG_HOST! -p !PG_PORT! -U !PG_USER! -d !DB_NAME! -f schema.sql
if errorlevel 1 (
    echo [ERRO] Falha ao aplicar schema. Verifique usuario e senha do PostgreSQL.
    pause
    exit /b 1
)
echo [OK] Schema aplicado com sucesso.
goto :create_env

:skip_db
set "DATABASE_URL=postgresql://postgres:TROQUE_AQUI@localhost:5432/gabster_atlas"
echo [AVISO] Banco pulado. Configure DATABASE_URL no .env depois.

:: ── 4. Criar .env ─────────────────────────────────────────────
:create_env
echo.
echo [4/6] Criando arquivo .env...

if exist .env (
    echo [OK] .env ja existe - mantendo o atual.
    goto :npm_install
)

for /f "tokens=*" %%i in ('powershell -NoProfile -Command "[Convert]::ToBase64String((1..32|%%{[byte](Get-Random -Max 256)})).Replace('+','A').Replace('/','B')"') do set "JWT_SECRET=%%i"
for /f "tokens=*" %%i in ('powershell -NoProfile -Command "[Convert]::ToBase64String((1..32|%%{[byte](Get-Random -Max 256)})).Replace('+','A').Replace('/','B')"') do set "COOKIE_SECRET=%%i"

(
echo PORT=4000
echo LOG_LEVEL=info
echo.
echo DATABASE_URL=!DATABASE_URL!
echo.
echo REDIS_URL=redis://localhost:6379
echo.
echo JWT_SECRET=!JWT_SECRET!
echo COOKIE_SECRET=!COOKIE_SECRET!
echo.
echo CORS_ORIGIN=http://localhost:5173
echo.
echo PYTHON_PORT=3098
echo.
echo ANTHROPIC_API_KEY=sk-ant-...
echo HUBSPOT_API_KEY=
) > .env

echo [OK] Arquivo .env criado.

:: ── 5. npm install ────────────────────────────────────────────
:npm_install
echo.
echo [5/6] Instalando dependencias npm...
call npm install
if errorlevel 1 (
    echo [ERRO] Falha no npm install.
    pause
    exit /b 1
)
echo [OK] Dependencias instaladas.

:: ── 6. Criar admin ────────────────────────────────────────────
echo.
echo [6/6] Criando usuario administrador...
echo.
set /p ADMIN_EMAIL=  Email do admin ^[mateus@gabster.com.br^]:
if "!ADMIN_EMAIL!"=="" set "ADMIN_EMAIL=mateus@gabster.com.br"

set /p ADMIN_NOME=  Nome ^[Mateus Fernandes^]:
if "!ADMIN_NOME!"=="" set "ADMIN_NOME=Mateus Fernandes"

set /p ADMIN_SENHA=  Senha ^(minimo 8 caracteres^):

node scripts\create-admin.js "!ADMIN_EMAIL!" "!ADMIN_NOME!" "!ADMIN_SENHA!"

:: ── Concluido ─────────────────────────────────────────────────
echo.
echo  ================================================
echo   Setup concluido!
echo  ================================================
echo.
echo  Proximos passos:
echo    1. Edite o .env e coloque sua ANTHROPIC_API_KEY
echo    2. Execute start.bat para iniciar o backend
echo.
echo  API:    http://localhost:4000
echo  Health: http://localhost:4000/health
echo.

set /p INICIAR=  Iniciar o backend agora? [S/n]:
if /i "!INICIAR!"=="n" goto :end
call start.bat

:end
endlocal
pause
