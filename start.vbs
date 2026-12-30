' Han1meViewer PC launcher - no console window, no duplicate instance.
' When the server is already running, app.py just brings the existing window to the front.
' SW_SHOWNORMAL(1) on purpose: launching with SW_HIDE(0) can make the child inherit a
' hidden state, so the native window sometimes pops up minimized. pythonw.exe has no
' console anyway, so passing 1 never flashes a black box.
Option Explicit
Dim fso, sh, here, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
here = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = here
Dim bundledPy
bundledPy = here & "\runtime\python\pythonw.exe"
If fso.FileExists(bundledPy) Then
    cmd = """" & bundledPy & """ """ & here & "\app.py"" --window --quiet"
Else
    cmd = """pyw.exe"" -3 """ & here & "\app.py"" --window --quiet"
End If
Dim rc
rc = sh.Run(cmd, 1, True)
If rc <> 0 Then
    MsgBox "Han1meViewer PC failed to start (exit code " & CStr(rc) & ")." & vbCrLf & _
           "Check data\app.log for details.", 48, "Han1meViewer PC"
End If
