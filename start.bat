@echo off
chcp 65001 >nul
title Webcam OBS - serveur
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  Node.js n'est pas installé sur ce PC.
  echo  Installez la version LTS depuis https://nodejs.org puis relancez start.bat.
  echo.
  start "" "https://nodejs.org/fr/download"
  pause
  exit /b 1
)

if not exist "node_modules\ws" (
  echo Installation des dépendances, une seule fois...
  call npm install --omit=dev
  if errorlevel 1 ( pause & exit /b 1 )
)

set OPEN=--open
:loop
node server.js %OPEN%
set OPEN=
echo.
echo Le serveur s'est arrêté. Redémarrage dans 2 secondes (fermez la fenêtre pour quitter)...
timeout /t 2 /nobreak >nul
goto loop
