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
  playBtn: $('#playBtn'), time: $('#time'), seek: $('#seek'), muteBtn: $('#muteBtn'), vol: $('#vol'), fsBtn: $('#fsBtn'),
  nowPlaying: $('#nowPlaying'), fileInput: $('#fileInput'), fileInput2: $('#fileInput2'),
  testBtn: $('#testBtn'), testBtn2: $('#testBtn2'),
  micBtn: $('#micBtn'), micMuteBtn: $('#micMuteBtn'), peerMic: $('#peerMic'),
  statsPanel: $('#statsPanel'), sWho: $('#sWho'), sType: $('#sType'), sRtt: $('#sRtt'), sRate: $('#sRate'),
  sRes: $('#sRes'), sFps: $('#sFps'), sLoss: $('#sLoss'),
  chatLog: $('#chatLog'), chatForm: $('#chatForm'), chatInput: $('#chatInput'), reactBar: $('#reactBar'),
  settings: $('#settings'), settingsForm: $('#settingsForm'), turnUrls: $('#turnUrls'), turnUser: $('#turnUser'), turnCred: $('#turnCred'),
  turnSource: $('#turnSource'), toasts: $('#toasts'),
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

function onData(m, conn, v) {
  if (!m || typeof m !== 'object') return;
  const host = S.role === 'host';
  switch (m.t) {
    case 'ping':
      connSend(conn, { t: 'pong', ts: m.ts });
      if (v) v.seen = Date.now();
      break;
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
    closeMovieCall();
    S.movieCall = call;
    call.answer();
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
  }
  if (s.rtt == null && remIn && remIn.roundTripTime != null) s.rtt = remIn.roundTripTime * 1000;
  if (s.rtt == null && S.role === 'viewer' && S.dataRtt) s.rtt = S.dataRtt;

  const rtp = S.role === 'host' ? out : inb;
  if (rtp) {
    s.w = rtp.frameWidth; s.h = rtp.frameHeight; s.fps = rtp.framesPerSecond;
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
    const s = await readStats(S.movieCall && S.movieCall.peerConnection, S);
    renderStats(s, s ? statsLine(s) : 'No stream yet');
    return;
  }
  const rows = [];
  for (const v of openViewers()) {
    const s = await readStats(v.call && v.call.peerConnection, v);
    if (s) rows.push({ v, s, q: quality(s) });
  }
  if (!rows.length) { renderStats(null, 'No viewers yet'); return; }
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
  const active = S.role === 'host' ? (S.mode === 'test' || (S.mode === 'movie' && !el.player.paused)) : S.hostState === 'playing' || S.hostState === 'test';
  const loss = s.loss || 0, rtt = s.rtt, fps = s.fps;
  if (rtt > 400 || loss > 8 || (active && fps != null && fps < 10)) return 'poor';
  if (rtt > 150 || loss > 2 || (active && fps != null && fps < 20)) return 'ok';
  return 'good';
}

function renderStats(s, tip, who) {
  const dash = '—';
  el.sWho.textContent = who || dash;
  el.sType.textContent = s && s.relay != null ? (s.relay ? 'Relay (TURN)' : 'Direct') : dash;
  el.sRtt.textContent = s && s.rtt != null ? Math.round(s.rtt) + ' ms' : dash;
  el.sRate.textContent = s && s.kbps != null ? fmtRate(s.kbps) : dash;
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
  if (S.role === 'host') { if (S.localGain) S.localGain.gain.value = v; }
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
el.stage.addEventListener('mousemove', () => {
  el.stage.classList.add('show-controls');
  clearTimeout(ctlTimer);
  ctlTimer = setTimeout(() => el.stage.classList.remove('show-controls'), 2500);
});
// Single click = play/pause (anyone), double click = fullscreen. Delay the single
// click so a double click doesn't also toggle playback twice.
let clickTimer;
el.player.addEventListener('click', () => {
  clearTimeout(clickTimer);
  clickTimer = setTimeout(playPause, 250);
});
el.player.addEventListener('dblclick', () => { clearTimeout(clickTimer); toggleFs(); });
el.playBtn.onclick = playPause;
function playPause() {
  if (S.role === 'host') togglePlay();
  else requestPlayPause();
}
document.addEventListener('keydown', (e) => {
  if (e.target.closest?.('input, textarea, dialog, select')) return;
  if (e.key === 'f' || e.key === 'F') toggleFs();
  else if (e.key === 'm' || e.key === 'M') el.muteBtn.click();
  else if (e.key === ' ' || e.key === 'k' || e.key === 'K') { e.preventDefault(); playPause(); }
  else if (S.role === 'host' && e.key === 'ArrowRight') seekBy(10);
  else if (S.role === 'host' && e.key === 'ArrowLeft') seekBy(-10);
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
    const now = Date.now();
    for (const v of [...S.viewers.values()]) {
      const stale = v.conn && v.conn.open ? now - v.seen > PEER_TIMEOUT_MS * 1.5 : now - v.joinedAt > CONNECT_GRACE_MS * 3;
      if (stale) removeViewer(v, 'timed out');
    }
  }, PING_MS);
  S.statsTimer = setInterval(collectStats, STATS_MS);
  addSys(`Room created. Share the link with up to ${MAX_VIEWERS} friends.`);
}

function openHostPeer() {
  const peer = makePeer(ID_PREFIX + S.code);
  S.peer = peer;
  setConn('Connecting to signaling…', 'warn');
  peer.on('open', updateHostConn);
  peer.on('connection', onViewerConnection);
  peer.on('call', handleIncomingCall);
  peer.on('disconnected', () => {
    if (peer.destroyed) return;
    setConn('Signaling lost, reconnecting…', 'warn');
    setTimeout(() => { if (!peer.destroyed && peer.disconnected) peer.reconnect(); }, 2000);
  });
  peer.on('error', (e) => {
    console.warn('peer error', e.type, e);
    if (e.type === 'unavailable-id') {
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
    callViewer(v);
    sendStatus();
    // Bring the newcomer up to date on who has a mic on
    connSend(conn, { t: 'mic', from: 'Host', ...micState() });
    for (const [name, st] of S.mics) if (name !== v.name) connSend(conn, { t: 'mic', from: name, ...st });
    sendRoster();
    syncVoice();
    retuneAll();
    updateHostConn();
    if (openViewers().length >= 2) {
      const n = openViewers().length;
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
  if (!n) setConn('Waiting for viewers…', 'warn');
  else setConn(`${n}/${MAX_VIEWERS} viewer${n > 1 ? 's' : ''} connected`, 'good');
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

  let seeking = false;
  el.seek.addEventListener('input', () => {
    seeking = true;
    if (el.player.duration) el.time.textContent = `${fmtTime((el.seek.value / 1000) * el.player.duration)} / ${fmtTime(el.player.duration)}`;
  });
  el.seek.addEventListener('change', () => {
    if (el.player.duration) el.player.currentTime = (el.seek.value / 1000) * el.player.duration;
    seeking = false;
  });
  el.player.addEventListener('timeupdate', () => {
    if (S.mode !== 'movie' || seeking) return;
    const d = el.player.duration || 0;
    el.seek.value = d ? (el.player.currentTime / d) * 1000 : 0;
    el.time.textContent = `${fmtTime(el.player.currentTime)} / ${fmtTime(d)}`;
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
  applyPlayPause(el.player.paused ? 'play' : 'pause', 'Host');
}

// Apply a play/pause from the host or a viewer, and tell everyone who did it.
function applyPlayPause(action, who, fromViewer) {
  if (S.mode !== 'movie') return;
  const p = el.player;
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
  if (S.mode !== 'movie' || !el.player.duration) return;
  el.player.currentTime = Math.max(0, Math.min(el.player.duration, el.player.currentTime + d));
}

/* ----- Audio graph: host local volume independent of what viewers hear ----- */
function initAudio() {
  if (S.ac) { resumeAudio(); return; }
  const AC = window.AudioContext || window.webkitAudioContext;
  const ac = new AC();
  const src = ac.createMediaElementSource(el.player);
  const dest = ac.createMediaStreamDestination();
  const local = ac.createGain();
  src.connect(dest);           // full volume to viewers
  src.connect(local);          // host's own volume
  local.connect(ac.destination);
  S.ac = ac; S.dest = dest; S.localGain = local;
  applyVolume();
  resumeAudio();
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
  // Movie: no hint, so the encoder balances sharpness and smoothness instead of
  // sacrificing resolution ('motion') whenever bandwidth dips.
  try { track.contentHint = S.mode === 'movie' ? '' : S.mode === 'test' ? 'motion' : 'detail'; } catch { /* ignore */ }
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

function callViewer(v) {
  if (!v || !v.conn || !v.conn.open) return;
  if (v.call) { try { v.call.close(); } catch { /* ignore */ } }
  resumeAudio();
  const call = S.peer.call(v.peerId, outgoingStream(), { metadata: { kind: 'movie' } });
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
  const n = Math.max(1, Math.min(MAX_VIEWERS, openViewers().length));
  const q = QUALITY[qualityKey];
  const srcH = (sender.track && sender.track.getSettings && sender.track.getSettings().height) || el.player.videoHeight || 0;
  const apply = async (withPref) => {
    const p = sender.getParameters();
    if (!p.encodings || !p.encodings.length) p.encodings = [{}];
    p.encodings[0].maxBitrate = Math.round(capFor(n));
    p.encodings[0].scaleResolutionDownBy = q.maxHeight && srcH > q.maxHeight ? srcH / q.maxHeight : 1;
    if (withPref) p.degradationPreference = 'balanced';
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
  if (S.mode === 'movie' && !el.player.paused) el.player.pause();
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
  if (el.player.src && S.prevMode === 'movie') {
    S.mode = 'movie';
    el.pattern.classList.add('hidden');
    el.player.classList.remove('hidden');
    grabMovieTrack(true);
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
  initAudio();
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
  if (RISKY_EXT.test(file.name)) toast('Heads-up: ' + file.name.split('.').pop().toUpperCase() + ' files often fail in browsers. MP4 (H.264 + AAC) is safest.', 'warn', 8000);
  sendStatus();
  checkBattery();
}

function grabMovieTrack(force) {
  if (S.mode !== 'movie') return;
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
  showMsg(soft ? 'No audio in this file' : 'Can’t play this file',
    `<p></p><p>Convert it to MP4 with AAC audio (fast, no quality loss for the video):</p>
     <pre>${FFMPEG_HINT}</pre>
     <p class="small muted">If the video isn’t H.264, use <code>-c:v libx264</code> instead of <code>-c:v copy</code>.</p>`);
  el.msg.querySelector('.body p').textContent = text;
  if (!soft) {
    S.mode = 'idle';
    el.drop.classList.remove('hidden');
    el.nowPlaying.textContent = 'No movie loaded';
    setVideoTrack(S.canvasTrack);
    sendStatus();
  }
}

/* ----- Status to viewers ----- */
function hostState() {
  if (S.mode === 'test') return 'test';
  if (S.mode !== 'movie') return 'idle';
  const p = el.player;
  if (p.ended) return 'ended';
  if (p.seeking || (p.readyState < 3 && !p.paused)) return 'buffering';
  return p.paused ? 'paused' : 'playing';
}
function sendStatus() {
  if (S.role !== 'host') return;
  send({ t: 'status', state: hostState(), by: S.lastActor || 'Host', title: S.mode === 'movie' ? S.title : '', time: el.player.currentTime || 0, dur: el.player.duration || 0 });
}

/* ----- Wake lock & battery ----- */
async function updateWake() {
  const want = S.mode === 'test' || (S.mode === 'movie' && !el.player.paused);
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
  const conn = S.peer.connect(S.hostPeer, { reliable: true, metadata: { clientId: CLIENT_ID } });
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
  if (!el.player.srcObject) return;
  el.player.play().then(() => el.start.classList.add('hidden')).catch(() => {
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

function onHostStatus(m) {
  if (S.role !== 'viewer') return;
  S.hostState = m.state;
  el.playBtn.textContent = m.state === 'playing' || m.state === 'buffering' ? '⏸' : '▶';
  if (m.title !== undefined) document.title = m.title ? `${m.title} · Watch Together` : 'Watch Together';
  if (!el.player.srcObject) { showStatus('Connecting to stream…'); return; }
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

boot();
