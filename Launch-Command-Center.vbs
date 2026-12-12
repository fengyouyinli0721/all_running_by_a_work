Option Explicit

Dim shell, files, root, launcher, command, index
Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
root = files.GetParentFolderName(WScript.ScriptFullName)
launcher = files.BuildPath(root, "Start-Command-Center.cmd")
shell.CurrentDirectory = root
command = Chr(34) & launcher & Chr(34)
For index = 0 To WScript.Arguments.Count - 1
  command = command & " " & Chr(34) & Replace(WScript.Arguments(index), Chr(34), Chr(34) & Chr(34)) & Chr(34)
Next
shell.Run command, 1, False
