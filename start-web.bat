@echo off
chcp 65001 >nul
setlocal
title Personal Agent Web
cd /d "%~dp0"
if errorlevel 1 goto failed

where node.exe >nul 2>nul
if errorlevel 1 (
    echo Node.js was not found. Install Node.js 24 and reopen this launcher.
    goto failed
)
if not exist "packages\personal-web\dist\server.js" (
    echo Missing Web build. Run: npm run build --workspace personal-web
    goto failed
)
if not defined PERSONAL_AGENT_KEY_FILE set "PERSONAL_AGENT_KEY_FILE=C:\Users\14290\Desktop\各种密钥\deepseek_api.txt"
if not exist "%PERSONAL_AGENT_KEY_FILE%" (
    echo API key file not found. Set PERSONAL_AGENT_KEY_FILE to its new path.
    goto failed
)

echo Personal Agent Web: http://127.0.0.1:4317
echo Keep this window open. Press Ctrl+C to stop the server.
node.exe "packages\personal-web\dist\server.js" --cwd "%CD%" --api-key-file "%PERSONAL_AGENT_KEY_FILE%" %*
if errorlevel 1 goto failed
exit /b 0

:failed
echo.
echo Startup failed. See the message above.
pause
exit /b 1
