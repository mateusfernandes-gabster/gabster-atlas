@echo off
cd /d "%~dp0"
echo Limpando arq_evidencia sem relacionamentos mapeados...
echo.
npx tsx scripts/limpar-arq-sem-evidencia.ts > limpar-arq.log 2>&1
echo.
echo --- CONCLUIDO ---
type limpar-arq.log
pause
