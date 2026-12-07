# 结束 Han1meViewer PC（开发目录版）：先按窗口标题发 WM_CLOSE（走正常关窗流程，有下载会弹确认），
# 再按「命令行里同时出现本目录 + app.py」兜底杀残留进程，不动机器上别的 Python 程序。
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$ErrorActionPreference = 'SilentlyContinue'

Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class H1Win {
    public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder s, int nMax);
    [DllImport("user32.dll")] public static extern int GetWindowTextLengthW(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
}
"@

$global:h1closed = 0
$cb = [H1Win+EnumProc] {
    param($hWnd, $lParam)
    if ([H1Win]::IsWindowVisible($hWnd)) {
        $len = [H1Win]::GetWindowTextLengthW($hWnd)
        if ($len -gt 0) {
            $sb = New-Object System.Text.StringBuilder ($len + 2)
            [void][H1Win]::GetWindowTextW($hWnd, $sb, $sb.Capacity)
            $t = $sb.ToString().Trim()
            if ($t -eq 'Han1meViewer PC' -or $t.StartsWith('Han1meViewer PC - ')) {
                [void][H1Win]::PostMessageW($hWnd, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
                $global:h1closed++
            }
        }
    }
    return $true
}
[void][H1Win]::EnumWindows($cb, [IntPtr]::Zero)
if ($global:h1closed -gt 0) { Write-Host ("  关闭应用窗口 {0} 个" -f $global:h1closed) }

Start-Sleep -Milliseconds 900

$n = 0
Get-CimInstance Win32_Process -Filter "Name='python.exe' OR Name='py.exe' OR Name='pythonw.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine.Contains($root) -and $_.CommandLine.Contains('app.py') } |
    ForEach-Object {
        Write-Host ("  结束进程 PID {0}  {1}" -f $_.ProcessId, $_.Name)
        Stop-Process -Id $_.ProcessId -Force
        $n++
    }

Start-Sleep -Seconds 2
$listen = Get-NetTCPConnection -LocalPort 8788 -State Listen
if ($listen) {
    $owners = ($listen | Select-Object -ExpandProperty OwningProcess) -join ','
    Write-Host ("  端口 8788 仍被占用（PID {0}），那是别的程序，没有动它" -f $owners) -ForegroundColor Yellow
} else {
    Write-Host "  端口 8788 已释放" -ForegroundColor Green
}
if ($n -eq 0 -and $global:h1closed -eq 0) { Write-Host "  没找到正在运行的 Han1meViewer PC" -ForegroundColor Yellow }