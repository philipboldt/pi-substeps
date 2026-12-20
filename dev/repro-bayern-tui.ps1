$ErrorActionPreference = "Stop"
Start-Process wt.exe -ArgumentList @("-w","_new","--title","pi-bayern-tui","pwsh","-NoProfile","-File","C:\Users\phili\pi_agent\tmp\repro-bayern-tui\run.ps1")
