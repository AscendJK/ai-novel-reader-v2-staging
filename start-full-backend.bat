@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

echo ===== AI Novel Reader (Full Bundle) =====
echo.

where node >nul 2>&1
if %errorlevel% neq 0 (
    echo [ERROR] Node.js is not installed.
    pause
    exit /b 1
)

REM Extract major version number (e.g., v18.20.4 -> 18)
for /f "tokens=1 delims=." %%a in ('node -v') do set "NODE_VER_FULL=%%a"
set "NODE_VER=%NODE_VER_FULL:v=%"

if !NODE_VER! lss 18 (
    echo [ERROR] Node.js !NODE_VER! is too old. Please use 18-22 LTS.
    pause
    exit /b 1
)
if !NODE_VER! gtr 22 (
    echo [ERROR] Node.js !NODE_VER! is not supported. Please use 18-22 LTS.
    pause
    exit /b 1
)

echo Node.js version: !NODE_VER! [OK]

echo.
echo Cleaning up leftover processes from previous runs...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\cleanup-processes.ps1"
echo.

if not exist "node_modules\" (
    echo Installing dependencies...
    REM The package ships package-lock.json so npm ci installs exactly the versions
    REM the real-backend bench verified; fall back to npm install when the lock is
    REM missing (old extracted dirs) or ci fails (hand-edited package.json).
    REM P2: errorlevel must be delay-expanded -- inside a parenthesized block
    REM %errorlevel% is expanded at parse time (before npm even runs).
    set "INSTALL_OK=1"
    if exist "package-lock.json" ( call npm ci || call npm install ) else ( call npm install )
    if !errorlevel! neq 0 set "INSTALL_OK=0"
    if "!INSTALL_OK!"=="0" (
        echo [ERROR] npm install failed.
        pause
        exit /b 1
    )
)

echo Starting server (full mode, frontend included)...
echo Open in browser: http://localhost:5173/ai-novel-reader-v2/
echo Press Ctrl+C to stop the server.
echo.
node "%~dp0server\index.js" --full
if !errorlevel! equ 0 if not defined ANR_NO_AUTO_RESTART (
    echo.
    echo [INFO] Server exited cleanly (likely after a backup restore). Restarting in 3 seconds...
    echo (set ANR_NO_AUTO_RESTART=1 to disable auto-restart)
    timeout /t 3 /nobreak >nul
    node "%~dp0server\index.js" --full
)
if %errorlevel% neq 0 (
    echo.
    echo [ERROR] Server failed to start. Check if ports 8443 or 5173 are already in use.
    echo.
    pause
)
