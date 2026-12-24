' Stellar Lite: hidden per-instance scheduled-task launcher. ASCII only for WSH.
Option Explicit
On Error Resume Next
Dim fso, sh, root, nodeExe, cmd, i, role, rc
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
If Err.Number <> 0 Then WScript.Quit 1
If WScript.Arguments.Count < 1 Then WScript.Quit 2
root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
nodeExe = sh.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe")
If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"
Function Q(s)
  Q = Chr(34) & Replace(CStr(s), Chr(34), Chr(34) & Chr(34)) & Chr(34)
End Function
role = Trim(CStr(WScript.Arguments(0)))
If role = "" Or InStr(role, " ") > 0 Or InStr(role, "..") > 0 Then WScript.Quit 3
cmd = Q(nodeExe) & " " & Q(root & "\scripts\service-ctl.mjs") & " guard --instance " & Q(role)
For i = 1 To WScript.Arguments.Count - 1
  cmd = cmd & " " & Q(WScript.Arguments(i))
Next
If Err.Number <> 0 Then WScript.Quit 1
rc = sh.Run(cmd, 0, True)
If Err.Number <> 0 Then WScript.Quit 1
WScript.Quit rc
