Dim fso, sh, dir, nodeExe, fallbackNode, script, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
nodeExe = "C:\Program Files\nodejs\node.exe"
If Not fso.FileExists(nodeExe) Then
  nodeExe = "node.exe"
End If
script = fso.BuildPath(dir, "scripts\keepalive-watchdog.mjs")
cmd = Chr(34) & nodeExe & Chr(34) & " " & Chr(34) & script & Chr(34)
sh.CurrentDirectory = dir
sh.Run cmd, 0, False
