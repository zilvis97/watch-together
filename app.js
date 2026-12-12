'use strict';

/* ================= Config ================= */
// PeerJS signaling. Empty = free PeerJS cloud. For a self-hosted server use e.g.
// { host: 'peer.example.com', port: 443, path: '/myapp', secure: true }
const PEER_SERVER = {};
const DEFAULT_ICE = [{ urls: 'stun:stun.l.google.com:19302' }];
const ID_PREFIX = 'wt-';
const MAX_VIEWERS = 3;
// Host sends one stream per viewer: each viewer gets min(perViewer, totalUpload / viewers).
// WebRTC still adapts downward on weak links; these are ceilings.
const QUALITY = {
  high: { label: 'High', per: 10_000_000, total: 16_000_000, maxHeight: 0 },
  medium: { label: 'Medium', per: 5_000_000, total: 10_000_000, maxHeight: 0 },
  saver: { label: 'Data saver', per: 1_500_000, total: 4_500_000, maxHeight: 720 },
};
let qualityKey = (() => { try { return QUALITY[localStorage.getItem('wt.quality')] ? localStorage.getItem('wt.quality') : 'high'; } catch { return 'high'; } })();
const capFor = (n) => Math.min(QUALITY[qualityKey].per, QUALITY[qualityKey].total / Math.max(1, n));
const TEST_SECONDS = 60;
const STATS_MS = 2000;
const PING_MS = 2000;
const PEER_TIMEOUT_MS = 12000;
const CONNECT_GRACE_MS = 10000; // don't cancel a connection attempt younger than this
const RETRY_MS = 3000;
const STUCK_MS = 20000; // viewer: explain what's wrong after this long without a connection
const REACTIONS = ['😂', '😮', '❤️', '👏', '😱', '🔥', '😭', '👀'];
const FFMPEG_HINT = 'ffmpeg -i in.mkv -c:v copy -c:a aac out.mp4';
// Stable per-tab id so the host can tell "same viewer reconnecting" from "a new viewer"
const CLIENT_ID = (() => {
  try {
    let id = sessionStorage.getItem('wt.client');
    if (!id) { id = Math.random().toString(36).slice(2, 10); sessionStorage.setItem('wt.client', id); }
    return id;
  } catch { return Math.random().toString(36).slice(2, 10); }
})();

/* ================= Helpers ================= */
const $ = (s) => document.querySelector(s);
const el = {
  landing: $('#landing'), app: $('#app'), createBtn: $('#createBtn'), joinForm: $('#joinForm'),
  joinCode: $('#joinCode'), landingNote: $('#landingNote'),
  roomCode: $('#roomCode'), copyBtn: $('#copyBtn'), connDot: $('#connDot'), connText: $('#connText'),
  badge: $('#badge'), settingsBtn: $('#settingsBtn'),
  stage: $('#stage'), player: $('#player'), pattern: $('#pattern'), drop: $('#drop'),
  status: $('#status'), msg: $('#msg'), start: $('#start'), startBtn: $('#startBtn'), reactLayer: $('#reactLayer'),
  playBtn: $('#playBtn'), backBtn: $('#backBtn'), fwdBtn: $('#fwdBtn'), time: $('#time'), seek: $('#seek'), muteBtn: $('#muteBtn'), vol: $('#vol'), fsBtn: $('#fsBtn'),
  nowPlaying: $('#nowPlaying'), fileInput: $('#fileInput'), fileInput2: $('#fileInput2'),
  testBtn: $('#testBtn'), testBtn2: $('#testBtn2'),
  micBtn: $('#micBtn'), micMuteBtn: $('#micMuteBtn'), peerMic: $('#peerMic'),
  statsPanel: $('#statsPanel'), sWho: $('#sWho'), sType: $('#sType'), sRtt: $('#sRtt'), sRate: $('#sRate'),
  sRes: $('#sRes'), sFps: $('#sFps'), sLoss: $('#sLoss'),
  chatLog: $('#chatLog'), chatForm: $('#chatForm'), chatInput: $('#chatInput'), reactBar: $('#reactBar'),
  settings: $('#settings'), settingsForm: $('#settingsForm'), turnUrls: $('#turnUrls'), turnUser: $('#turnUser'), turnCred: $('#turnCred'),
  turnSource: $('#turnSource'), turnPaste: $('#turnPaste'), turnPasteNote: $('#turnPasteNote'), toasts: $('#toasts'), sLimit: $('#sLimit'), resChip: $('#resChip'), sSrc: $('#sSrc'),
};

function toast(text, kind = '', ms = 5000) {
  const t = document.createElement('div');
  t.className = 'toast ' + kind;
  t.textContent = text;
  el.toasts.appendChild(t);
  setTimeout(() => t.remove(), ms);
}

function fmtTime(s) {
  if (!isFinite(s)) return '0:00';
  s = Math.floor(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

function newCode() {
  const letters = 'abcdefghjkmnpqrstuvwxyz', chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  const pick = (set, n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => set[b % set.length]).join('');
  return pick(letters, 3) + '-' + pick(chars, 4);
}
const normalizeCode = (c) => (c || '').trim().toLowerCase().replace(/^.*#room=/, '').replace(/[^a-z0-9-]/g, '');

/* ================= Settings (TURN) ================= */
function loadTurn() {
  try { return JSON.parse(localStorage.getItem('wt.turn') || 'null'); } catch { return null; }
}
// TURN settings travel in the share link's #fragment (never sent to any server),
// so the viewer doesn't have to type them.
function encodeTurn(t) {
  const json = JSON.stringify({ u: t.urls, n: t.username || '', c: t.credential || '' });
  return btoa(unescape(encodeURIComponent(json))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function decodeTurn(s) {
  try {
    const o = JSON.parse(decodeURIComponent(escape(atob(s.replace(/-/g, '+').replace(/_/g, '/')))));
    return o && o.u ? { urls: String(o.u), username: String(o.n || ''), credential: String(o.c || '') } : null;
  } catch { return null; }
}
let linkTurn = null; // set from #turn=... when a viewer opens a link that carries it
function activeTurn() {
  const t = linkTurn || loadTurn();
  return t && t.urls ? t : null;
}
function iceServers() {
  const list = [...DEFAULT_ICE];
  const t = activeTurn();
  if (t && t.urls) {
    const urls = t.urls.split(',').map((s) => s.trim()).filter(Boolean);
    if (urls.length) list.push({ urls, username: t.username || undefined, credential: t.credential || undefined });
  }
  return list;
}
function makePeer(id) {
  const opts = { ...PEER_SERVER, debug: 1, config: { iceServers: iceServers() } };
  return id ? new Peer(id, opts) : new Peer(opts);
}

el.settingsBtn.onclick = () => {
  const t = activeTurn() || {};
  el.turnSource.textContent = linkTurn ? 'These came with the room link. Saving keeps them in this browser too.' : '';
  el.turnUrls.value = t.urls || '';
  el.turnUser.value = t.username || '';
  el.turnCred.value = t.credential || '';
  el.turnPaste.value = ''; el.turnPasteNote.textContent = '';
  el.settings.showModal();
};
el.settings.addEventListener('close', () => {
  const v = el.settings.returnValue;
  if (v === 'save') {
    if (S.role === 'viewer') stripTurnFromHash();
    localStorage.setItem('wt.turn', JSON.stringify({
      urls: el.turnUrls.value.trim(), username: el.turnUser.value.trim(), credential: el.turnCred.value,
    }));
    location.reload();
  } else if (v === 'clear') {
    localStorage.removeItem('wt.turn');
    stripTurnFromHash();
    location.reload();
  }
});
// Accepts Cloudflare's credentials response (both /generate and /generate-ice-servers
// shapes) or any {urls, username, credential} object, and fills the fields.
function parseTurnJson(text) {
  let o; try { o = JSON.parse(text); } catch { return null; }
  let list = o && o.iceServers ? o.iceServers : o;
  if (!Array.isArray(list)) list = [list];
  const srv = list.find((x) => x && x.username && x.credential && x.urls);
  if (!srv) return null;
  const urls = (Array.isArray(srv.urls) ? srv.urls : [srv.urls])
    .filter((u) => /^turns?:/.test(u) && !/:53(\?|$)/.test(u)); // port 53 breaks some browsers
  return urls.length ? { urls: urls.join(', '), username: srv.username, credential: srv.credential } : null;
}
el.turnPaste.addEventListener('input', () => {
  const text = el.turnPaste.value.trim();
  if (!text) { el.turnPasteNote.textContent = ''; return; }
  const t = parseTurnJson(text);
  if (!t) { el.turnPasteNote.textContent = 'Couldn’t read that. Paste the whole JSON output.'; el.turnPasteNote.className = 'small bad-text'; return; }
  el.turnUrls.value = t.urls; el.turnUser.value = t.username; el.turnCred.value = t.credential;
  el.turnPasteNote.textContent = 'Filled in. Click Save & reload.'; el.turnPasteNote.className = 'small good-text';
});
function stripTurnFromHash() {
  const h = new URLSearchParams(location.hash.slice(1));
  if (!h.has('turn')) return;
  h.delete('turn');
  history.replaceState(null, '', '#' + h.toString());
}

/* ================= State ================= */
const S = {
  role: null, code: null, peer: null,
  // voice (both roles)
  micStream: null, voiceOut: new Map(), voiceIn: new Map(), mics: new Map(),
  // host
  viewers: new Map(), // clientId -> { id, num, name, conn, peerId, call, sender, seen, joinedAt, prev }
  ac: null, dest: null, localGain: null, capStream: null, videoTrack: null, canvasTrack: null,
  objectUrl: null, title: '', mode: 'idle', testEnd: 0, testTimer: null, osc: null, oscGain: null,
  wakeLock: null,
  // viewer
  conn: null, movieCall: null, hostPeer: null, myName: '', roster: [],
  unlocked: false, hostState: null, retryTimer: null, lastPong: 0, connStarted: 0, rejected: false, prev: null,
  statsTimer: null, pingTimer: null,
};

/* ================= Boot ================= */
function hostSupported() {
  const p = HTMLMediaElement.prototype;
  return !!(window.RTCPeerConnection && (p.captureStream || p.mozCaptureStream) && HTMLCanvasElement.prototype.captureStream);
}

function boot() {
  REACTIONS.forEach((e) => {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = e; b.title = 'React ' + e;
    b.onclick = () => { floatReaction(e); send({ t: 'react', e }); };
    el.reactBar.appendChild(b);
  });

  if (!window.isSecureContext) {
    el.landingNote.textContent = 'This page must be opened over HTTPS or on localhost (mic and streaming need a secure context).';
  }
  if (typeof Peer === 'undefined') {
    el.landingNote.textContent = 'Could not load PeerJS from the CDN. Check your connection or ad blocker and reload.';
    return;
  }

  const hash = new URLSearchParams(location.hash.slice(1));
  if (hash.get('turn')) linkTurn = decodeTurn(hash.get('turn'));
  if (hash.get('room')) return startViewer(normalizeCode(hash.get('room')));
  if (hash.get('host')) return startHost(normalizeCode(hash.get('host')));

  el.createBtn.onclick = () => {
    if (!hostSupported()) {
      el.landingNote.textContent = 'Hosting needs Chrome, Edge or Firefox on a laptop (Safari cannot capture video). You can still join as a viewer in any browser.';
      return;
    }
    initAudio();
    startHost(newCode());
  };
  el.joinForm.onsubmit = (e) => {
    e.preventDefault();
    const code = normalizeCode(el.joinCode.value);
    if (!/^[a-z0-9]{2,}-[a-z0-9]{2,}$/.test(code)) { el.landingNote.textContent = 'Enter a room code like abc-3f9k.'; return; }
    location.hash = 'room=' + code;
    startViewer(code);
  };
}

function showApp(role) {
  el.landing.classList.add('hidden');
  el.app.classList.remove('hidden');
  document.body.classList.add('role-' + role);
  el.roomCode.textContent = S.code;
}

function setConn(text, state = '') {
  el.connText.textContent = text;
  el.connDot.className = 'dot ' + state;
}

function shareLink() {
  const t = activeTurn();
  return location.origin + location.pathname + '#room=' + S.code + (t ? '&turn=' + encodeTurn(t) : '');
}

/* ================= Messaging ================= */
function connSend(conn, msg) {
  if (conn && conn.open) { try { conn.send(msg); } catch { /* ignore */ } }
}
// Viewer: to host. Host: to every viewer (optionally skipping one).
function send(msg, except) {
  if (S.role === 'host') {
    for (const v of S.viewers.values()) if (v !== except) connSend(v.conn, msg);
  } else {
    connSend(S.conn, msg);
  }
}
const openViewers = () => [...S.viewers.values()].filter((v) => v.conn && v.conn.open);
const streamingViewers = () => openViewers().filter((v) => !v.local);

function onData(m, conn, v) {
  if (!m || typeof m !== 'object') return;
  const host = S.role === 'host';
  switch (m.t) {
    case 'ping':
      connSend(conn, { t: 'pong', ts: m.ts });
      if (v) v.seen = Date.now();
      break;
    case 'limit': if (!host) S.hostLimit = { reason: String(m.reason || 'none'), up: +m.up || null, at: Date.now() }; break;
    case 'pong': S.lastPong = Date.now(); S.dataRtt = Date.now() - m.ts; break;
    case 'chat': {
      const text = String(m.text || '').slice(0, 500);
      if (host) { addChat(text, v.name); send({ t: 'chat', text, from: v.name }, v); }
      else addChat(text, m.from || 'Host');
      break;
    }
    case 'react':
      floatReaction(m.e);
      if (host) send({ t: 'react', e: m.e }, v);
      break;
    case 'mic':
      if (host) {
        S.mics.set(v.name, { on: !!m.on, muted: !!m.muted });
        send({ t: 'mic', from: v.name, on: !!m.on, muted: !!m.muted }, v);
      } else if (m.from && m.from !== S.myName) {
        S.mics.set(m.from, { on: !!m.on, muted: !!m.muted });
      }
      renderMics();
      break;
    case 'resend': if (host) callViewer(v); break;
    // viewer-only messages
    case 'status': onHostStatus(m); break;
    case 'welcome':
      S.myName = m.name;
      addSys(`You joined as ${m.name}`);
      break;
    case 'roster':
      if (!host) {
        S.roster = Array.isArray(m.list) ? m.list : [];
        for (const name of [...S.mics.keys()]) {
          if (name !== 'Host' && !S.roster.some((r) => r.name === name)) S.mics.delete(name);
        }
        renderMics();
        syncVoice();
      }
      break;
    case 'joined': if (!host && m.name !== S.myName) addSys(`${m.name} joined`); break;
    case 'left':
      if (!host) { addSys(`${m.name} left`); S.mics.delete(m.name); renderMics(); closeVoiceWith(m.peer); }
      break;
    case 'full': if (!host) onRoomFull(); break;
    case 'control':
      if (host && (m.a === 'play' || m.a === 'pause')) applyPlayPause(m.a, v.name, true);
      else if (host && m.a === 'seek' && isFinite(m.time)) applySeek(+m.time, v.name);
      else if (host && m.a === 'seekBy' && isFinite(m.d)) applySeek(media().currentTime + Math.max(-600, Math.min(600, +m.d)), v.name);
      break;
    case 'fileinfo': if (!host) onFileInfo(m); break;
    case 'sync': if (!host) onSync(m); break;
    case 'localmode':
      if (host) {
        v.local = !!m.on;
        if (v.local) { if (v.call) { try { v.call.close(); } catch { /* ignore */ } v.call = null; } if (!S.link) addSys(`${v.name} is watching their own copy (original quality)`); }
        else if (!S.link) { callViewer(v); addSys(`${v.name} switched back to the stream`); }
        retuneAll();
        updateHostConn();
        sendSync();
      }
      break;
    case 'sys':
      if (!host) addSys(m.actor && m.actor === S.myName ? String(m.text).replace(m.actor, 'You') : String(m.text));
      break;
  }
}

/* ================= Chat & reactions ================= */
function addChat(text, who, me = false) {
  const d = document.createElement('div');
  d.className = 'chat-msg' + (me ? ' me' : '');
  const w = document.createElement('span');
  w.className = 'who'; w.textContent = who;
  d.append(w, document.createTextNode(text));
  el.chatLog.appendChild(d);
  el.chatLog.scrollTop = el.chatLog.scrollHeight;
}
function addSys(text) {
  const d = document.createElement('div');
  d.className = 'chat-msg sys'; d.textContent = text;
  el.chatLog.appendChild(d);
  el.chatLog.scrollTop = el.chatLog.scrollHeight;
}
el.chatForm.onsubmit = (e) => {
  e.preventDefault();
  const text = el.chatInput.value.trim().slice(0, 500);
  if (!text) return;
  const connected = S.role === 'host' ? openViewers().length > 0 : S.conn && S.conn.open;
  if (!connected) { toast(S.role === 'host' ? 'No viewers yet' : 'Not connected yet', 'warn'); return; }
  send(S.role === 'host' ? { t: 'chat', text, from: 'Host' } : { t: 'chat', text });
  addChat(text, 'You', true);
  el.chatInput.value = '';
};
function floatReaction(e) {
  if (!REACTIONS.includes(e)) return;
  const f = document.createElement('div');
  f.className = 'floater'; f.textContent = e;
  f.style.left = 10 + Math.random() * 80 + '%';
  el.reactLayer.appendChild(f);
  setTimeout(() => f.remove(), 3000);
}

/* ================= Overlays ================= */
function showStatus(text) {
  if (!text) { el.status.classList.add('hidden'); return; }
  el.status.innerHTML = '';
  const s = document.createElement('span');
  s.textContent = text;
  el.status.appendChild(s);
  el.status.classList.remove('hidden');
}

function showMsg(title, html) {
  el.msg.innerHTML = `<div><h4></h4><div class="body"></div><p class="row end"><button class="btn">OK</button></p></div>`;
  el.msg.querySelector('h4').textContent = title;
  el.msg.querySelector('.body').innerHTML = html;
  el.msg.querySelector('.row.end button').onclick = () => el.msg.classList.add('hidden');
  el.msg.classList.remove('hidden');
}

/* ================= Voice chat (mesh: everyone with a mic calls everyone else) ================= */
el.micBtn.onclick = async () => {
  if (S.micStream) { stopMic(); return; }
  try {
    S.micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (e) {
    toast('Microphone unavailable: ' + e.message, 'error');
    return;
  }
  el.micBtn.textContent = '🎙 Turn off mic';
  el.micBtn.classList.add('on');
  el.micMuteBtn.classList.remove('hidden');
  el.micMuteBtn.textContent = 'Mute';
  el.micMuteBtn.classList.remove('on');
  toast('Mic on. Use headphones so the movie audio doesn’t echo back.', 'warn');
  syncVoice();
  sendMicState();
};
el.micMuteBtn.onclick = () => {
  if (!S.micStream) return;
  const tr = S.micStream.getAudioTracks()[0];
  tr.enabled = !tr.enabled;
  el.micMuteBtn.textContent = tr.enabled ? 'Mute' : 'Unmute';
  el.micMuteBtn.classList.toggle('on', !tr.enabled);
  sendMicState();
};
function stopMic() {
  S.micStream?.getTracks().forEach((t) => t.stop());
  S.micStream = null;
  syncVoice();
  el.micBtn.textContent = '🎙 Turn on mic';
  el.micBtn.classList.remove('on');
  el.micMuteBtn.classList.add('hidden');
  sendMicState();
}
function micState() {
  const tr = S.micStream?.getAudioTracks()[0];
  return { on: !!S.micStream, muted: tr ? !tr.enabled : false };
}
function sendMicState() {
  send(S.role === 'host' ? { t: 'mic', from: 'Host', ...micState() } : { t: 'mic', ...micState() });
}
function renderMics() {
  const on = [...S.mics.entries()].filter(([, s]) => s.on);
  el.peerMic.textContent = on.length
    ? 'Mics on: ' + on.map(([n, s]) => n + (s.muted ? ' (muted)' : ' 🎙')).join(', ')
    : 'Nobody else has a mic on';
}

function voiceTargets() {
  if (!S.peer || !S.peer.id) return [];
  if (S.role === 'host') return openViewers().map((v) => v.peerId);
  if (!(S.conn && S.conn.open)) return [];
  return [S.hostPeer, ...S.roster.map((r) => r.peer).filter((p) => p !== S.peer.id)];
}
// Make outgoing voice calls match the current mic state and participant list.
function syncVoice() {
  const targets = new Set(S.micStream ? voiceTargets() : []);
  for (const [p, c] of S.voiceOut) {
    if (!targets.has(p)) { S.voiceOut.delete(p); try { c.close(); } catch { /* ignore */ } }
  }
  for (const p of targets) {
    if (S.voiceOut.has(p)) continue;
    const c = S.peer.call(p, S.micStream, { metadata: { kind: 'voice' } });
    if (!c) continue;
    S.voiceOut.set(p, c);
    c.on('close', () => { if (S.voiceOut.get(p) === c) S.voiceOut.delete(p); });
    c.on('error', () => { if (S.voiceOut.get(p) === c) S.voiceOut.delete(p); });
  }
}
function closeVoiceWith(peerId) {
  const out = S.voiceOut.get(peerId);
  if (out) { S.voiceOut.delete(peerId); try { out.close(); } catch { /* ignore */ } }
  const inc = S.voiceIn.get(peerId);
  if (inc) { S.voiceIn.delete(peerId); try { inc.call.close(); } catch { /* ignore */ } inc.audio.srcObject = null; }
}
function closeAllVoice() {
  for (const p of new Set([...S.voiceOut.keys(), ...S.voiceIn.keys()])) closeVoiceWith(p);
}
function playVoices() {
  for (const { audio } of S.voiceIn.values()) audio.play().catch(() => {});
}

function handleIncomingCall(call) {
  const kind = call.metadata && call.metadata.kind;
  if (kind === 'voice') {
    const old = S.voiceIn.get(call.peer);
    if (old) { try { old.call.close(); } catch { /* ignore */ } }
    const audio = old ? old.audio : new Audio();
    audio.autoplay = true;
    S.voiceIn.set(call.peer, { call, audio });
    call.answer();
    call.on('stream', (s) => {
      audio.srcObject = s;
      if (S.role === 'host' || S.unlocked) audio.play().catch(() => {});
    });
    call.on('close', () => { const cur = S.voiceIn.get(call.peer); if (cur && cur.call === call) S.voiceIn.delete(call.peer); });
    return;
  }
  if (S.role === 'viewer' && kind === 'movie' && call.peer === S.hostPeer) {
    if (S.local) { call.close(); send({ t: 'localmode', on: true }); return; } // playing our own copy
    closeMovieCall();
    S.movieCall = call;
    call.answer(undefined, { sdpTransform: preferVp9 });
    call.on('stream', (stream) => {
      el.player.srcObject = stream;
      el.player.muted = false;
      tryPlayViewer();
    });
    call.on('close', () => { if (S.movieCall === call) S.movieCall = null; });
    watchPc(call);
    return;
  }
  call.close();
}

/* ================= WebRTC call monitoring ================= */
function watchPc(call, v) {
  const pc = call.peerConnection;
  if (!pc) return;
  pc.addEventListener('iceconnectionstatechange', () => {
    const st = pc.iceConnectionState;
    if (st === 'connected' || st === 'completed') {
      if (v) { tuneSender(v); updateHostConn(); }
      else setConn('Connected to host', 'good');
    } else if (st === 'failed') {
      if (v) {
        toast(`${v.name} couldn’t connect directly. If it keeps failing, both of you need TURN settings (⚙︎).`, 'error', 9000);
        updateHostConn();
      } else {
        setConn('Connection failed', 'bad');
        showMsg('Couldn’t connect',
          '<p>A direct peer-to-peer connection between your networks failed. This usually means one side is behind a strict NAT or firewall.</p>' +
          '<p>Fix: sign up for a free TURN relay, then open <b>⚙︎ Settings</b> on <b>both</b> sides, paste the TURN URLs and credentials, and reload.</p>');
        send({ t: 'resend' });
      }
    } else if (st === 'disconnected') {
      if (!v) setConn('Connection unstable…', 'warn');
    }
  });
}

/* ================= Stats & quality badge ================= */
async function readStats(pc, holder) {
  if (!pc || pc.connectionState === 'closed') return null;
  let rep;
  try { rep = await pc.getStats(); } catch { return null; }
  const byId = new Map();
  rep.forEach((r) => byId.set(r.id, r));
  let pair = null, out = null, inb = null, remIn = null;
  rep.forEach((r) => {
    if (r.type === 'transport' && r.selectedCandidatePairId) pair = byId.get(r.selectedCandidatePairId) || pair;
    if (r.type === 'candidate-pair' && r.selected) pair = r;
    if (r.type === 'outbound-rtp' && r.kind === 'video') out = r;
    if (r.type === 'inbound-rtp' && r.kind === 'video') inb = r;
    if (r.type === 'remote-inbound-rtp' && r.kind === 'video') remIn = r;
  });
  if (!pair) rep.forEach((r) => { if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r; });

  const now = performance.now();
  const s = {};
  if (pair) {
    const lc = byId.get(pair.localCandidateId), rc = byId.get(pair.remoteCandidateId);
    s.relay = (lc && lc.candidateType === 'relay') || (rc && rc.candidateType === 'relay');
    if (pair.currentRoundTripTime != null) s.rtt = pair.currentRoundTripTime * 1000;
    if (pair.availableOutgoingBitrate) s.upKbps = pair.availableOutgoingBitrate / 1000;
  }
  if (out) {
    s.limit = out.qualityLimitationReason || 'none';
    // Browsers only report a reason when they cut resolution; we keep resolution and
    // let frame rate drop, so also judge from encode time and frame rate.
    const pe = holder.prevEnc;
    if (pe && out.framesEncoded > pe.frames) s.encMs = ((out.totalEncodeTime - pe.time) * 1000) / (out.framesEncoded - pe.frames);
    holder.prevEnc = { frames: out.framesEncoded || 0, time: out.totalEncodeTime || 0 };
  }
  if (s.rtt == null && remIn && remIn.roundTripTime != null) s.rtt = remIn.roundTripTime * 1000;
  if (s.rtt == null && S.role === 'viewer' && S.dataRtt) s.rtt = S.dataRtt;

  const rtp = S.role === 'host' ? out : inb;
  if (rtp) {
    s.w = rtp.frameWidth; s.h = rtp.frameHeight; s.fps = rtp.framesPerSecond;
    const codec = rtp.codecId && byId.get(rtp.codecId);
    if (codec && codec.mimeType) s.codec = codec.mimeType.replace(/^video\//, '');
    if (out && s.limit === 'none' && S.mode === 'movie' && !media().paused && s.fps != null && s.fps < 20) {
      const srcFps = 24;
      if (s.fps < srcFps * 0.8) s.limit = s.encMs > 25 ? 'cpu' : 'bandwidth';
    }
    const bytes = S.role === 'host' ? rtp.bytesSent : rtp.bytesReceived;
    const prev = holder.prev;
    if (prev && prev.bytes != null && now > prev.t) s.kbps = ((bytes - prev.bytes) * 8) / (now - prev.t);
    if (S.role === 'viewer') {
      const lost = rtp.packetsLost || 0, recv = rtp.packetsReceived || 0;
      if (prev && prev.recv != null) {
        const dl = lost - prev.lost, dr = recv - prev.recv;
        s.loss = dl + dr > 0 ? (100 * Math.max(0, dl)) / (dl + dr) : 0;
      }
      holder.prev = { t: now, bytes, lost, recv };
    } else {
      if (remIn && remIn.fractionLost != null) s.loss = remIn.fractionLost * 100;
      holder.prev = { t: now, bytes };
    }
  }
  return s;
}

async function collectStats() {
  if (S.role === 'viewer') {
    if (S.local) { renderLocalStats(); return; }
    const s = await readStats(S.movieCall && S.movieCall.peerConnection, S);
    S.lastStats = s;
    renderStats(s, s ? statsLine(s) : 'No stream yet');
    return;
  }
  const rows = [];
  for (const v of streamingViewers()) {
    const s = await readStats(v.call && v.call.peerConnection, v);
    if (s) {
      rows.push({ v, s, q: quality(s) });
      connSend(v.conn, { t: 'limit', reason: s.limit, sent: s.w ? { w: s.w, h: s.h } : null, up: s.upKbps ? Math.round(s.upKbps) : null });
    }
  }
  if (!rows.length) {
    const locals = openViewers().length;
    renderStats(null, S.yt ? 'Everyone watches on YouTube directly' : S.link ? 'Everyone plays the link directly' : locals ? 'All viewers are watching their own copy' : 'No viewers yet');
    return;
  }
  const rank = { poor: 3, ok: 2, good: 1 };
  rows.sort((a, b) => (rank[b.q] || 0) - (rank[a.q] || 0));
  const worst = rows[0];
  const label = rows.length > 1 ? `${worst.v.name} (weakest)` : worst.v.name;
  const tip = rows.map((r) => `${r.v.name}: ${statsLine(r.s)}`).join('\n');
  renderStats(worst.s, tip, label);
}

function statsLine(s) {
  const q = quality(s);
  return [q ? { good: 'Good', ok: 'OK', poor: 'Poor' }[q] : '—',
    s.relay != null ? (s.relay ? 'Relay' : 'Direct') : null,
    s.rtt != null ? Math.round(s.rtt) + ' ms' : null,
    s.kbps != null ? fmtRate(s.kbps) : null,
    s.loss != null ? s.loss.toFixed(1) + '% loss' : null].filter(Boolean).join(' · ');
}
const fmtRate = (kbps) => (kbps >= 1000 ? (kbps / 1000).toFixed(1) + ' Mbps' : Math.round(kbps) + ' kbps');

function quality(s) {
  if (!s || s.rtt == null) return null;
  const active = S.role === 'host' ? (S.mode === 'test' || (S.mode === 'movie' && !media().paused)) : S.hostState === 'playing' || S.hostState === 'test';
  const loss = s.loss || 0, rtt = s.rtt, fps = s.fps;
  if (rtt > 400 || loss > 8 || (active && fps != null && fps < 10)) return 'poor';
  if (rtt > 150 || loss > 2 || (active && fps != null && fps < 20)) return 'ok';
  return 'good';
}

// 1920×800 (widescreen movie) is still "1080p": judge by width too.
function resLabel(w, h) {
  if (!w || !h) return null;
  const v = Math.max(h, (w * 9) / 16);
  for (const [min, name] of [[2000, '4K'], [1300, '1440p'], [950, '1080p'], [650, '720p'], [500, '540p'], [420, '480p'], [320, '360p']]) if (v >= min) return name;
  return Math.round(v) + 'p';
}
const LIMIT_TEXT = {
  bandwidth: ['upload limit', 'The connection is too slow for full quality: usually the host’s upload speed, sometimes your download or the relay.'],
  cpu: ['host CPU', 'The host’s computer can’t encode full quality fast enough. Close other apps or plug the laptop in.'],
  other: ['limited', 'The browser is limiting quality for another reason.'],
};
function limitInfo(s) {
  if (S.role === 'host') return s && s.limit ? { reason: s.limit, up: s.upKbps } : null;
  const h = S.hostLimit;
  return h && Date.now() - h.at < 10000 ? h : null;
}
function renderLimit(info) {
  const lt = info && LIMIT_TEXT[info.reason];
  const up = info && info.up ? ` · est. upload ${fmtRate(info.up)}` : '';
  el.sLimit.textContent = info ? (lt ? lt[0] : 'none') + up : '—';
  return lt;
}
function renderRes(recv, src, s) {
  const lt = renderLimit(limitInfo(s));
  const r = recv && resLabel(recv.w, recv.h), o = src && resLabel(src.w, src.h);
  el.sSrc.textContent = src ? `${src.w}×${src.h} (${o})` : '—';
  if (!r && !o) { el.resChip.classList.add('hidden'); return; }
  el.resChip.classList.remove('hidden');
  const lower = r && o && recv.w * recv.h < src.w * src.h * 0.9;
  el.resChip.className = 'badge ' + (lower ? 'ok' : r ? 'good' : 'none');
  const fps = s && s.fps != null ? Math.round(s.fps) : null;
  const choppy = fps != null && fps < 20 && (S.role === 'host' ? S.mode === 'movie' && !media().paused : S.hostState === 'playing');
  if (choppy) el.resChip.className = 'badge ok';
  const why = (choppy ? ` · ${fps} fps` : '') + ((lower || choppy) && lt ? ` · ${lt[0]}` : '');
  if (S.role === 'host') {
    el.resChip.textContent = (r && r !== o ? `${o} → sending ${r}` : o || r) + why;
    el.resChip.title = `Your file: ${src ? `${src.w}×${src.h}` : '?'}\nSent to viewer: ${recv ? `${recv.w}×${recv.h}` : '—'}` + ((lower || choppy) && lt ? '\n' + lt[1] : '');
  } else {
    el.resChip.textContent = (r && o && r !== o ? `${r} (host ${o})` : r || o) + why;
    el.resChip.title = `You receive: ${recv ? `${recv.w}×${recv.h}` : '—'}\nHost's file: ${src ? `${src.w}×${src.h}` : '?'}` +
      (lower || choppy ? '\n' + (lt ? lt[1] : 'Lower than the source: the connection or the host’s Quality setting is limiting it.') : '');
  }
}
function renderStats(s, tip, who) {
  renderRes(s && s.w ? { w: s.w, h: s.h } : null, S.role === 'host' ? sourceSize() : S.hostSrc, s);
  const dash = '—';
  el.sWho.textContent = who || dash;
  el.sType.textContent = s && s.relay != null ? (s.relay ? 'Relay (TURN)' : 'Direct') : dash;
  el.sRtt.textContent = s && s.rtt != null ? Math.round(s.rtt) + ' ms' : dash;
  el.sRate.textContent = s && s.kbps != null ? fmtRate(s.kbps) + (s.codec ? ` · ${s.codec}` : '') : dash;
  el.sRes.textContent = s && s.w ? `${s.w}×${s.h}` : dash;
  el.sFps.textContent = s && s.fps != null ? Math.round(s.fps) : dash;
  el.sLoss.textContent = s && s.loss != null ? s.loss.toFixed(1) + ' %' : dash;
  const q = quality(s);
  el.badge.className = 'badge ' + (q || 'none');
  el.badge.textContent = q ? { good: 'Good', ok: 'OK', poor: 'Poor' }[q] : '—';
  el.badge.title = tip || 'No stream yet';
}
el.badge.onclick = () => { el.statsPanel.open = !el.statsPanel.open; };

/* ================= Shared player controls ================= */
let volume = 1, muted = false;
function applyVolume() {
  const v = muted ? 0 : volume;
  if (ytActive()) { S.ytPlayer.setVolume(Math.round(volume * 100)); if (muted) S.ytPlayer.mute(); else S.ytPlayer.unMute(); }
  else if (S.role === 'host' && S.srcNode) { S.localGain.gain.value = v; el.player.volume = 1; el.player.muted = false; }
  else { el.player.volume = volume; el.player.muted = muted; }
  el.muteBtn.textContent = muted || volume === 0 ? '🔇' : volume < 0.5 ? '🔉' : '🔊';
  el.vol.value = muted ? 0 : volume;
}
el.vol.oninput = () => { volume = +el.vol.value; muted = volume === 0; applyVolume(); };
el.muteBtn.onclick = () => { muted = !muted; if (!muted && volume === 0) volume = 0.5; applyVolume(); };
el.fsBtn.onclick = toggleFs;
function toggleFs() {
  if (document.fullscreenElement) document.exitFullscreen();
  else el.stage.requestFullscreen?.().catch(() => {});
}
let ctlTimer;
// Controls appear on any activity and fade out after 3 s without it
// (stay while the pointer is on the bar or the time bar is being dragged).
function showControls() {
  el.stage.classList.add('show-controls');
  el.stage.classList.remove('idle');
  clearTimeout(ctlTimer);
  ctlTimer = setTimeout(hideControls, 3000);
}
function hideControls() {
  if (seekDragging || $('#controls').matches(':hover')) { ctlTimer = setTimeout(hideControls, 1000); return; }
  el.stage.classList.remove('show-controls');
  el.stage.classList.add('idle');
  if (document.activeElement && el.stage.contains(document.activeElement)) document.activeElement.blur();
}
for (const ev of ['mousemove', 'pointerdown', 'touchstart', 'wheel']) el.stage.addEventListener(ev, showControls, { passive: true });
document.addEventListener('keydown', (e) => { if (!e.target.closest?.('input[type=text], input[type=url], textarea, dialog')) showControls(); });
el.stage.addEventListener('mouseleave', () => { clearTimeout(ctlTimer); ctlTimer = setTimeout(hideControls, 600); });
// Single click = play/pause (anyone), double click = fullscreen. Delay the single
// click so a double click doesn't also toggle playback twice.
let clickTimer;
for (const t of [el.player, $('#ytShield')]) {
  t.addEventListener('click', () => {
    clearTimeout(clickTimer);
    clickTimer = setTimeout(playPause, 250);
  });
  t.addEventListener('dblclick', () => { clearTimeout(clickTimer); toggleFs(); });
}
el.playBtn.onclick = playPause;
el.backBtn.onclick = () => skip(-10);
el.fwdBtn.onclick = () => skip(10);
function skip(d) {
  if (S.role === 'host') seekBy(d);
  else requestSeek({ a: 'seekBy', d });
}
function playPause() {
  if (S.role === 'host') togglePlay();
  else requestPlayPause();
}
document.addEventListener('keydown', (e) => {
  if (e.target.closest?.('input, textarea, dialog, select')) return;
  if (e.key === 'f' || e.key === 'F') toggleFs();
  else if (e.key === 'm' || e.key === 'M') el.muteBtn.click();
  else if (e.key === ' ' || e.key === 'k' || e.key === 'K') { e.preventDefault(); playPause(); }
  else if (e.key === 'ArrowRight') skip(10);
  else if (e.key === 'ArrowLeft') skip(-10);
});

/* ================= HOST ================= */
function startHost(code) {
  S.role = 'host';
  S.code = code;
  showApp('host');
  history.replaceState(null, '', '#host=' + code);
  if (!hostSupported()) {
    showMsg('Browser not supported for hosting',
      '<p>Hosting needs Chrome, Edge or Firefox on a laptop. Safari can’t capture video from a player.</p><p>Viewers can use any modern browser.</p>');
  }
  if (!window.isSecureContext) toast('Not a secure context: open via HTTPS or localhost.', 'error', 10000);
  initAudio();
  initCanvas();
  setVideoTrack(S.canvasTrack);
  openHostPeer();
  bindHostUi();
  checkBattery();
  renderMics();
  S.pingTimer = setInterval(() => {
    sendStatus();
    saveHostState();
    const now = Date.now();
    for (const v of [...S.viewers.values()]) {
      const stale = v.conn && v.conn.open ? now - v.seen > PEER_TIMEOUT_MS * 1.5 : now - v.joinedAt > CONNECT_GRACE_MS * 3;
      if (stale) removeViewer(v, 'timed out');
    }
    renderUploads();
  }, PING_MS);
  S.statsTimer = setInterval(collectStats, STATS_MS);
  addSys(`Room created. Share the link with up to ${MAX_VIEWERS} friends.`);
  restoreHostState();
}

/* ----- Host reload recovery: remember room, movie and position in this tab ----- */
function saveHostState(override) {
  if ((S.role !== 'host' || S.reloadingForLink) && !override) return;
  let st = override;
  if (!st) {
    const p = media();
    st = { mode: S.mode === 'movie' || S.resume ? 'movie' : 'idle', paused: true, time: 0 };
    if (S.resume) Object.assign(st, { file: S.resume.file, time: S.resume.time });
    else if (S.mode === 'movie') {
      st.time = p.currentTime || 0;
      st.paused = p.paused;
      if (S.yt) st.yt = S.yt;
      else if (S.link) Object.assign(st, { link: S.link, linkName: S.fileInfo && S.fileInfo.name });
      else if (S.fileInfo) st.file = { id: S.fileInfo.id, name: S.fileInfo.name, size: S.fileInfo.size };
    }
  }
  try { sessionStorage.setItem('wt.host', JSON.stringify({ ...st, code: S.code, at: Date.now() })); } catch { /* ignore */ }
}
function restoreHostState() {
  let st;
  try { st = JSON.parse(sessionStorage.getItem('wt.host') || 'null'); } catch { return; }
  if (!st || st.code !== S.code || st.mode !== 'movie') return;
  if (st.yt) {
    loadYouTube(st.yt, st.time);
    toast(`Restored the YouTube video at ${fmtTime(st.time)}. Press play to continue.`, 'good', 7000);
  } else if (st.link) {
    loadLink(st.link, st.time);
    toast(`Restored the link at ${fmtTime(st.time)}. Press play to continue.`, 'good', 7000);
  } else if (st.file) {
    S.resume = { file: st.file, time: st.time };
    el.nowPlaying.textContent = `Load “${st.file.name}” again to continue at ${fmtTime(st.time)}`;
    showMsg('Pick the movie again',
      `<p>The page reloaded. Your viewers are still connected.</p><p>Click <b>Load movie</b> and pick <b>${st.file.name.replace(/[<>&]/g, '')}</b> to continue at <b>${fmtTime(st.time)}</b>.</p>`);
    send(fileInfoMsg()); sendStatus();
  }
}
window.addEventListener('pagehide', () => saveHostState());

function openHostPeer() {
  const peer = makePeer(ID_PREFIX + S.code);
  S.peer = peer;
  setConn('Connecting to signaling…', 'warn');
  peer.on('open', () => { S.idRetries = 0; updateHostConn(); });
  peer.on('connection', onViewerConnection);
  peer.on('call', handleIncomingCall);
  peer.on('disconnected', () => {
    if (peer.destroyed) return;
    setConn('Signaling lost, reconnecting…', 'warn');
    setTimeout(() => { if (!peer.destroyed && peer.disconnected) peer.reconnect(); }, 2000);
  });
  peer.on('error', (e) => {
    console.warn('peer error', e.type, e);
    if (e.type === 'unavailable-id' && (S.idRetries = (S.idRetries || 0) + 1) <= 15) {
      peer.destroy();
      setConn('Reclaiming room ' + S.code + '…', 'warn');
      setTimeout(openHostPeer, 2000);
    } else if (e.type === 'unavailable-id') {
      peer.destroy();
      S.code = newCode();
      history.replaceState(null, '', '#host=' + S.code);
      el.roomCode.textContent = S.code;
      toast('Room code was taken, made a new one: ' + S.code, 'warn');
      openHostPeer();
    } else {
      peerErrorToast(e);
    }
  });
}

function viewerAlive(v) {
  if (!v.conn) return false;
  if (v.conn.open) return Date.now() - v.seen < PEER_TIMEOUT_MS;
  return Date.now() - v.joinedAt < CONNECT_GRACE_MS; // still connecting
}
function freeNum() {
  const used = new Set([...S.viewers.values()].map((v) => v.num));
  for (let i = 1; ; i++) if (!used.has(i)) return i;
}

function onViewerConnection(conn) {
  if (conn.metadata && conn.metadata.kind === 'file') return onFileConnection(conn);
  const clientId = (conn.metadata && conn.metadata.clientId) || conn.peer;
  let v = S.viewers.get(clientId);
  // Free slots held by viewers that are gone
  for (const o of [...S.viewers.values()]) if (o !== v && !viewerAlive(o)) removeViewer(o, 'timed out');
  if (!v && S.viewers.size >= MAX_VIEWERS) {
    console.info('room full, rejecting', conn.peer);
    conn.on('open', () => { conn.send({ t: 'full', max: MAX_VIEWERS }); setTimeout(() => conn.close(), 1000); });
    return;
  }
  const isNew = !v;
  if (!v) {
    const num = freeNum();
    v = { id: clientId, num, name: `Viewer ${num}`, prev: null };
    S.viewers.set(clientId, v);
  } else {
    // Same viewer reconnecting: drop its old connection quietly
    const old = v.conn;
    v.conn = null;
    if (old) { try { old.close(); } catch { /* ignore */ } }
    if (v.peerId && v.peerId !== conn.peer) closeVoiceWith(v.peerId);
  }
  v.conn = conn;
  v.peerId = conn.peer;
  v.local = !!(conn.metadata && conn.metadata.local); // watching their own copy: no stream needed
  v.joinedAt = Date.now();
  v.seen = Date.now();
  conn.on('data', (m) => onData(m, conn, v));
  conn.on('close', () => { if (v.conn === conn) removeViewer(v, 'left'); });
  conn.on('error', (e) => console.warn('data conn error', v.name, e));
  conn.on('open', () => {
    v.seen = Date.now();
    connSend(conn, { t: 'welcome', name: v.name });
    if (isNew) {
      addSys(`${v.name} joined`);
      toast(`${v.name} joined 🎉`, 'good');
      send({ t: 'joined', name: v.name }, v);
    } else {
      addSys(`${v.name} reconnected`);
    }
    if (!v.local && !S.link) callViewer(v);
    connSend(conn, fileInfoMsg());
    sendStatus();
    // Bring the newcomer up to date on who has a mic on
    connSend(conn, { t: 'mic', from: 'Host', ...micState() });
    for (const [name, st] of S.mics) if (name !== v.name) connSend(conn, { t: 'mic', from: name, ...st });
    sendRoster();
    syncVoice();
    retuneAll();
    updateHostConn();
    if (streamingViewers().length >= 2) {
      const n = streamingViewers().length;
      toast(`You’re sending ${n} separate streams. Plan on up to ~${Math.round((n * capFor(n)) / 1e6)} Mbps upload (lower the Quality setting if it stutters).`, 'warn', 7000);
    }
  });
}

function removeViewer(v, reason) {
  if (S.viewers.get(v.id) !== v) return;
  S.viewers.delete(v.id);
  const conn = v.conn;
  v.conn = null;
  if (conn) { try { conn.close(); } catch { /* ignore */ } }
  if (v.call) { try { v.call.close(); } catch { /* ignore */ } v.call = null; }
  if (v.peerId) closeVoiceWith(v.peerId);
  stopUpload(v.id);
  S.mics.delete(v.name);
  renderMics();
  addSys(`${v.name} ${reason}`);
  send({ t: 'left', name: v.name, peer: v.peerId });
  sendRoster();
  retuneAll();
  updateHostConn();
}

function sendRoster() {
  send({ t: 'roster', list: openViewers().map((v) => ({ peer: v.peerId, name: v.name })) });
}

function updateHostConn() {
  if (!S.peer || !S.peer.open) return;
  const n = openViewers().length;
  const local = openViewers().filter((v) => v.local).length;
  if (!n) setConn('Waiting for viewers…', 'warn');
  else setConn(`${n}/${MAX_VIEWERS} viewer${n > 1 ? 's' : ''} connected${local ? ` (${local} on own copy)` : ''}`, 'good');
}

function peerErrorToast(e) {
  const map = {
    'browser-incompatible': 'This browser doesn’t support WebRTC.',
    network: 'Can’t reach the signaling server. Check your internet connection.',
    'server-error': 'Signaling server error. Retrying…',
    'socket-error': 'Signaling connection error. Retrying…',
    'socket-closed': 'Signaling connection closed. Retrying…',
    webrtc: 'WebRTC error: ' + e.message,
  };
  if (e.type === 'peer-unavailable') return; // handled by retry loop
  toast(map[e.type] || 'Connection error: ' + (e.message || e.type), 'error');
  setConn('Connection error', 'bad');
}

function bindHostUi() {
  el.copyBtn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(shareLink());
      toast(activeTurn() ? 'Link copied (includes your TURN relay settings)' : 'Link copied: ' + shareLink(), 'good');
      if (!activeTurn()) toast('Friend on another network stuck on “Connecting”? Add a TURN relay in ⚙︎ Settings, then copy the link again.', '', 8000);
    } catch { prompt('Copy this link:', shareLink()); }
  };
  const onFile = (input) => () => { if (input.files[0]) loadFile(input.files[0]); input.value = ''; };
  el.fileInput.onchange = onFile(el.fileInput);
  el.fileInput2.onchange = onFile(el.fileInput2);
  el.testBtn.onclick = el.testBtn2.onclick = () => (S.mode === 'test' ? stopTest() : startTest());
  const qSel = $('#qualitySel');
  qSel.value = qualityKey;
  qSel.onchange = () => {
    qualityKey = qSel.value;
    try { localStorage.setItem('wt.quality', qualityKey); } catch { /* ignore */ }
    if (S.mode === 'movie' && S.videoTrack) try { S.videoTrack.contentHint = qualityKey === 'saver' ? '' : 'detail'; } catch { /* ignore */ }
    retuneAll();
    toast(`Quality: ${QUALITY[qualityKey].label}`, 'good', 2500);
  };

  ['dragenter', 'dragover'].forEach((ev) => el.stage.addEventListener(ev, (e) => {
    e.preventDefault(); el.drop.classList.remove('hidden'); el.drop.classList.add('over');
  }));
  el.stage.addEventListener('dragleave', (e) => {
    if (e.target === el.drop) { el.drop.classList.remove('over'); if (S.mode !== 'idle') el.drop.classList.add('hidden'); }
  });
  el.stage.addEventListener('drop', (e) => {
    e.preventDefault();
    el.drop.classList.remove('over');
    const f = e.dataTransfer.files[0];
    if (f) loadFile(f); else if (S.mode !== 'idle') el.drop.classList.add('hidden');
  });

  $('#linkForm').onsubmit = (e) => {
    e.preventDefault();
    const v = $('#linkInput').value.trim();
    if (v) loadLink(v);
  };
  el.player.addEventListener('timeupdate', () => {
    if (S.mode !== 'movie') return;
    renderTime(el.player.currentTime, el.player.duration || 0);
  });

  const p = el.player;
  p.addEventListener('play', () => { el.playBtn.textContent = '⏸'; resumeAudio(); });
  p.addEventListener('pause', () => { el.playBtn.textContent = '▶'; });
  ['play', 'pause', 'waiting', 'playing', 'seeking', 'seeked', 'ended', 'stalled'].forEach((ev) =>
    p.addEventListener(ev, () => { sendStatus(); updateWake(); }));
  p.addEventListener('playing', grabMovieTrack);
  p.addEventListener('loadeddata', grabMovieTrack);
  p.addEventListener('loadedmetadata', () => {
    if (S.mode !== 'movie') return;
    if (!p.videoWidth) codecError('The file has no video track this browser can decode.');
  });
  p.addEventListener('error', () => {
    if (S.mode !== 'movie') return;
    codecError(p.error ? `The browser couldn’t play this file (error ${p.error.code}${p.error.message ? ': ' + p.error.message : ''}).` : 'The browser couldn’t play this file.');
  });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') updateWake(); });
}

function togglePlay() {
  if (S.mode !== 'movie') return;
  applyPlayPause(media().paused ? 'play' : 'pause', 'Host');
}

// Apply a play/pause from the host or a viewer, and tell everyone who did it.
function applyPlayPause(action, who, fromViewer) {
  if (S.mode !== 'movie') return;
  const p = media();
  if (action === 'pause' && p.paused) return;
  if (action === 'play' && !p.paused) return;
  S.lastActor = who;
  resumeAudio();
  if (action === 'pause') p.pause();
  else p.play().catch((e) => toast('Couldn’t play: ' + e.message, 'error'));
  const verb = action === 'pause' ? 'paused' : 'resumed';
  addSys(who === 'Host' ? `You ${verb}` : `${who} ${verb}`);
  if (fromViewer) toast(`${who} ${verb}`, '', 2500);
  send({ t: 'sys', text: `${who} ${verb}`, actor: who });
}
function seekBy(d) {
  if (S.mode !== 'movie' || !media().duration) return;
  applySeek(media().currentTime + d, 'Host');
}
// Jump for everyone. Repeated jumps (e.g. several +10 presses) are announced once.
let seekNote = null;
function applySeek(t, who) {
  if (S.mode !== 'movie' || !media().duration) return;
  const p = media();
  p.currentTime = Math.max(0, Math.min(p.duration - 0.1, t));
  S.lastActor = who;
  clearTimeout(seekNote);
  seekNote = setTimeout(() => {
    const at = fmtTime(p.currentTime);
    addSys(who === 'Host' ? `You jumped to ${at}` : `${who} jumped to ${at}`);
    send({ t: 'sys', text: `${who} jumped to ${at}`, actor: who });
  }, 900);
}

/* ----- Time bar (host and viewers) ----- */
let seekDragging = false;
function renderTime(t, d) {
  if (seekDragging) return;
  el.seek.value = d ? (t / d) * 1000 : 0;
  el.time.textContent = `${fmtTime(t)} / ${fmtTime(d)}`;
}
// Viewer: host's position, extrapolated between status messages
function viewerTime() {
  const h = S.hostPos;
  if (!h) return null;
  const t = h.state === 'playing' ? h.time + (Date.now() - h.at) / 1000 : h.time;
  return Math.min(t, h.dur || t);
}
el.seek.addEventListener('input', () => {
  seekDragging = true;
  const d = S.role === 'host' ? media().duration : S.hostPos && S.hostPos.dur;
  if (d) el.time.textContent = `${fmtTime((el.seek.value / 1000) * d)} / ${fmtTime(d)}`;
});
el.seek.addEventListener('change', () => {
  seekDragging = false;
  const d = S.role === 'host' ? media().duration : S.hostPos && S.hostPos.dur;
  if (!d) return;
  const t = (el.seek.value / 1000) * d;
  if (S.role === 'host') applySeek(t, 'Host');
  else requestSeek({ a: 'seek', time: t });
});
setInterval(() => {
  if (S.role !== 'viewer') return;
  const t = viewerTime();
  if (t != null && S.hostPos.dur) renderTime(t, S.hostPos.dur);
}, 250);

/* ----- Audio graph: host local volume independent of what viewers hear ----- */
function initAudio() {
  if (S.ac) { resumeAudio(); return; }
  const AC = window.AudioContext || window.webkitAudioContext;
  const ac = new AC();
  const dest = ac.createMediaStreamDestination();
  const local = ac.createGain();
  local.connect(ac.destination);
  S.ac = ac; S.dest = dest; S.localGain = local;
  applyVolume();
  resumeAudio();
}
// Route the player through Web Audio (needed to stream a file's sound). Done only
// when a file is loaded: once attached, links without CORS would play silently.
function attachPlayerAudio() {
  initAudio();
  if (S.srcNode) return;
  S.srcNode = S.ac.createMediaElementSource(el.player);
  S.srcNode.connect(S.dest);      // full volume to viewers
  S.srcNode.connect(S.localGain); // host's own volume
  applyVolume();
}
function resumeAudio() {
  if (S.ac && S.ac.state === 'suspended') S.ac.resume().catch(() => {});
}
document.addEventListener('pointerdown', resumeAudio);

/* ----- Outgoing streams (one call per viewer, same tracks) ----- */
function outgoingStream() {
  const tracks = [S.videoTrack || S.canvasTrack];
  const a = S.dest && S.dest.stream.getAudioTracks()[0];
  if (a) tracks.push(a);
  return new MediaStream(tracks);
}

function setVideoTrack(track) {
  if (!track) return;
  // Movie: 'detail' tells the encoder to keep full resolution under pressure and
  // drop frames instead (Data saver allows lower resolution to stay smooth).
  try { track.contentHint = S.mode === 'movie' ? (qualityKey === 'saver' ? '' : 'detail') : S.mode === 'test' ? 'motion' : 'detail'; } catch { /* ignore */ }
  S.videoTrack = track;
  for (const v of S.viewers.values()) {
    if (!v.call || !v.call.peerConnection) continue;
    const sender = v.sender || v.call.peerConnection.getSenders().find((s) => s.track && s.track.kind === 'video');
    if (!sender) continue;
    sender.replaceTrack(track).then(() => tuneSender(v)).catch((e) => {
      console.warn('replaceTrack failed, re-calling', v.name, e);
      callViewer(v);
    });
  }
}

// Prefer VP9 for the movie: ~30–40% sharper than the default VP8 at the same
// bitrate. Both sides fall back to another codec if one of them lacks VP9.
function preferVp9(sdp) {
  const lines = sdp.split('\r\n');
  const mi = lines.findIndex((l) => l.startsWith('m=video'));
  if (mi < 0) return sdp;
  let end = lines.findIndex((l, i) => i > mi && l.startsWith('m='));
  if (end < 0) end = lines.length;
  const sect = lines.slice(mi, end);
  const vp9 = sect.map((l) => l.match(/^a=rtpmap:(\d+) VP9\/90000/)).filter(Boolean).map((m) => m[1]);
  if (!vp9.length) return sdp;
  const rtx = sect.map((l) => l.match(/^a=fmtp:(\d+) apt=(\d+)/)).filter((m) => m && vp9.includes(m[2])).map((m) => m[1]);
  const first = [...vp9, ...rtx];
  const parts = lines[mi].split(' ');
  const pts = parts.slice(3);
  lines[mi] = [...parts.slice(0, 3), ...first.filter((p) => pts.includes(p)), ...pts.filter((p) => !first.includes(p))].join(' ');
  return lines.join('\r\n');
}

function callViewer(v) {
  if (!v || !v.conn || !v.conn.open) return;
  if (v.call) { try { v.call.close(); } catch { /* ignore */ } }
  resumeAudio();
  const call = S.peer.call(v.peerId, outgoingStream(), { metadata: { kind: 'movie' }, sdpTransform: preferVp9 });
  if (!call) return;
  v.call = call;
  v.prev = null;
  const pc = call.peerConnection;
  v.sender = pc && pc.getSenders().find((s) => s.track && s.track.kind === 'video');
  watchPc(call, v);
  call.on('close', () => { if (v.call === call) { v.call = null; v.sender = null; } });
  call.on('error', (e) => console.warn('movie call error', v.name, e));
}

async function tuneSender(v) {
  const pc = v.call && v.call.peerConnection;
  if (!pc) return;
  const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
  if (!sender) return;
  v.sender = sender;
  const n = Math.max(1, Math.min(MAX_VIEWERS, streamingViewers().length));
  const q = QUALITY[qualityKey];
  const srcH = (sender.track && sender.track.getSettings && sender.track.getSettings().height) || el.player.videoHeight || 0;
  const apply = async (withPref) => {
    const p = sender.getParameters();
    if (!p.encodings || !p.encodings.length) p.encodings = [{}];
    p.encodings[0].maxBitrate = Math.round(capFor(n));
    p.encodings[0].scaleResolutionDownBy = q.maxHeight && srcH > q.maxHeight ? srcH / q.maxHeight : 1;
    if (withPref) p.degradationPreference = qualityKey === 'saver' ? 'balanced' : 'maintain-resolution';
    await sender.setParameters(p);
  };
  try { await apply(true); } catch {
    try { await apply(false); } catch (e) { console.warn('setParameters failed', e); }
  }
}
function retuneAll() {
  for (const v of openViewers()) {
    const st = v.call && v.call.peerConnection && v.call.peerConnection.iceConnectionState;
    if (st === 'connected' || st === 'completed') tuneSender(v);
  }
}

/* ----- Canvas: idle card + connection test pattern ----- */
function initCanvas() {
  const c = el.pattern, ctx = c.getContext('2d');
  S.canvasTrack = c.captureStream(30).getVideoTracks()[0];
  let frame = 0;
  const draw = () => {
    frame++;
    const W = c.width, H = c.height;
    if (S.mode === 'test') {
      const t = (performance.now() / 1000);
      const left = Math.max(0, Math.ceil((S.testEnd - Date.now()) / 1000));
      const bars = ['#fff', '#ff0', '#0ff', '#0f0', '#f0f', '#f00', '#00f', '#111'];
      bars.forEach((col, i) => { ctx.fillStyle = col; ctx.fillRect((i * W) / 8, 0, W / 8 + 1, H * 0.6); });
      ctx.fillStyle = '#111'; ctx.fillRect(0, H * 0.6, W, H * 0.4);
      const x = ((t * 400) % (W + 200)) - 200;
      ctx.fillStyle = '#7c6cff'; ctx.fillRect(x, H * 0.62, 200, 90);
      const flash = (t % 1) < 0.15;
      ctx.fillStyle = flash ? '#3ecf8e' : '#222';
      ctx.beginPath(); ctx.arc(W - 120, H * 0.8, 50, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#fff'; ctx.font = 'bold 54px system-ui, sans-serif'; ctx.textAlign = 'left';
      ctx.fillText('CONNECTION TEST', 60, H * 0.8);
      ctx.font = '32px ui-monospace, monospace';
      ctx.fillText(`frame ${frame}   ${left}s left   beep = green dot`, 60, H * 0.9);
    } else if (frame % 15 === 0 || frame < 3) {
      ctx.fillStyle = '#0e0f13'; ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = '#e8e9ee'; ctx.textAlign = 'center';
      ctx.font = 'bold 56px system-ui, sans-serif';
      ctx.fillText('🎬 Watch Together', W / 2, H / 2 - 20);
      ctx.fillStyle = '#8b90a0'; ctx.font = '30px system-ui, sans-serif';
      const dots = '.'.repeat((Math.floor(frame / 15) % 3) + 1);
      ctx.fillText('Waiting for the host to pick a movie' + dots, W / 2, H / 2 + 40);
    }
  };
  draw();
  setInterval(draw, 1000 / 30);
}

function startTest() {
  initAudio();
  if (S.mode === 'movie' && !media().paused) media().pause();
  $('#ytBox').classList.add('hidden');
  S.prevMode = S.mode;
  S.mode = 'test';
  S.testEnd = Date.now() + TEST_SECONDS * 1000;
  el.pattern.classList.remove('hidden');
  el.player.classList.add('hidden');
  el.drop.classList.add('hidden');
  el.testBtn.textContent = 'Stop test';
  el.testBtn.classList.add('on');
  // 1 kHz beep, 150ms each second, synchronised with the green dot
  const osc = S.ac.createOscillator(), g = S.ac.createGain();
  osc.frequency.value = 1000; g.gain.value = 0;
  osc.connect(g); g.connect(S.dest);
  const t0 = S.ac.currentTime;
  for (let i = 0; i < TEST_SECONDS + 1; i++) {
    g.gain.setValueAtTime(0.25, t0 + i);
    g.gain.setValueAtTime(0, t0 + i + 0.15);
  }
  osc.start();
  S.osc = osc; S.oscGain = g;
  setVideoTrack(S.canvasTrack);
  el.statsPanel.open = true;
  S.testTimer = setTimeout(stopTest, TEST_SECONDS * 1000);
  sendStatus(); updateWake();
  if (!openViewers().length) toast('Test running. Stats appear once someone joins.', 'warn');
}

function stopTestAudio() {
  clearTimeout(S.testTimer);
  try { S.osc.stop(); S.osc.disconnect(); S.oscGain.disconnect(); } catch { /* ignore */ }
  S.osc = null;
  el.testBtn.textContent = 'Connection test';
  el.testBtn.classList.remove('on');
}

function stopTest() {
  if (S.mode !== 'test') return;
  stopTestAudio();
  if ((el.player.src || S.yt) && S.prevMode === 'movie') {
    S.mode = 'movie';
    el.pattern.classList.add('hidden');
    if (S.yt) $('#ytBox').classList.remove('hidden');
    else { el.player.classList.remove('hidden'); grabMovieTrack(true); }
  } else {
    S.mode = 'idle';
    el.drop.classList.remove('hidden');
    setVideoTrack(S.canvasTrack);
  }
  sendStatus(); updateWake();
  addSys('Connection test finished');
}

/* ----- Movie ----- */
const RISKY_EXT = /\.(mkv|avi|wmv|flv|mov|ts|m2ts)$/i;
function loadFile(file) {
  if (!file.type.startsWith('video/') && !/\.(mp4|m4v|webm|mkv|mov|ogv)$/i.test(file.name)) {
    toast('That doesn’t look like a video file.', 'error');
    return;
  }
  attachPlayerAudio();
  leaveYouTube();
  S.link = null;
  el.player.removeAttribute('crossorigin');
  if (S.mode === 'test') stopTestAudio();
  el.msg.classList.add('hidden');
  if (S.objectUrl) URL.revokeObjectURL(S.objectUrl);
  S.objectUrl = URL.createObjectURL(file); // streams from disk; never loads the whole file into memory
  S.title = file.name.replace(/\.[^.]+$/, '');
  S.mode = 'movie';
  S.audioChecked = false;
  el.player.src = S.objectUrl;
  el.player.classList.remove('hidden');
  el.pattern.classList.add('hidden');
  el.drop.classList.add('hidden');
  el.nowPlaying.textContent = `${file.name} · ${(file.size / 1e9).toFixed(2)} GB`;
  S.file = file;
  S.fileInfo = { id: `${file.name}|${file.size}|${file.lastModified}`, name: file.name, size: file.size, type: file.type || '' };
  if (S.resume) {
    const r = S.resume;
    S.resume = null;
    if (r.file.id === S.fileInfo.id) {
      el.player.addEventListener('loadedmetadata', () => { el.player.currentTime = r.time; }, { once: true });
      toast(`Continuing at ${fmtTime(r.time)}. Press play when ready.`, 'good', 6000);
    }
  }
  send(fileInfoMsg());
  if (RISKY_EXT.test(file.name)) toast('Heads-up: ' + file.name.split('.').pop().toUpperCase() + ' files often fail in browsers. MP4 (H.264 + AAC) is safest.', 'warn', 8000);
  sendStatus();
  checkBattery();
}

/* ----- Shared link: everyone plays the same URL directly (no stream, no TURN) ----- */
function normalizeLink(raw) {
  let u;
  try { u = new URL(raw.trim()); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  const host = u.hostname.replace(/^www\./, '');
  if (/(^|\.)youtube(-nocookie)?\.com$|^youtu\.be$/.test(host)) {
    const id = host === 'youtu.be' ? u.pathname.slice(1) : u.searchParams.get('v') || (u.pathname.match(/\/(?:shorts|embed|live|v)\/([\w-]{11})/) || [])[1];
    return id && /^[\w-]{11}$/.test(id.slice(0, 11)) ? { yt: id.slice(0, 11) } : { error: 'Couldn’t find the video in that YouTube link.' };
  }
  if (/(^|\.)netflix\.com$/.test(host)) return { error: 'Netflix is copy-protected, so it can’t be shared here.' };
  if (host === 'dropbox.com' || host === 'dl.dropbox.com') {
    // Direct file host; supports seeking (range requests)
    u.hostname = 'dl.dropboxusercontent.com';
    u.searchParams.delete('dl'); u.searchParams.delete('raw');
    return { url: u.toString(), name: decodeURIComponent(u.pathname.split('/').pop() || 'Dropbox video') };
  }
  if (host === 'drive.google.com' || host === 'docs.google.com') {
    const id = (u.pathname.match(/\/d\/([\w-]{10,})/) || [])[1] || u.searchParams.get('id');
    if (!id) return { error: 'Couldn’t find the file in that Google Drive link. Use Share → Copy link on the file itself.' };
    return { url: `https://drive.usercontent.google.com/download?id=${id}&export=download&confirm=t`, name: 'Google Drive video', drive: true };
  }
  return { url: u.toString(), name: decodeURIComponent(u.pathname.split('/').pop() || u.hostname) };
}

function loadLink(raw, resumeAt) {
  const n = normalizeLink(raw);
  if (!n) { toast('That isn’t a valid link.', 'error'); return; }
  if (n.error) { toast(n.error, 'error', 8000); return; }
  if (n.yt) { loadYouTube(n.yt, resumeAt); return; }
  leaveYouTube();
  if (S.srcNode) {
    // The player is wired to Web Audio for file streaming; a link without CORS would
    // be silent. Reload into a clean page that opens the link straight away.
    saveHostState({ mode: 'movie', link: raw.trim(), linkName: n.name, time: 0, paused: true });
    S.reloadingForLink = true;
    location.reload();
    return;
  }
  if (S.mode === 'test') stopTestAudio();
  el.msg.classList.add('hidden');
  if (S.objectUrl) { URL.revokeObjectURL(S.objectUrl); S.objectUrl = null; }
  S.file = null;
  S.link = n.url;
  S.title = n.name.replace(/\.[^.]+$/, '');
  S.mode = 'movie';
  S.audioChecked = true; // can't inspect cross-origin audio
  el.player.removeAttribute('crossorigin');
  el.player.src = n.url;
  if (resumeAt) el.player.addEventListener('loadedmetadata', () => { el.player.currentTime = resumeAt; }, { once: true });
  el.player.classList.remove('hidden');
  el.pattern.classList.add('hidden');
  el.drop.classList.add('hidden');
  el.nowPlaying.textContent = `Link: ${n.name}`;
  S.fileInfo = { id: 'link|' + n.url, name: n.name, size: 0, type: '', link: n.url };
  setVideoTrack(S.canvasTrack);
  for (const v of openViewers()) if (v.call) { try { v.call.close(); } catch { /* ignore */ } v.call = null; }
  send(fileInfoMsg());
  sendStatus();
  addSys('Playing a link: everyone streams it directly');
  if (n.drive) toast('Google Drive: the file must be shared as “Anyone with the link”. Very large files may not play; Dropbox is more reliable.', 'warn', 9000);
}

function grabMovieTrack(force) {
  if (S.mode !== 'movie' || S.link) return;
  const p = el.player;
  if (!S.capStream) {
    const cap = p.captureStream || p.mozCaptureStream;
    if (!cap) return;
    S.capStream = cap.call(p);
    S.capStream.addEventListener('addtrack', (e) => {
      if (e.track.kind === 'video' && S.mode === 'movie') setVideoTrack(e.track);
    });
  }
  const vt = S.capStream.getVideoTracks().find((t) => t.readyState === 'live');
  if (vt && (force === true || vt !== S.videoTrack)) setVideoTrack(vt);
  // Detect files whose audio codec the browser can't decode (AC3/DTS etc.)
  if (!S.audioChecked && !p.paused) {
    S.audioChecked = true;
    setTimeout(() => {
      if (S.mode !== 'movie' || p.paused) { S.audioChecked = false; return; }
      const noAudio = (p.webkitAudioDecodedByteCount === 0) || (p.mozHasAudio === false);
      if (noAudio) codecError('The video plays but its audio track can’t be decoded (often AC3 or DTS).', true);
    }, 4000);
  }
}

function codecError(text, soft) {
  if (S.link && !soft) {
    showMsg('Can’t play this link',
      '<p>The browser couldn’t play it. Check that:</p><ul><li>It’s a link to the video file itself (MP4 or WebM), not to a web page.</li>' +
      '<li>Google Drive / Dropbox: the file is shared as “Anyone with the link”.</li><li>Very large Google Drive files often fail; try Dropbox.</li></ul>');
    S.mode = 'idle'; S.link = null; S.fileInfo = null;
    el.drop.classList.remove('hidden');
    el.nowPlaying.textContent = 'No movie loaded';
    send(fileInfoMsg()); sendStatus();
    return;
  }
  showMsg(soft ? 'No audio in this file' : 'Can’t play this file',
    `<p></p><p>Convert it to MP4 with AAC audio (fast, no quality loss for the video):</p>
     <pre>${FFMPEG_HINT}</pre>
     <p class="small muted">If the video isn’t H.264, use <code>-c:v libx264</code> instead of <code>-c:v copy</code>.</p>`);
  el.msg.querySelector('.body p').textContent = text;
  if (!soft) {
    S.mode = 'idle';
    el.drop.classList.remove('hidden');
    el.nowPlaying.textContent = 'No movie loaded';
    S.file = null;
    S.fileInfo = null;
    send(fileInfoMsg());
    setVideoTrack(S.canvasTrack);
    sendStatus();
  }
}

/* ----- Status to viewers ----- */
function hostState() {
  if (S.mode === 'test') return 'test';
  if (S.mode !== 'movie') return 'idle';
  const p = media();
  if (p.ended) return 'ended';
  if (p.seeking || (p.readyState < 3 && !p.paused)) return 'buffering';
  return p.paused ? 'paused' : 'playing';
}
function sourceSize() {
  if (S.yt) return null;
  const p = el.player;
  if (S.mode === 'movie' && p.videoWidth) return { w: p.videoWidth, h: p.videoHeight };
  if (S.mode === 'test') return { w: el.pattern.width, h: el.pattern.height };
  return null;
}
function sendStatus() {
  if (S.role !== 'host') return;
  send({ t: 'status', state: hostState(), by: S.lastActor || 'Host', title: S.mode === 'movie' ? S.title : '', time: media().currentTime || 0, dur: media().duration || 0, src: sourceSize(), resuming: S.resume ? S.resume.file.id : undefined });
  sendSync();
}
// Playback position for viewers watching their own copy
function sendSync() {
  if (S.role !== 'host' || S.mode !== 'movie' || !S.fileInfo) return;
  const st = hostState();
  const msg = { t: 'sync', id: S.fileInfo.id, time: media().currentTime || 0, paused: st !== 'playing' };
  for (const v of openViewers()) if (v.local) connSend(v.conn, msg);
}

/* ----- Wake lock & battery ----- */
async function updateWake() {
  const want = S.mode === 'test' || (S.mode === 'movie' && !media().paused);
  if (want && !S.wakeLock && 'wakeLock' in navigator && document.visibilityState === 'visible') {
    try {
      S.wakeLock = await navigator.wakeLock.request('screen');
      S.wakeLock.addEventListener('release', () => { S.wakeLock = null; });
    } catch (e) { console.warn('wake lock', e); }
  } else if (!want) releaseWake();
}
function releaseWake() {
  if (S.wakeLock) { S.wakeLock.release().catch(() => {}); S.wakeLock = null; }
}
let batteryWarned = false;
async function checkBattery() {
  if (!navigator.getBattery) return;
  try {
    const b = await navigator.getBattery();
    const warn = () => {
      if (!b.charging && !batteryWarned) {
        batteryWarned = true;
        toast('🔋 Your laptop is on battery. Plug it in so it doesn’t sleep or throttle mid-movie.', 'warn', 9000);
      }
      if (b.charging) batteryWarned = false;
    };
    warn();
    b.onchargingchange = warn;
  } catch { /* ignore */ }
}

/* ================= VIEWER ================= */
function startViewer(code) {
  S.role = 'viewer';
  S.code = code;
  S.hostPeer = ID_PREFIX + code;
  showApp('viewer');
  renderMics();
  bindFileUi();
  el.start.classList.remove('hidden');
  showStatus('Connecting to host…');
  setConn('Connecting…', 'warn');
  el.startBtn.onclick = () => {
    S.unlocked = true;
    el.start.classList.add('hidden');
    tryPlayViewer();
    playVoices();
  };

  const peer = makePeer();
  S.peer = peer;
  peer.on('open', () => connectToHost());
  peer.on('call', handleIncomingCall);
  peer.on('disconnected', () => {
    if (peer.destroyed) return;
    setTimeout(() => { if (!peer.destroyed && peer.disconnected) peer.reconnect(); }, 2000);
  });
  peer.on('error', (e) => {
    console.warn('peer error', e.type, e);
    if (e.type === 'peer-unavailable') {
      if (!String(e.message || '').includes(S.hostPeer)) return; // another viewer's voice peer vanished
      S.hostMissingAt = Date.now();
      setConn('Host not online yet, retrying…', 'warn');
      showStatus('Waiting for the host to open the room…');
      scheduleRetry();
    } else peerErrorToast(e);
  });

  S.waitSince = Date.now();
  S.pingTimer = setInterval(() => {
    if (!(S.conn && S.conn.open) && !S.rejected && !S.stuckShown && Date.now() - S.waitSince > STUCK_MS) showStuck();
    if (S.conn && S.conn.open) {
      send({ t: 'ping', ts: Date.now() });
      if (S.lastPong && Date.now() - S.lastPong > PEER_TIMEOUT_MS) {
        S.lastPong = 0;
        const dead = S.conn;
        S.conn = null;
        try { dead.close(); } catch { /* ignore */ }
        onConnLost();
        connectToHost(true);
      }
    }
  }, PING_MS);
  S.statsTimer = setInterval(collectStats, STATS_MS);

  el.player.addEventListener('waiting', () => { if (S.hostState === 'playing') showStatus('Buffering…'); });
  el.player.addEventListener('playing', () => onHostStatus({ state: S.hostState || 'playing' }));
}

function connectToHost(force) {
  if (!S.peer || S.peer.destroyed || S.rejected) return;
  if (S.peer.disconnected) { S.peer.reconnect(); return; }
  if (S.conn && S.conn.open) return;
  // Cross-network ICE can take several seconds: don't kill an attempt still in progress
  if (!force && S.conn && Date.now() - S.connStarted < CONNECT_GRACE_MS) return;
  if (S.conn) { const old = S.conn; S.conn = null; try { old.close(); } catch { /* ignore */ } }
  S.connStarted = Date.now();
  const conn = S.peer.connect(S.hostPeer, { reliable: true, metadata: { clientId: CLIENT_ID, local: !!S.local } });
  if (!conn) return;
  S.conn = conn;
  conn.on('data', (m) => onData(m, conn));
  conn.on('close', () => { if (S.conn === conn) { S.conn = null; onConnLost(); } });
  conn.on('error', (e) => console.warn('data conn error', e));
  // ICE failure here = host found, but no network path between us (needs TURN)
  conn.peerConnection?.addEventListener('iceconnectionstatechange', () => {
    if (conn.peerConnection.iceConnectionState === 'failed' && S.conn === conn && !S.stuckShown) showStuck();
  });
  conn.on('open', () => {
    S.lastPong = Date.now();
    if (S.stuckShown) { S.stuckShown = false; el.msg.classList.add('hidden'); }
    clearInterval(S.retryTimer); S.retryTimer = null;
    setConn('Connected to host', 'good');
    // Fresh connection: rebuild voice calls from scratch
    for (const [p, c] of S.voiceOut) { S.voiceOut.delete(p); try { c.close(); } catch { /* ignore */ } }
    sendMicState();
  });
}

function onConnLost() {
  if (S.rejected) return;
  S.waitSince = Date.now();
  S.stuckShown = false;
  addSys('Connection to host lost, reconnecting…');
  setConn('Reconnecting…', 'warn');
  if (S.local && !media().paused) media().pause(); // wait for the host's position
  showStatus('Reconnecting to host…');
  closeMovieCall();
  scheduleRetry();
}

function closeMovieCall() {
  if (S.movieCall) { try { S.movieCall.close(); } catch { /* ignore */ } }
  S.movieCall = null;
  S.prev = null;
}

function showStuck() {
  S.stuckShown = true;
  const keepTrying = '<p class="small muted">This page keeps retrying in the background.</p>';
  if (S.hostMissingAt && Date.now() - S.hostMissingAt < 10000) {
    setConn('Host not found', 'bad');
    showMsg('Can’t find the room',
      `<p>Nobody is hosting room <b>${S.code}</b> right now.</p>` +
      '<ul><li>Check the host still has the Watch Together page open.</li>' +
      '<li>If the host reloaded or created a new room, ask for the new link.</li></ul>' + keepTrying);
    return;
  }
  setConn('Can’t reach host', 'bad');
  if (activeTurn()) {
    showMsg('Can’t connect, even through the relay',
      '<p>The host is online, but the connection through your TURN relay failed too.</p>' +
      '<ul><li>Check the TURN username and credential in ⚙︎ Settings are correct and not expired.</li>' +
      '<li>Make sure the URLs include a TCP/443 option, e.g. <code>turns:…:443?transport=tcp</code>. Strict networks block everything else.</li>' +
      '<li>Check the relay’s free data allowance isn’t used up.</li></ul>' + keepTrying);
  } else {
    showMsg('Can’t connect to the host',
      '<p>The host is online, but your two networks won’t allow a direct connection. This is common on office, school, hotel or mobile networks.</p>' +
      '<p><b>Fix (needs a free TURN relay):</b></p>' +
      '<ol><li><b>Host:</b> open ⚙︎ Settings, paste the TURN details from a provider (e.g. Metered Open Relay), Save.</li>' +
      '<li><b>Host:</b> click <b>Copy link</b> again and send the new link. It carries the relay settings.</li>' +
      '<li><b>You:</b> open the new link.</li></ol>' + keepTrying);
  }
}

function onRoomFull() {
  S.rejected = true;
  clearInterval(S.retryTimer); S.retryTimer = null;
  closeMovieCall();
  closeAllVoice();
  setConn('Room is full', 'bad');
  showStatus('');
  el.start.classList.add('hidden');
  showMsg('This room is full',
    `<p>Rooms have one host and up to ${MAX_VIEWERS} viewers, and all seats are taken.</p>` +
    '<p>If one of them is your own extra tab or device, close it and try again.</p><p><button class="btn primary" id="retryJoin">Try again</button></p>');
  $('#retryJoin').onclick = () => {
    S.rejected = false;
    el.msg.classList.add('hidden');
    setConn('Connecting…', 'warn');
    connectToHost(true);
    scheduleRetry();
  };
}

function scheduleRetry() {
  if (S.retryTimer || S.rejected) return;
  S.retryTimer = setInterval(() => {
    if (S.conn && S.conn.open) { clearInterval(S.retryTimer); S.retryTimer = null; return; }
    connectToHost();
  }, RETRY_MS);
}

function tryPlayViewer() {
  if (S.local) { // own copy / link: onSync starts it at the right time
    if (S.hostState === 'playing') media().play().catch(() => el.start.classList.remove('hidden'));
    return;
  }
  if (!media().srcObject) return;
  media().play().then(() => el.start.classList.add('hidden')).catch(() => {
    el.start.classList.remove('hidden'); // autoplay blocked: keep the click-to-start overlay
  });
}

// Viewer: ask the host to play/pause; the host applies it for everyone.
let lastRequest = 0;
function requestPlayPause() {
  if (!(S.conn && S.conn.open)) { toast('Not connected to the host', 'warn'); return; }
  if (!['playing', 'paused', 'buffering', 'ended'].includes(S.hostState)) {
    toast('Nothing is playing yet. The host needs to load a movie.', 'warn');
    return;
  }
  if (Date.now() - lastRequest < 400) return; // ignore accidental double presses
  lastRequest = Date.now();
  send({ t: 'control', a: S.hostState === 'playing' || S.hostState === 'buffering' ? 'pause' : 'play' });
}

function requestSeek(msg) {
  if (!(S.conn && S.conn.open)) { toast('Not connected to the host', 'warn'); return; }
  if (!S.hostPos || !S.hostPos.dur || !['playing', 'paused', 'buffering', 'ended'].includes(S.hostState)) {
    toast('Nothing is playing yet. The host needs to load a movie.', 'warn');
    return;
  }
  send({ t: 'control', ...msg });
  // Show the jump right away; the host's next status confirms it
  const cur = viewerTime() ?? 0;
  const t = Math.max(0, Math.min(S.hostPos.dur, msg.a === 'seek' ? msg.time : cur + msg.d));
  S.hostPos = { ...S.hostPos, time: t, at: Date.now() };
  renderTime(t, S.hostPos.dur);
}

function onHostStatus(m) {
  if (S.role !== 'viewer') return;
  S.hostState = m.state;
  S.hostSrc = m.src && m.src.w ? { w: +m.src.w, h: +m.src.h } : null;
  S.hostPos = (m.state === 'idle' || m.state === 'test') ? null
    : { time: +m.time || 0, dur: +m.dur || 0, state: m.state, at: Date.now() };
  if (!S.hostPos) renderTime(0, 0);
  el.playBtn.textContent = m.state === 'playing' || m.state === 'buffering' ? '⏸' : '▶';
  if (m.title !== undefined) document.title = m.title ? `${m.title} · Watch Together` : 'Watch Together';
  if (S.local && m.resuming === S.local.id) { if (!media().paused) media().pause(); showStatus('⏳ Host is reloading the movie…'); return; }
  if (S.local && (m.state === 'test' || m.state === 'idle')) exitLocal('The host left the movie, so you’re back on the stream.');
  if (!el.player.srcObject && !S.local) { showStatus('Connecting to stream…'); return; }
  const by = !m.by || m.by === 'Host' ? 'host' : m.by === S.myName ? 'you' : m.by;
  const map = {
    idle: '', // the stream itself shows a "waiting" card
    paused: `⏸ Paused by ${by}`,
    buffering: '⏳ Buffering…',
    ended: 'The end 🎬',
    playing: '',
    test: '',
  };
  showStatus(map[m.state] ?? '');
}

/* ================= YouTube: everyone embeds the same video, host keeps time ================= */
let ytApi = null;
function loadYtApi() {
  if (ytApi) return ytApi;
  ytApi = new Promise((res, rej) => {
    if (window.YT && window.YT.Player) { res(); return; }
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => { if (prev) prev(); res(); };
    const sc = document.createElement('script');
    sc.src = 'https://www.youtube.com/iframe_api';
    sc.onerror = () => { ytApi = null; rej(new Error('Couldn’t load YouTube. Check your connection or ad blocker.')); };
    document.head.appendChild(sc);
  });
  return ytApi;
}
const ytState = () => (S.ytReady && S.ytPlayer && S.ytPlayer.getPlayerState ? S.ytPlayer.getPlayerState() : -1);
function ytActive() { return !!(S.ytReady && S.ytPlayer && (S.role === 'host' ? S.yt : S.local && S.local.yt)); }
// The same shape as a <video> element, so sync and controls work unchanged
const ytMedia = {
  get currentTime() { return S.ytPlayer.getCurrentTime() || 0; },
  set currentTime(t) { S.ytPlayer.seekTo(Math.max(0, t), true); S.ytSeekAt = Date.now(); },
  get duration() { return S.ytPlayer.getDuration() || NaN; },
  get paused() { const st = ytState(); return st !== 1 && st !== 3; },
  get ended() { return ytState() === 0; },
  seeking: false,
  get readyState() { return ytState() === 3 ? 2 : 4; },
  play() { S.ytPlayer.playVideo(); return Promise.resolve(); },
  pause() { S.ytPlayer.pauseVideo(); },
  playbackRate: 1, videoWidth: 0, videoHeight: 0,
};
function media() { return ytActive() ? ytMedia : el.player; }

async function mountYt(id, startAt) {
  await loadYtApi();
  unmountYt();
  el.player.pause();
  el.player.classList.add('hidden');
  el.pattern.classList.add('hidden');
  const box = $('#ytBox');
  box.innerHTML = '<div id="ytFrame"></div>';
  box.classList.remove('hidden');
  $('#ytShield').classList.remove('hidden');
  await new Promise((res) => {
    S.ytPlayer = new YT.Player('ytFrame', {
      videoId: id, width: '100%', height: '100%',
      playerVars: { controls: 0, disablekb: 1, rel: 0, playsinline: 1, iv_load_policy: 3, fs: 0, start: Math.floor(startAt || 0) },
      events: {
        onReady: () => { S.ytReady = true; applyVolume(); res(); },
        onStateChange: onYtState,
        onError: onYtError,
      },
    });
  });
}
function unmountYt() {
  if (S.ytPlayer) { try { S.ytPlayer.destroy(); } catch { /* ignore */ } }
  S.ytPlayer = null; S.ytReady = false;
  $('#ytBox').innerHTML = '';
  $('#ytBox').classList.add('hidden');
  $('#ytShield').classList.add('hidden');
  el.player.classList.remove('hidden');
}
function onYtState(e) {
  const playing = e.data === 1 || e.data === 3;
  if (S.role === 'host') {
    el.playBtn.textContent = playing ? '⏸' : '▶';
    sendStatus(); updateWake();
  } else if (playing) {
    el.start.classList.add('hidden');
  }
}
function onYtError(e) {
  const why = { 2: 'That YouTube link looks broken.', 5: 'YouTube couldn’t play this video in the browser.', 100: 'The video was removed or is private.', 101: 'The owner doesn’t allow this video to be played on other sites.', 150: 'The owner doesn’t allow this video to be played on other sites.' }[e.data] || 'YouTube couldn’t play this video.';
  if (S.role === 'host') {
    showMsg('Can’t play this YouTube video', `<p>${why}</p><p class="small muted">Many movies and music videos block embedding. Try another video.</p>`);
    leaveYouTube(true);
  } else {
    showMsg('Can’t play the YouTube video', `<p>${why}</p>`);
  }
}
// Viewer: start playback, and ask for a click if the browser blocks autoplay
function ytWantPlay(target) {
  ytMedia.currentTime = target;
  S.ytPlayer.playVideo();
  clearTimeout(S.ytPlayCheck);
  S.ytPlayCheck = setTimeout(() => { if (ytActive() && ytMedia.paused && S.hostState === 'playing') el.start.classList.remove('hidden'); }, 2500);
}

// Host
async function loadYouTube(id, resumeAt) {
  if (S.mode === 'test') stopTestAudio();
  el.msg.classList.add('hidden');
  el.player.pause();
  el.player.removeAttribute('src'); el.player.load();
  if (S.objectUrl) { URL.revokeObjectURL(S.objectUrl); S.objectUrl = null; }
  S.file = null; S.link = null; S.resume = null;
  S.yt = id;
  S.mode = 'movie';
  S.title = 'YouTube video';
  el.drop.classList.add('hidden');
  el.nowPlaying.textContent = 'YouTube: loading…';
  S.fileInfo = { id: 'yt|' + id, name: 'YouTube video', size: 0, type: '', yt: id };
  setVideoTrack(S.canvasTrack);
  for (const v of openViewers()) if (v.call) { try { v.call.close(); } catch { /* ignore */ } v.call = null; }
  send(fileInfoMsg());
  try { await mountYt(id, resumeAt); } catch (e) { toast(e.message, 'error', 8000); leaveYouTube(true); return; }
  if (S.yt !== id) return;
  const title = S.ytPlayer.getVideoData && S.ytPlayer.getVideoData().title;
  if (title) { S.title = title; S.fileInfo.name = title; send(fileInfoMsg()); }
  el.nowPlaying.textContent = `YouTube: ${S.fileInfo.name}`;
  sendStatus();
  addSys('Playing YouTube: everyone watches it on YouTube directly');
}
function leaveYouTube(toIdle) {
  if (!S.yt && !S.ytPlayer) return;
  S.yt = null;
  unmountYt();
  if (toIdle) {
    S.mode = 'idle'; S.fileInfo = null;
    el.drop.classList.remove('hidden');
    el.nowPlaying.textContent = 'No movie loaded';
    send(fileInfoMsg()); sendStatus();
  }
}
setInterval(() => {
  if (S.role === 'host' && S.yt && ytActive() && S.mode === 'movie') renderTime(ytMedia.currentTime, ytMedia.duration || 0);
}, 250);

// Viewer
async function enterYouTube() {
  const info = S.fileInfo;
  if (!info || !info.yt) return;
  closeMovieCall();
  el.player.srcObject = null;
  S.local = { id: info.id, yt: info.yt };
  send({ t: 'localmode', on: true });
  renderFilePanel();
  try { await mountYt(info.yt, viewerTime() || 0); } catch (e) { toast(e.message, 'error', 8000); return; }
  if (!(S.local && S.local.id === info.id)) { unmountYt(); return; }
  if (!S.unlocked) el.start.classList.remove('hidden');
  addSys('The host is playing a YouTube video: watching it on YouTube directly');
}

/* ================= Movie file: download (original bytes) & watch own copy ================= */
// Download: the host sends the original file over a dedicated peer-to-peer data
// channel, in 64 KB pieces, with flow control. Chrome/Edge write straight to disk.
// Own copy: each viewer plays their own file at original quality; the host sends
// its position and the viewer corrects drift (small speed nudges, seeks if far off).
const CHUNK = 64 * 1024;
const READ_SIZE = 4 * 1024 * 1024;
const MAX_BUFFERED = 8 * 1024 * 1024;
const MEMORY_DL_LIMIT = 1024 * 1024 * 1024; // browsers without disk streaming: 1 GB max
const fx = {
  panel: $('#filePanel'), info: $('#fileInfo'), dlBtn: $('#dlBtn'), localBtn: $('#localBtn'),
  localInput: $('#localInput'), prog: $('#dlProgress'), bar: $('#dlBar'), text: $('#dlText'),
  cancel: $('#dlCancel'), state: $('#localState'), uploads: $('#uploads'),
};
const fmtBytes = (b) => (b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : b >= 1e6 ? (b / 1e6).toFixed(0) + ' MB' : Math.round(b / 1e3) + ' KB');
const fmtDur = (s) => (!isFinite(s) ? '…' : s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m` : s >= 60 ? `${Math.round(s / 60)} min` : `${Math.round(s)} s`);

/* ----- Host side ----- */
S.uploads = new Map(); // viewerId -> { v, conn, sent, size, rate, lastBytes, lastT }

function fileInfoMsg() {
  if (S.fileInfo) return { t: 'fileinfo', ...S.fileInfo };
  return S.resume ? { t: 'fileinfo', none: true, resuming: S.resume.file.id } : { t: 'fileinfo', none: true };
}

function onFileConnection(conn) {
  const md = conn.metadata || {};
  const v = S.viewers.get(md.clientId);
  if (!v) { conn.on('open', () => conn.close()); return; }
  stopUpload(v.id);
  conn.on('open', () => {
    const dc = conn.dataChannel;
    if (S.resume && md.fileId === S.resume.file.id) { conn.close(); return; } // viewer retries
    if (!S.file || !S.fileInfo || md.fileId !== S.fileInfo.id) {
      try { dc.send(JSON.stringify({ err: 'changed' })); } catch { /* ignore */ }
      setTimeout(() => conn.close(), 500);
      return;
    }
    pumpFile(conn, v, Math.max(0, Math.min(Number(md.offset) || 0, S.file.size)));
  });
  conn.on('close', () => { const u = S.uploads.get(v.id); if (u && u.conn === conn) { S.uploads.delete(v.id); renderUploads(); } });
  conn.on('error', (e) => console.warn('file conn error', v.name, e));
}

async function pumpFile(conn, v, offset) {
  const file = S.file;
  const dc = conn.dataChannel;
  dc.bufferedAmountLowThreshold = 1024 * 1024;
  const u = { v, conn, sent: offset, size: file.size, rate: 0, lastBytes: offset, lastT: Date.now() };
  S.uploads.set(v.id, u);
  if (offset === 0) addSys(`${v.name} started downloading the movie`);
  renderUploads();
  const alive = () => S.uploads.get(v.id) === u && dc.readyState === 'open' && S.file === file;
  const drain = () => new Promise((resolve) => {
    const done = () => { dc.removeEventListener('bufferedamountlow', done); clearTimeout(t); resolve(); };
    const t = setTimeout(done, 1000);
    dc.addEventListener('bufferedamountlow', done);
  });
  let pos = offset;
  try {
    while (pos < file.size && alive()) {
      const buf = await file.slice(pos, Math.min(pos + READ_SIZE, file.size)).arrayBuffer();
      for (let o = 0; o < buf.byteLength; o += CHUNK) {
        while (dc.bufferedAmount > MAX_BUFFERED && alive()) await drain();
        if (!alive()) break;
        const len = Math.min(CHUNK, buf.byteLength - o);
        dc.send(new Uint8Array(buf, o, len));
        pos += len;
        u.sent = pos;
      }
    }
  } catch (e) {
    console.warn('upload stopped', v.name, e);
  }
  if (S.file !== file && dc.readyState === 'open') {
    try { dc.send(JSON.stringify({ err: 'changed' })); } catch { /* ignore */ }
  }
  if (pos >= file.size) addSys(`${v.name} finished downloading`);
  // The viewer closes the channel once everything has arrived.
}

function stopUpload(viewerId) {
  const u = S.uploads.get(viewerId);
  if (!u) return;
  S.uploads.delete(viewerId);
  try { u.conn.close(); } catch { /* ignore */ }
  renderUploads();
}

function renderUploads() {
  if (!fx.uploads) return;
  const now = Date.now();
  const parts = [];
  for (const u of S.uploads.values()) {
    const dt = (now - u.lastT) / 1000;
    if (dt >= 1) { u.rate = (u.sent - u.lastBytes) / dt; u.lastBytes = u.sent; u.lastT = now; }
    const pct = Math.floor((u.sent / u.size) * 100);
    parts.push(`${u.v.name} ${pct}%${u.rate ? ` · ${fmtBytes(u.rate)}/s` : ''}`);
  }
  fx.uploads.textContent = parts.length ? 'Sending file: ' + parts.join(', ') : '';
}

/* ----- Viewer side: download ----- */
S.dl = null; // { info, writer, handle, chunks, received, pending, pendingBytes, chain, conn, done, file, cancelled }

function onFileInfo(m) {
  const prev = S.fileInfo;
  // Host reloaded and is waiting for the file again: keep everything as it is
  if (m.none && m.resuming && prev && prev.id === m.resuming) { S.hostResuming = true; renderFilePanel(); return; }
  S.hostResuming = false;
  S.fileInfo = m.none ? null : { id: m.id, name: m.name, size: m.size, type: m.type, link: m.link || null, yt: m.yt || null };
  if (prev && (!S.fileInfo || prev.id !== S.fileInfo.id)) {
    if (S.dl && !S.dl.done) { cancelDownload(); toast('The host changed the movie, so the download stopped.', 'warn'); }
    if (S.local) exitLocal(S.fileInfo && (S.fileInfo.link || S.fileInfo.yt) ? null : 'The host loaded a different movie, so you’re back on the stream.');
  }
  const fresh = S.fileInfo && !(S.local && S.local.id === S.fileInfo.id);
  if (fresh && S.fileInfo.link) enterLink();
  else if (fresh && S.fileInfo.yt) enterYouTube();
  renderFilePanel();
}

// Host shared a link: play it directly, synced like an own copy
function enterLink() {
  const info = S.fileInfo;
  if (!info || !info.link) return;
  closeMovieCall();
  S.local = { url: info.link, id: info.id, link: true };
  const p = el.player;
  p.srcObject = null;
  p.src = info.link;
  applyVolume();
  send({ t: 'localmode', on: true });
  p.addEventListener('error', onLocalError, { once: true });
  if (!S.unlocked) el.start.classList.remove('hidden');
  addSys('The host shared a link: playing it directly at full quality');
}

function renderFilePanel() {
  if (S.role !== 'viewer') return;
  const info = S.fileInfo;
  const isLink = !!(info && (info.link || info.yt));
  fx.dlBtn.classList.toggle('hidden', isLink);
  fx.localBtn.classList.toggle('hidden', isLink);
  if (isLink) {
    fx.info.textContent = info.yt ? `YouTube: ${info.name}` : `Link: ${info.name}`;
    fx.prog.classList.add('hidden');
    fx.state.classList.toggle('hidden', !S.local);
    fx.state.textContent = info.yt ? 'Watching on YouTube, synced to the host.' : 'Playing the host’s link directly at full quality, synced to the host.';
    return;
  }
  const dl = S.dl && S.dl.info && info && S.dl.info.id === info.id ? S.dl : null;
  fx.info.textContent = info ? `${info.name} · ${fmtBytes(info.size)}` : 'The host hasn’t loaded a movie yet';
  fx.dlBtn.disabled = !info || !!(dl && !dl.done);
  fx.dlBtn.textContent = dl && dl.done ? '✓ Downloaded' : dl ? '⬇ Downloading…' : '⬇ Download original';
  if (dl && dl.done) fx.dlBtn.disabled = true;
  fx.localBtn.disabled = !info && !S.local;
  fx.localBtn.textContent = S.local ? '📡 Back to stream' : dl && dl.done && dl.file ? '▶ Watch downloaded copy' : '▶ Watch my copy';
  fx.prog.classList.toggle('hidden', !(dl && !dl.done));
  fx.state.classList.toggle('hidden', !S.local);
  if (S.local) fx.state.textContent = `Playing your own copy at original quality, synced to the host.`;
  if (S.hostResuming) fx.info.textContent += ' · host is reconnecting';
}

async function startDownload() {
  const info = S.fileInfo;
  if (!info || (S.dl && S.dl.info.id === info.id && !S.dl.cancelled)) return;
  if (!(S.conn && S.conn.open)) { toast('Not connected to the host', 'warn'); return; }
  if (S.lastStats && S.lastStats.relay &&
      !confirm(`You’re connected through the TURN relay. Downloading would send ${fmtBytes(info.size)} through it, which may use up your relay allowance. Continue?`)) return;
  const dl = { info, received: 0, pending: [], pendingBytes: 0, chain: Promise.resolve(), started: Date.now(), rate: 0, lastBytes: 0, lastT: Date.now() };
  if (window.showSaveFilePicker) {
    try {
      dl.handle = await window.showSaveFilePicker({ suggestedName: info.name });
      dl.writer = await dl.handle.createWritable();
    } catch (e) {
      if (e && e.name !== 'AbortError') toast('Couldn’t open the file for saving: ' + e.message, 'error');
      return;
    }
  } else if (info.size <= MEMORY_DL_LIMIT) {
    dl.chunks = [];
  } else {
    showMsg('Download needs Chrome or Edge',
      `<p>This movie is ${fmtBytes(info.size)}. Only Chrome and Edge on a computer can save a file that big as it arrives. This browser would have to hold all of it in memory.</p>` +
      '<p>Open this room link in Chrome or Edge to download, or keep watching the stream here.</p>');
    return;
  }
  S.dl = dl;
  addSys('Download started. Keep this tab open until it finishes.');
  openFileConn();
  renderFilePanel();
}

function openFileConn() {
  const dl = S.dl;
  if (!dl || dl.done || dl.cancelled) return;
  if (dl.conn) { const old = dl.conn; dl.conn = null; try { old.close(); } catch { /* ignore */ } }
  const conn = S.peer.connect(S.hostPeer, {
    reliable: true, serialization: 'raw',
    metadata: { kind: 'file', clientId: CLIENT_ID, fileId: dl.info.id, offset: dl.received },
  });
  if (!conn) return;
  dl.conn = conn;
  dl.connAt = Date.now();
  conn.on('data', (d) => onFileData(dl, d));
  conn.on('close', () => {
    if (dl.conn !== conn) return;
    dl.conn = null;
    if (!dl.done && !dl.cancelled) dl.retryAt = Date.now() + RETRY_MS; // resume from where it stopped
  });
  conn.on('error', (e) => console.warn('file conn error', e));
}

function onFileData(dl, d) {
  if (dl !== S.dl || dl.cancelled || dl.done) return;
  if (typeof d === 'string') {
    let m = {};
    try { m = JSON.parse(d); } catch { /* ignore */ }
    if (m.err === 'changed') { cancelDownload(); toast('The host’s movie changed, so the download stopped.', 'warn'); }
    return;
  }
  const u8 = d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
  dl.received += u8.byteLength;
  if (dl.chunks) dl.chunks.push(u8);
  else {
    dl.pending.push(u8);
    dl.pendingBytes += u8.byteLength;
    if (dl.pendingBytes >= READ_SIZE) flushDl(dl);
  }
  if (dl.received >= dl.info.size) finishDownload(dl);
}

function flushDl(dl) {
  if (!dl.writer || !dl.pending.length) return dl.chain;
  const blob = new Blob(dl.pending);
  dl.pending = [];
  dl.pendingBytes = 0;
  dl.chain = dl.chain.then(() => dl.writer.write(blob)).catch((e) => {
    if (!dl.cancelled) { toast('Writing to disk failed: ' + e.message, 'error'); cancelDownload(); }
  });
  return dl.chain;
}

async function finishDownload(dl) {
  dl.done = true;
  try {
    if (dl.writer) {
      await flushDl(dl);
      await dl.writer.close();
      dl.file = await dl.handle.getFile();
    } else {
      const blob = new Blob(dl.chunks, { type: dl.info.type || 'video/mp4' });
      dl.chunks = null;
      dl.file = new File([blob], dl.info.name, { type: blob.type });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(dl.file);
      a.download = dl.info.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    }
    toast('Download complete ✓ You can now watch your own copy.', 'good', 8000);
    addSys(`Downloaded ${dl.info.name}`);
  } catch (e) {
    toast('Couldn’t finish saving the file: ' + e.message, 'error');
  }
  if (dl.conn) { try { dl.conn.close(); } catch { /* ignore */ } }
  renderFilePanel();
}

function cancelDownload() {
  const dl = S.dl;
  if (!dl) return;
  dl.cancelled = true;
  if (dl.conn) { try { dl.conn.close(); } catch { /* ignore */ } }
  if (dl.writer) dl.writer.abort().catch(() => {});
  S.dl = null;
  renderFilePanel();
}

function tickDownload() {
  const dl = S.dl;
  if (!dl || dl.done || dl.cancelled) return;
  const now = Date.now();
  const dt = (now - dl.lastT) / 1000;
  if (dt >= 1) {
    const r = (dl.received - dl.lastBytes) / dt;
    dl.rate = dl.rate ? dl.rate * 0.7 + r * 0.3 : r;
    dl.lastBytes = dl.received; dl.lastT = now;
  }
  const pct = (dl.received / dl.info.size) * 100;
  fx.bar.style.width = pct.toFixed(1) + '%';
  const eta = dl.rate > 0 ? (dl.info.size - dl.received) / dl.rate : Infinity;
  fx.text.textContent = dl.conn
    ? `${pct.toFixed(1)}% · ${fmtBytes(dl.received)} of ${fmtBytes(dl.info.size)} · ${dl.rate ? fmtBytes(dl.rate) + '/s' : 'starting…'} · ${fmtDur(eta)} left`
    : `${pct.toFixed(1)}% · paused, reconnecting…`;
  // Resume after a drop, once the main connection to the host is back
  if (!dl.conn && S.conn && S.conn.open && now >= (dl.retryAt || 0)) openFileConn();
  // Channel opened but nothing arriving for a long time: reopen it
  if (dl.conn && !dl.conn.open && now - dl.connAt > CONNECT_GRACE_MS * 2) openFileConn();
}

/* ----- Viewer side: watch own copy, synced ----- */
async function enterLocal(file) {
  const info = S.fileInfo;
  if (!info || !file || info.link) return;
  if (file.size !== info.size &&
      !confirm(`This file (${fmtBytes(file.size)}) isn’t the same size as the host’s (${fmtBytes(info.size)}), so it may be a different version and drift out of sync. Use it anyway?`)) return;
  closeMovieCall();
  S.local = { file, url: URL.createObjectURL(file), id: info.id };
  const p = el.player;
  p.srcObject = null;
  p.src = S.local.url;
  applyVolume();
  S.unlocked = true;
  el.start.classList.add('hidden');
  send({ t: 'localmode', on: true });
  addSys('Watching your own copy at original quality');
  p.addEventListener('error', onLocalError, { once: true });
  renderFilePanel();
}

function onLocalError() {
  if (!S.local) return;
  if (S.local.link) {
    exitLocal();
    showMsg('Can’t play the shared link', '<p>Your browser couldn’t load the host’s link. Ask the host to check it’s shared as “Anyone with the link”, or to try Dropbox.</p><p><button class="btn primary" id="retryLink">Try again</button></p>');
    $('#retryLink').onclick = () => { el.msg.classList.add('hidden'); enterLink(); };
    return;
  }
  exitLocal('This browser can’t play that file, so you’re back on the stream.');
}

function exitLocal(reason) {
  if (!S.local) return;
  if (S.local.yt) {
    unmountYt();
    S.local = null;
    send({ t: 'localmode', on: false });
    if (reason) toast(reason, 'warn', 6000);
    renderFilePanel();
    return;
  }
  const p = el.player;
  p.removeEventListener('error', onLocalError);
  p.pause();
  p.playbackRate = 1;
  p.removeAttribute('src');
  p.load();
  if (!S.local.link) URL.revokeObjectURL(S.local.url);
  S.local = null;
  send({ t: 'localmode', on: false }); // host starts streaming to us again
  if (reason) toast(reason, 'warn', 6000);
  renderFilePanel();
}

function onSync(m) {
  const p = media();
  if (!S.local || m.id !== S.local.id || p.readyState < 1) return;
  const lat = Math.min(S.dataRtt || 100, 1000) / 2000; // one-way delay estimate, seconds
  if (m.paused) {
    if (!p.paused) p.pause();
    p.playbackRate = 1;
    if (Math.abs(p.currentTime - m.time) > 0.3) p.currentTime = m.time;
    return;
  }
  const target = m.time + lat;
  if (p.paused) {
    if (p === ytMedia) { ytWantPlay(target); return; }
    p.currentTime = target + 0.05;
    p.play().catch(() => el.start.classList.remove('hidden'));
    return;
  }
  const drift = p.currentTime - target;
  const a = Math.abs(drift);
  if (p === ytMedia) {
    if (a > 1 && Date.now() - (S.ytSeekAt || 0) > 3000) p.currentTime = target + 0.3;
    S.lastDrift = drift;
    return;
  }
  // Far off: jump. Close: nudge speed by 3–6% (pitch is preserved, barely noticeable).
  if (a > 1.5) { p.currentTime = target + 0.1; p.playbackRate = 1; }
  else if (a > 0.5) p.playbackRate = drift > 0 ? 0.94 : 1.06;
  else if (a > 0.06) p.playbackRate = drift > 0 ? 0.97 : 1.03;
  else p.playbackRate = 1;
  S.lastDrift = drift;
}

function renderLocalStats() {
  if (S.local && S.local.yt) {
    el.sType.textContent = 'YouTube';
    el.sRtt.textContent = S.dataRtt ? Math.round(S.dataRtt) + ' ms' : '—';
    el.sRate.textContent = 'YouTube';
    el.sRes.textContent = '—';
    el.sFps.textContent = '—';
    el.sLoss.textContent = S.lastDrift != null ? `sync ${Math.round(S.lastDrift * 1000)} ms` : '—';
    renderRes(null, null);
    el.badge.className = 'badge good';
    el.badge.textContent = 'YouTube';
    el.badge.title = 'Watching on YouTube directly, synced to the host';
    return;
  }
  const p = el.player;
  el.sType.textContent = S.local && S.local.link ? 'Direct from link' : 'Your own copy';
  el.sRtt.textContent = S.dataRtt ? Math.round(S.dataRtt) + ' ms' : '—';
  el.sRate.textContent = 'original';
  el.sRes.textContent = p.videoWidth ? `${p.videoWidth}×${p.videoHeight}` : '—';
  renderRes(p.videoWidth ? { w: p.videoWidth, h: p.videoHeight } : null, S.hostSrc);
  el.sFps.textContent = '—';
  el.sLoss.textContent = S.lastDrift != null ? `sync ${Math.round(S.lastDrift * 1000)} ms` : '—';
  el.badge.className = 'badge good';
  el.badge.textContent = 'Original';
  el.badge.title = S.local && S.local.link ? 'Playing the host’s link directly at full quality' : 'Playing your own copy at original quality, synced to the host';
}

function bindFileUi() {
  fx.dlBtn.onclick = startDownload;
  fx.cancel.onclick = () => { if (confirm('Stop the download? The part already saved will be discarded.')) cancelDownload(); };
  fx.localBtn.onclick = () => {
    if (S.local) { exitLocal(); return; }
    if (S.dl && S.dl.done && S.dl.file && S.fileInfo && S.dl.info.id === S.fileInfo.id) { enterLocal(S.dl.file); return; }
    fx.localInput.click();
  };
  fx.localInput.onchange = () => {
    const f = fx.localInput.files[0];
    fx.localInput.value = '';
    if (f) enterLocal(f);
  };
  setInterval(tickDownload, 500);
  window.addEventListener('beforeunload', (e) => {
    if (S.dl && !S.dl.done && !S.dl.cancelled) { e.preventDefault(); e.returnValue = ''; }
  });
  renderFilePanel();
}

boot();
