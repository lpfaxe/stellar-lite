' Stellar Lite local backup hidden launcher (ASCII only).
' Runs: node <repo>\scripts\local-backup.mjs <arguments...> with window style 0 (hidden).
' Does not start, stop, or restart any Stellar Lite service.
Option Explicit
Dim sh, fso, root, nodeExe, cmd, i, a
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
Function Q(s)
  Q = Chr(34) & s & Chr(34)
End Function
root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
nodeExe = sh.ExpandEnvironmentStrings("%ProgramFiles%") & "\nodejs\node.exe"
If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"
cmd = Q(nodeExe) & " " & Q(root & "\scripts\local-backup.mjs")
For i = 0 To WScript.Arguments.Count - 1
  a = WScript.Arguments(i)
  cmd = cmd & " " & Q(a)
Next
WScript.Quit sh.Run(cmd, 0, True)
