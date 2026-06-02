@echo off
cd /d "%~dp0"
echo Recalculando scores... saida em recalcular-scores.log
npx tsx scripts/recalcular-scores.ts > recalcular-scores.log 2>&1
echo Codigo de saida: %errorlevel% >> recalcular-scores.log
echo Pronto! Verifique o arquivo recalcular-scores.log na pasta backend.
pause
