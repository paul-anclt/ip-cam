@echo off
chcp 65001 >nul
REM Ouvre les ports du serveur dans le pare-feu Windows (à lancer une seule fois, en administrateur).
net session >nul 2>&1
if errorlevel 1 (
  echo Relance en administrateur...
  powershell -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
netsh advfirewall firewall delete rule name="Webcam OBS" >nul 2>&1
netsh advfirewall firewall add rule name="Webcam OBS" dir=in action=allow protocol=TCP localport=8080,8443 profile=private,public
echo.
echo Ports 8080 et 8443 autorisés pour "Webcam OBS".
pause
