Dim fso, sh, scriptDir, rootDir, nodeExe, targetJs, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
rootDir = fso.GetParentFolderName(scriptDir)
nodeExe = "C:\Program Files\nodejs\node.exe"
targetJs = fso.BuildPath(scriptDir, "open-cloud-console.mjs")
cmd = Chr(34) & nodeExe & Chr(34) & " " & Chr(34) & targetJs & Chr(34)
sh.CurrentDirectory = rootDir
sh.Run cmd, 0, False
