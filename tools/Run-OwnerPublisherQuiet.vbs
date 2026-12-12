' Quiet console launcher for the interactive owner publisher task.
' Preserve the child exit code and keep the task running until the child exits.
Option Explicit
Dim shell, command, arg, i, tail, code
If WScript.Arguments.Count < 2 Then WScript.Quit 2
command = ""
For i = 0 To WScript.Arguments.Count - 1
    arg = WScript.Arguments(i)
    ' Run expands environment variables; never permit ambiguous input.
    If InStr(arg, Chr(34)) Or InStr(arg, "%") Or InStr(arg, vbCr) Or InStr(arg, vbLf) Then WScript.Quit 2
    tail = ""
    Do While Right(arg, Len(tail) + 1) = String(Len(tail) + 1, "\") And Len(tail) < Len(arg)
        tail = tail & "\"
    Loop
    If i > 0 Then command = command & " "
    command = command & Chr(34) & arg & tail & Chr(34)
Next
On Error Resume Next
Set shell = CreateObject("WScript.Shell")
If Err.Number <> 0 Then WScript.Quit 1
code = shell.Run(command, 0, True)
If Err.Number <> 0 Then WScript.Quit 1
WScript.Quit code
