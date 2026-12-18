Option Explicit

' Hidden launcher wrapper used by the Antigravity shortcuts.
' Runs the auto-adapt orchestrator hidden, waits for it while ignoring its exit code,
' then always launches Antigravity with the original forwarded arguments.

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

Dim fso, shell, repo, nodeExe, nodeToken, adaptCommand
Dim appExe, launchCommand, forwarded, index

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

adaptCommand = nodeToken & " " & QuoteArg(repo & "\scripts\auto-adapt.mjs") & " --apply --quiet --from-launcher"

On Error Resume Next
shell.Run adaptCommand, 0, True
On Error GoTo 0

' Always launch the app, even if auto-adapt failed or is unavailable.
appExe = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\Programs\antigravity\Antigravity.exe"
forwarded = ""
For index = 0 To WScript.Arguments.Count - 1
  forwarded = forwarded & " " & QuoteArg(WScript.Arguments(index))
Next
launchCommand = QuoteArg(appExe) & forwarded
shell.Run launchCommand, 1, False
