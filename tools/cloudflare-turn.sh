#!/bin/sh
# Makes fresh Cloudflare TURN credentials (valid 48 h) and copies them to the clipboard.
# Then: Watch Together -> Settings -> paste into "Quick fill" -> Save & reload.
# Run:  sh cloudflare-turn.sh
cfg="$(dirname "$0")/cloudflare-turn.env"
if [ -f "$cfg" ]; then
  KEY_ID=$(sed -n 1p "$cfg"); TOKEN=$(sed -n 2p "$cfg")
else
  printf 'Cloudflare TURN Key ID: '; read -r KEY_ID
  printf 'Cloudflare TURN API token: '; read -r TOKEN
  printf 'Save these on this computer for next time? (y/n) '; read -r save
  [ "$save" = y ] && printf '%s\n%s\n' "$KEY_ID" "$TOKEN" > "$cfg" && chmod 600 "$cfg" && echo "Saved to $cfg"
fi
json=$(curl -sf -X POST "https://rtc.live.cloudflare.com/v1/turn/keys/$KEY_ID/credentials/generate-ice-servers" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"ttl": 172800}') \
  || { echo 'Request failed: check the Key ID and token.'; exit 1; }
command -v pbcopy >/dev/null && printf '%s' "$json" | pbcopy && echo 'Copied to clipboard (valid 48 hours):'
echo "$json"
