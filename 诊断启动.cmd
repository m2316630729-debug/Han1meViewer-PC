@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo === Han1meViewer PC 启动诊断 ===
echo.
echo [1/4] 版本
findstr /C:"APP_VER" app.py
echo.
echo [2/4] 内置 Python
"runtime\python\python.exe" -c "import sys; print(sys.version); print(sys.executable)"
echo.
echo [3/4] 关键依赖
"runtime\python\python.exe" -c "import webview, uvicorn, fastapi, curl_cffi, PIL, lxml; print('deps OK')"
echo.
echo [4/4] 前台启动（把这里的报错截图发来，按 Ctrl+C 退出）
"runtime\python\python.exe" "app.py" --window
echo.
echo 程序已退出，退出码：%ERRORLEVEL%
echo 日志尾部：
if exist "data\app.log" powershell -NoProfile -Command "Get-Content -LiteralPath 'data\app.log' -Tail 20 -Encoding UTF8"
pause
