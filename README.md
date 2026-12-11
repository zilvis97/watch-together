# Watch Together

Static page: host streams a local movie peer-to-peer (WebRTC via PeerJS) to up to 3 viewers. No backend.

## Run locally
```bash
npx serve .
```
Open `http://localhost:3000`, click **Create room**, copy link, open it in a second tab.

## Deploy (GitHub Pages)
1. Push to a public repo.
2. Settings → Pages → deploy from `main` branch root.

## Notes
- Host: Chrome / Edge / Firefox (Safari can't `captureStream()`). Viewer: any modern browser.
- Best files: MP4 (H.264 + AAC). Fix others: `ffmpeg -i in.mkv -c:v copy -c:a aac out.mp4`.
- Direct connection fails? Add TURN credentials in ⚙︎ Settings on both sides.
- Self-hosted signaling: edit `PEER_SERVER` in `app.js`.
- Files: `index.html`, `style.css`, `app.js`.
- Viewers can **download the original file** peer-to-peer (Chrome/Edge stream it to disk; resumes after drops) and **watch their own copy** at original quality, kept in sync with the host (drift corrected by small speed nudges).
- **Cloudflare TURN** (large free tier): create a TURN key in the Cloudflare dashboard (Realtime → TURN Server), then before each movie night run `tools/cloudflare-turn.ps1` (Windows) or `tools/cloudflare-turn.sh` (Mac/Linux). Paste the output into ⚙︎ Settings → Quick fill → Save & reload. The credentials are valid for 48 h.
- **Share a link** instead of a file (Dropbox, Google Drive, any direct .mp4/.webm URL): every viewer plays it straight from that server, synced. No host upload and no TURN traffic.
- Stream prefers the **VP9** codec (sharper at the same bitrate) when both browsers support it.
- **Host reload recovery**: the room code is kept, viewers reconnect, a link resumes automatically, and a local file resumes once the host picks it again.
- **YouTube links**: paste a YouTube URL and everyone watches it in an embedded YouTube player, synced by the host (videos whose owners block embedding won't play).
