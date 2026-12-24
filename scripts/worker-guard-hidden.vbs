' Stellar Lite: hidden logon/timer launcher for local voice/audio workers only.
Option Explicit
On Error Resume Next
Dim fso, sh, root, scriptPath, psExe, cmd, rc
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
If Err.Number <> 0 Then WScript.Quit 1
root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
scriptPath = fso.BuildPath(root, "scripts\worker-guard.ps1")
psExe = sh.ExpandEnvironmentStrings("%SystemRoot%") & "\System32\WindowsPowerShell\v1.0\powershell.exe"
cmd = Chr(34) & psExe & Chr(34) & " -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File " & Chr(34) & scriptPath & Chr(34)
If Err.Number <> 0 Then WScript.Quit 1
rc = sh.Run(cmd, 0, True)
If Err.Number <> 0 Then WScript.Quit 1
WScript.Quit rc
