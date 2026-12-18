Option Explicit
On Error Resume Next

' Hidden scheduled-task runner for the Antigravity auto-adapt orchestrator.
' Computes the repository folder from this script's own path, then runs:
'   node "<repo>\scripts\auto-adapt.mjs" --apply --quiet --scheduled
Dim fso, shell, repo, nodeExe, nodeToken, command

Function QuoteArg(value)
  Dim text, index, ch, backslashes, output
  text = CStr(value)
  output = Chr(34)
  backslashes = 0
  For index = 1 To Len(text)
    ch = Mid(text, index, 1)
    If ch = "\" Then
      backslashes = backslashes + 1
    ElseIf ch = Chr(34) Then
      output = output & String(backslashes * 2 + 1, "\") & Chr(34)
      backslashes = 0
    Else
      If backslashes > 0 Then
        output = output & String(backslashes, "\")
        backslashes = 0
      End If
      output = output & ch
    End If
  Next
  If backslashes > 0 Then output = output & String(backslashes * 2, "\")
  QuoteArg = output & Chr(34)
End Function

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

repo = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
nodeExe = shell.ExpandEnvironmentStrings("%ProgramFiles%") & "\nodejs\node.exe"
If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"

If InStr(nodeExe, "\") > 0 Then
  nodeToken = QuoteArg(nodeExe)
Else
  nodeToken = nodeExe
End If

command = nodeToken & " " & QuoteArg(repo & "\scripts\auto-adapt.mjs") & " --apply --quiet --scheduled"
shell.Run command, 0, True
