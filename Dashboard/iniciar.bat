@echo off
chcp 65001 >nul
title Dashboard de Cotacoes - Kaiani
cd /d "%~dp0"
echo Iniciando o Dashboard de Cotacoes - Kaiani...
echo.
python servidor.py
echo.
echo O servidor foi encerrado. Pressione qualquer tecla para fechar.
pause >nul
