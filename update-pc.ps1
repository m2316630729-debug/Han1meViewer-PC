# 覆盖式更新：只换程序文件（app.py / start.vbs / static / tools / README / 使用说明），
# data\ 一个字节都不动 —— 下载、收藏、历史、清单、cookie、设置全留着。
#
# 用法：
#   1. 把更新包放到本目录，认这几种：
#      Han1meViewer-PC-v354-update.zip（GitHub Release 下下来的就是这个名）
#      更新包.zip / Han1meViewer-PC-更新包.zip / 任何名字里带 update 的 zip
#      或者解压出来的「更新包」文件夹
#   2. 双击「更新PC版.cmd」
#   也可以指定路径：powershell -ExecutionPolicy Bypass -File update-pc.ps1 -Pack D:\x\更新包.zip
param(
  [string]$Pack = '',
  [switch]$NoStart,
  [switch]$Quiet
)

$ErrorActionPreference = 'Stop'
$scriptDir = $PSScriptRoot
if (-not $scriptDir) { $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path }
$root = $scriptDir
$payloadDir = ''

# 是不是真正的程序安装目录：有内置 Python 或者有 data 目录
function Test-InstallRoot([string]$dir) {
  if (-not $dir) { return $false }
  if (Test-Path -LiteralPath (Join-Path $dir 'runtime\python\pythonw.exe')) { return $true }
  if (Test-Path -LiteralPath (Join-Path $dir 'data')) { return $true }
  return $false
}

# v497：从解压出来的更新包文件夹里双击（例如 安装目录\更新包\更新PC版.cmd）时，
# 父目录才是程序目录，把当前文件夹当成更新包来源，避免「更新到自己」。
$parentDir = Split-Path -Parent $scriptDir
if (-not (Test-InstallRoot $scriptDir) -and $parentDir -and (Test-InstallRoot $parentDir)) {
  $root = $parentDir
  $payloadDir = $scriptDir
}
$appPy = Join-Path $root 'app.py'

# 只在程序目录里动：认 app.py，认不出就退出
if (-not (Test-Path -LiteralPath $appPy)) {
  Write-Host '这个目录里没有 app.py，不像是 Han1meViewer 的安装目录。'
  exit 1
}
if (-not (Test-InstallRoot $root)) {
  Write-Host '这个文件夹看起来是解压出来的更新包，不是程序的安装目录。'
  Write-Host '请把更新包里的文件解压后复制覆盖到程序安装目录（data 文件夹不要动），'
  Write-Host '或者把 update.zip 放到程序目录里，双击程序目录里的「更新PC版.cmd」。'
  exit 1
}

function Say($m) {
  if (-not $Quiet) { Write-Host $m }
}

function Get-Ver($file) {
  if (-not (Test-Path -LiteralPath $file)) { return '' }
  foreach ($line in (Get-Content -LiteralPath $file -Encoding UTF8 -TotalCount 200)) {
    if ($line -match '^APP_VER\s*=\s*"([^"]+)"') { return $Matches[1] }
  }
  return ''
}

# 1) 找更新包
#    浏览器从 GitHub Release 另存下来会变成 Han1meViewer-PC-update (1).zip 这种名字，
#    所以固定名之后还要按关键字兜一层，别让人手动改名。
if (-not $Pack -and $payloadDir) { $Pack = $payloadDir }
if (-not $Pack) {
  $tries = @(
    '更新包.zip',
    'Han1meViewer-PC-v354-update.zip',
    'Han1meViewer-PC-更新包.zip',
    '更新包'
  )
  foreach ($n in $tries) {
    $p = Join-Path $root $n
    if (Test-Path -LiteralPath $p) { $Pack = $p; break }
  }
  # 包名带版本号（Han1meViewer-PC-v354-update.zip），所以先按通配找最新那个，
  # 换版本也不用再改这个脚本。
  if (-not $Pack) {
    $hit = Get-ChildItem -LiteralPath $root -Filter 'Han1meViewer-PC-*-update.zip' -File -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending |
      Select-Object -First 1
    if ($hit) { $Pack = $hit.FullName }
  }
  if (-not $Pack) {
    $hit = Get-ChildItem -LiteralPath $root -Filter '*.zip' -File -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match 'update' } |
      Sort-Object LastWriteTime -Descending |
      Select-Object -First 1
    if ($hit) { $Pack = $hit.FullName }
  }
}
if (-not $Pack -or -not (Test-Path -LiteralPath $Pack)) {
  Say '没找到更新包：把 Han1meViewer-PC-v354-update.zip 放到这个目录里，再双击一次。'
  Say '（也认 更新包.zip 和 解压出来的「更新包」文件夹）'
  exit 1
}
Say ('用这个更新包：' + (Split-Path -Leaf $Pack))

# 2) 先停程序：窗口走正常关窗流程，残留进程按命令行兜底
Say '先把这个程序关掉…'
$stop = Join-Path $root 'stop-pc.ps1'
if (Test-Path -LiteralPath $stop) {
  & powershell -NoProfile -ExecutionPolicy Bypass -File $stop | Out-Null
} else {
  $filter = "Name='pythonw.exe' OR Name='python.exe'"
  Get-CimInstance Win32_Process -Filter $filter -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine.Contains($root) -and $_.CommandLine.Contains('app.py') } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}
Start-Sleep -Milliseconds 800

# 3) 把更新包摊到一个临时目录
$tmp = Join-Path $root '.update-tmp'
if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force }
New-Item -ItemType Directory -Path $tmp | Out-Null
$src = $Pack
$isDir = (Get-Item -LiteralPath $Pack).PSIsContainer
if (-not $isDir) {
  Say '解压更新包…'
  Expand-Archive -LiteralPath $Pack -DestinationPath $tmp -Force
  $src = $tmp
}
if (-not (Test-Path -LiteralPath (Join-Path $src 'app.py'))) {
  # 压的时候多套了一层同名目录也无所谓
  $hit = Get-ChildItem -LiteralPath $src -Filter 'app.py' -Recurse -File -ErrorAction SilentlyContinue |
    Select-Object -First 1
  if ($hit) { $src = $hit.Directory.FullName }
}
if (-not (Test-Path -LiteralPath (Join-Path $src 'app.py'))) {
  Say '更新包里没有 app.py，看着不像这个程序的更新包。'
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  exit 1
}

# 4) 只认这些：程序本体 + 静态资源 + 工具 + 这个更新脚本自己。data\ / runtime\ / 任何 json 都不碰
$allowFiles = @('app.py', 'start.vbs', '诊断启动.cmd', 'README-PC.md', '使用说明.txt', 'update-pc.ps1', '更新PC版.cmd')
$allowDirs = @('static', 'tools')

$ignored = @(Get-ChildItem -LiteralPath $src -Force |
  Where-Object { ($allowFiles -notcontains $_.Name) -and ($allowDirs -notcontains $_.Name) } |
  ForEach-Object { $_.Name })
if ($ignored.Count -gt 0) {
  Say ('更新包里这些不拷：' + ($ignored -join ', ') + '  （data\ 和 runtime\ 永远不动）')
}

# 5) 备份现在这版
$oldVer = Get-Ver $appPy
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$tag = if ($oldVer) { $oldVer + '-' } else { '' }
$bak = Join-Path (Join-Path $root '备份') ($tag + $stamp)
New-Item -ItemType Directory -Path $bak -Force | Out-Null
foreach ($f in $allowFiles) {
  $p = Join-Path $root $f
  if (Test-Path -LiteralPath $p) { Copy-Item -LiteralPath $p -Destination $bak -Force }
}
foreach ($d in $allowDirs) {
  $p = Join-Path $root $d
  if (Test-Path -LiteralPath $p) { Copy-Item -LiteralPath $p -Destination $bak -Recurse -Force }
}
Say ('旧版备份在 备份\' + $tag + $stamp)

# 6) 覆盖
Say '覆盖程序文件…'
foreach ($f in $allowFiles) {
  $s = Join-Path $src $f
  if (Test-Path -LiteralPath $s) { Copy-Item -LiteralPath $s -Destination (Join-Path $root $f) -Force }
}
foreach ($d in $allowDirs) {
  $s = Join-Path $src $d
  if (-not (Test-Path -LiteralPath $s)) { continue }
  $t = Join-Path $root $d
  if (Test-Path -LiteralPath $t) { Remove-Item -LiteralPath $t -Recurse -Force }
  Copy-Item -LiteralPath $s -Destination $t -Recurse -Force
}

# 7) 语法自检：新 app.py 过不了编译就退回旧版，别让人开出个白屏
function Restore-Backup {
  foreach ($f in $allowFiles) {
    $b = Join-Path $bak $f
    if (Test-Path -LiteralPath $b) { Copy-Item -LiteralPath $b -Destination $root -Force }
  }
  foreach ($d in $allowDirs) {
    $b = Join-Path $bak $d
    if (-not (Test-Path -LiteralPath $b)) { continue }
    $t = Join-Path $root $d
    if (Test-Path -LiteralPath $t) { Remove-Item -LiteralPath $t -Recurse -Force }
    Copy-Item -LiteralPath $b -Destination $t -Recurse -Force
  }
}

# v524：static 关键文件缺失时绝不能继续启动（更新包漏带图标会把旧图标也删掉）。
# 这里放在语法自检之前，并沿用同一份备份做整目录回滚。
$requiredStatic = @('index.html', 'app.js', 'style.css', 'hls.min.js', '_lk_sites.js', 'icon-h.ico', 'favicon.ico', 'icon-h-256.png', 'icon-256.png', 'avatar.png', 'bg-default.jpg')
$missingStatic = @($requiredStatic | Where-Object { -not (Test-Path -LiteralPath (Join-Path (Join-Path $root 'static') $_) -PathType Leaf) })
if ($missingStatic.Count -gt 0) {
  Say ('更新包缺少静态文件：' + ($missingStatic -join ', ') + '，已退回备份，程序还是旧版。')
  Restore-Backup
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  exit 1
}
Say '静态资源自检通过'

$py = Join-Path $root 'runtime\python\python.exe'
if (Test-Path -LiteralPath $py) {
  $probe = Join-Path $tmp '_syntax_probe.py'
  $probeBody = 'import ast, sys' + [Environment]::NewLine +
               'ast.parse(open(sys.argv[1], encoding="utf-8").read())'
  [IO.File]::WriteAllText($probe, $probeBody, (New-Object Text.UTF8Encoding $false))
  & $py $probe $appPy
  $bad = $LASTEXITCODE
  if ($bad -ne 0) {
    Say '新的 app.py 语法过不去，已经退回备份，程序还是旧版。'
    Restore-Backup
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    exit 1
  }
  Say '语法自检通过'
} else {
  Say '（没有自带 Python，跳过语法自检）'
}

# 8) 收拾并重启
Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
$newVer = Get-Ver $appPy
$from = if ($oldVer) { $oldVer } else { '旧版' }
$to = if ($newVer) { $newVer } else { '未知' }
Say ('更新完成：' + $from + ' -> ' + $to)
Say 'data\ 没动过：下载、收藏、历史、清单、cookie、设置全都还在。'
if (-not $NoStart) {
  $vbs = Join-Path $root 'start.vbs'
  if (Test-Path -LiteralPath $vbs) {
    Say '重新启动…'
    Start-Process 'wscript.exe' -ArgumentList '//nologo', $vbs
  }
}
exit 0
