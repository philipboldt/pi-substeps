# Repro launcher: pi + substeps extension, auto-runs one step so the
# watch overlay opens. Window stays open even if pi crashes.
$ErrorActionPreference = "Continue"
Set-Location C:\Users\phili\pi_agent\tmp\repro

$prompt = @'
Do this exactly: 1) Call substeps_plan with goal "smoke test" and one step: title "say pong", task "Use the write tool three times, once per file pong1.txt, pong2.txt, pong3.txt, each containing the word pong. Then report done." 2) Then call substeps_step for that step (watch: auto). 3) Then stop.
'@

pi -e C:/Users/phili/pi_agent -- $prompt
Write-Host ""
Write-Host "=== pi exited with code $LASTEXITCODE ==="
Read-Host "press enter to close"