Dim fso, sh, dir, nodeExe, script, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
nodeExe = "C:\Program Files\nodejs\node.exe"
script = fso.BuildPath(dir, "open-console.mjs")
cmd = Chr(34) & nodeExe & Chr(34) & " " & Chr(34) & script & Chr(34)
sh.CurrentDirectory = dir
sh.Run cmd, 0, False
