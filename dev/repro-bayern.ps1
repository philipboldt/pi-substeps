# FC Bayern demo: plan + one substep researching top-10 FC Bayern news.
# The manager pi runs in RPC mode; this script renders the live stream inline.
Set-Location C:\Users\phili\pi_agent
Remove-Item C:\Users\phili\pi_agent\bayern_news_top10.md -ErrorAction SilentlyContinue
node test/demo-fc-bayern.mjs
Write-Host ""
Write-Host "=== demo exited with code $LASTEXITCODE ==="
Read-Host "press enter to close"