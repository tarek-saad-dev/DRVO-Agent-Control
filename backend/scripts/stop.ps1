# Stops the DRVO backend (only node processes running backend\dist\server.js).
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -match 'dist\\server\.js' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force; "stopped pid " + $_.ProcessId }
