@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo === Han1meViewer PC 启动诊断 ===
echo.
echo [1/6] 版本
findstr /C:"APP_VER" app.py
echo.
echo [2/6] 系统与内置 Python
"runtime\python\python.exe" -c "import sys, platform; print(sys.version); print(sys.executable); print(platform.platform(), platform.machine())"
echo.
echo [3/6] 内置关键依赖
"runtime\python\python.exe" -c "import webview, uvicorn, fastapi, curl_cffi, PIL, lxml; print('deps OK')"
echo.
echo [4/6] 系统外部依赖
where curl.exe >nul 2>nul
if errorlevel 1 (
  echo curl.exe: 未找到（程序会自动改用内置 httpx 联网）
) else (
  for /f "delims=" %%i in ('where curl.exe') do echo curl.exe: %%i
)
powershell -NoProfile -ExecutionPolicy Bypass -Command "$k=@('HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}','HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}','HKCU:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'); $pv=''; foreach($p in $k){ try{ $v=(Get-ItemProperty -Path $p -ErrorAction Stop).pv; if($v){ $pv=$v; break } }catch{} }; if($pv){ Write-Host ('WebView2 Runtime: ' + $pv) } else { Write-Host 'WebView2 Runtime: 未安装（程序会自动改用 Edge 窗口）' }; $edges=@('C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe','C:\Program Files\Microsoft\Edge\Application\msedge.exe',(Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\Application\msedge.exe')); $edge=$edges | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1; if($edge){ Write-Host ('Edge: ' + $edge) } else { Write-Host 'Edge: 未找到（会改用系统默认浏览器）' }; $rel=(Get-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full' -ErrorAction SilentlyContinue).Release; if($rel){ Write-Host ('.NET Framework 4.x Release: ' + $rel) } else { Write-Host '.NET Framework 4.x: 未检测到（原生窗口起不来时会自动回退 Edge 窗口）' }"
echo.
echo [5/6] 站点连通性（HTTP 200 表示通；403 被拦、000 连不上/超时。需要代理时请在程序左侧「站点」里设置）
where curl.exe >nul 2>nul
if not errorlevel 1 (
  curl.exe -sS -k -m 10 -o NUL -w "https://hanime1.me/ -> HTTP %%{http_code}\n" https://hanime1.me/
  curl.exe -sS -k -m 10 -o NUL -w "https://hanime1.com/ -> HTTP %%{http_code}\n" https://hanime1.com/
  curl.exe -sS -k -m 10 -o NUL -w "https://www.hanime19.net/enter -> HTTP %%{http_code}\n" https://www.hanime19.net/enter
)
echo.
echo [6/6] 前台启动（把这里的报错截图发来，按 Ctrl+C 退出）
"runtime\python\python.exe" "app.py" --window
echo.
echo 程序已退出，退出码：%ERRORLEVEL%
echo 日志尾部：
if exist "data\app.log" powershell -NoProfile -Command "Get-Content -LiteralPath 'data\app.log' -Tail 20 -Encoding UTF8"
pause
