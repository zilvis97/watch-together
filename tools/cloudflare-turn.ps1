# Makes fresh Cloudflare TURN credentials (valid 48 h) and copies them to the clipboard.
# Then: Watch Together -> Settings -> paste into "Quick fill" -> Save & reload.
# Run:  powershell -ExecutionPolicy Bypass -File cloudflare-turn.ps1
$cfg = Join-Path $PSScriptRoot 'cloudflare-turn.env'
if (Test-Path $cfg) {
  $lines = Get-Content $cfg
  $keyId = $lines[0].Trim(); $token = $lines[1].Trim()
} else {
  $keyId = Read-Host 'Cloudflare TURN Key ID'
  $token = Read-Host 'Cloudflare TURN API token'
  if ((Read-Host 'Save these on this computer for next time? (y/n)') -eq 'y') {
    Set-Content -Path $cfg -Value @($keyId, $token)
    Write-Host "Saved to $cfg"
  }
}
$res = Invoke-RestMethod -Method Post `
  -Uri "https://rtc.live.cloudflare.com/v1/turn/keys/$keyId/credentials/generate-ice-servers" `
  -Headers @{ Authorization = "Bearer $token" } -ContentType 'application/json' -Body '{"ttl": 172800}'
$json = $res | ConvertTo-Json -Depth 5 -Compress
Set-Clipboard -Value $json
Write-Host "`nCopied to clipboard (valid 48 hours):`n$json"
