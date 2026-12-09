'use strict';

/* ================= Config ================= */
// PeerJS signaling. Empty = free PeerJS cloud. For a self-hosted server use e.g.
// { host: 'peer.example.com', port: 443, path: '/myapp', secure: true }
const PEER_SERVER = {};
const DEFAULT_ICE = [{ urls: 'stun:stun.l.google.com:19302' }];
const ID_PREFIX = 'wt-';
const TARGET_BITRATE = 6_000_000;
const TEST_SECONDS = 60;
const STATS_MS = 2000;
const PING_MS = 2000;
const PEER_TIMEOUT_MS = 8000;
const RETRY_MS = 3000;
const REACTIONS = ['😂', '😮', '❤️', '👏', '😱', '🔥', '😭', '👀'];
const FFMPEG_HINT = 'ffmpeg -i in.mkv -c:v copy -c:a aac out.mp4';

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
  statsPanel: $('#statsPanel'), sType: $('#sType'), sRtt: $('#sRtt'), sRate: $('#sRate'),
  sRes: $('#sRes'), sFps: $('#sFps'), sLoss: $('#sLoss'),
  chatLog: $('#chatLog'), chatForm: $('#chatForm'), chatInput: $('#chatInput'), reactBar: $('#reactBar'),
  settings: $('#settings'), settingsForm: $('#settingsForm'), turnUrls: $('#turnUrls'), turnUser: $('#turnUser'), turnCred: $('#turnCred'),
  toasts: $('#toasts'),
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
function iceServers() {
  const list = [...DEFAULT_ICE];
  const t = loadTurn();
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
  const t = loadTurn() || {};
  el.turnUrls.value = t.urls || '';
  el.turnUser.value = t.username || '';
  el.turnCred.value = t.credential || '';
  el.settings.showModal();
};
el.settings.addEventListener('close', () => {
  const v = el.settings.returnValue;
  if (v === 'save') {
    localStorage.setItem('wt.turn', JSON.stringify({
      urls: el.turnUrls.value.trim(), username: el.turnUser.value.trim(), credential: el.turnCred.value,
    }));
    location.reload();
  } else if (v === 'clear') {
    localStorage.removeItem('wt.turn');
    location.reload();
  }
});

/* ================= State ================= */
const S = {
  role: null, code: null, peer: null, conn: null,
  movieCall: null, videoSender: null,
  voiceOut: null, voiceIn: null, micStream: null, voiceAudio: new Audio(),
  // host
  ac: null, dest: null, localGain: null, capStream: null, videoTrack: null, canvasTrack: null,
  objectUrl: null, title: '', mode: 'idle', testEnd: 0, testTimer: null, osc: null, oscGain: null,
  wakeLock: null, viewerSeen: 0,
  // viewer
  unlocked: false, hostState: null, retryTimer: null, lastPong: 0,
  // stats
  prev: null, statsTimer: null, pingTimer: null,
};
S.voiceAudio.autoplay = true;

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
    el.landingNote.textContent = 'This page must be opened over HTTPS or on localhost (camera, mic and streaming need a secure context).';
  }
  if (typeof Peer === 'undefined') {
    el.landingNote.textContent = 'Could not load PeerJS from the CDN. Check your connection or ad blocker and reload.';
    return;
  }

  const hash = new URLSearchParams(location.hash.slice(1));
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

const shareLink = () => location.origin + location.pathname + '#room=' + S.code;

/* ================= Data channel ================= */
function send(msg) {
  if (S.conn && S.conn.open) { try { S.conn.send(msg); } catch { /* ignore */ } }
}

function attachConn(conn) {
  if (S.conn && S.conn !== conn) { try { S.conn.close(); } catch { /* ignore */ } }
  S.conn = conn;
  conn.on('data', (m) => onData(m, conn));
  conn.on('close', () => { if (S.conn === conn) onConnLost(); });
  conn.on('error', (e) => console.warn('data conn error', e));
}

function onData(m, conn) {
  if (!m || typeof m !== 'object') return;
  switch (m.t) {
    case 'ping': conn.send({ t: 'pong', ts: m.ts }); S.viewerSeen = Date.now(); break;
    case 'pong': S.lastPong = Date.now(); S.dataRtt = Date.now() - m.ts; break;
    case 'chat': addChat(m.text, S.role === 'host' ? 'Viewer' : 'Host'); break;
    case 'react': floatReaction(m.e); break;
    case 'status': onHostStatus(m); break;
    case 'mic': el.peerMic.textContent = "Friend's mic: " + (!m.on ? 'off' : m.muted ? 'muted' : 'on 🎙'); break;
    case 'resend': if (S.role === 'host') callViewer(conn.peer); break;
  }
}

function onConnLost() {
  addSys(S.role === 'host' ? 'Viewer disconnected' : 'Connection to host lost, reconnecting…');
  el.peerMic.textContent = "Friend's mic: off";
  if (S.role === 'host') {
    setConn('Waiting for viewer…', 'warn');
    closeMovieCall();
    releaseWake();
  } else {
    setConn('Reconnecting…', 'warn');
    showStatus('Reconnecting to host…');
    scheduleRetry();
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
  if (!(S.conn && S.conn.open)) { toast('Not connected yet', 'warn'); return; }
  send({ t: 'chat', text });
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

/* ================= Status overlay ================= */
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
  el.msg.querySelector('button').onclick = () => el.msg.classList.add('hidden');
  el.msg.classList.remove('hidden');
}

/* ================= Voice chat ================= */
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
  toast('Mic on. Use headphones so the movie audio doesn’t echo back.', 'warn');
  callVoice();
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
  S.voiceOut?.close(); S.voiceOut = null;
  el.micBtn.textContent = '🎙 Turn on mic';
  el.micBtn.classList.remove('on');
  el.micMuteBtn.classList.add('hidden');
  sendMicState();
}
function sendMicState() {
  const tr = S.micStream?.getAudioTracks()[0];
  send({ t: 'mic', on: !!S.micStream, muted: tr ? !tr.enabled : false });
}
function callVoice() {
  if (!S.micStream || !S.conn || !S.conn.open) return;
  S.voiceOut?.close();
  S.voiceOut = S.peer.call(S.conn.peer, S.micStream, { metadata: { kind: 'voice' } });
}

function handleIncomingCall(call) {
  const kind = call.metadata && call.metadata.kind;
  if (kind === 'voice') {
    S.voiceIn?.close();
    S.voiceIn = call;
    call.answer();
    call.on('stream', (s) => {
      S.voiceAudio.srcObject = s;
      if (S.role === 'host' || S.unlocked) S.voiceAudio.play().catch(() => {});
    });
    return;
  }
  if (S.role === 'viewer' && kind === 'movie') {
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
function watchPc(call) {
  const pc = call.peerConnection;
  if (!pc) return;
  const onState = () => {
    const st = pc.iceConnectionState;
    if (st === 'connected' || st === 'completed') {
      if (S.role === 'host') tuneSender(pc);
      setConn(S.role === 'host' ? 'Streaming to viewer' : 'Connected to host', 'good');
    } else if (st === 'failed') {
      setConn('Connection failed', 'bad');
      showMsg('Couldn’t connect',
        '<p>A direct peer-to-peer connection between your networks failed. This usually means one side is behind a strict NAT or firewall.</p>' +
        '<p>Fix: sign up for a free TURN relay, then open <b>⚙︎ Settings</b> on <b>both</b> sides, paste the TURN URLs and credentials, and reload.</p>');
      if (S.role === 'viewer') send({ t: 'resend' });
    } else if (st === 'disconnected') {
      setConn('Connection unstable…', 'warn');
    }
  };
  pc.addEventListener('iceconnectionstatechange', onState);
}

async function tuneSender(pc) {
  const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
  if (!sender) return;
  S.videoSender = sender;
  try {
    const p = sender.getParameters();
    if (!p.encodings || !p.encodings.length) p.encodings = [{}];
    p.encodings[0].maxBitrate = TARGET_BITRATE;
    p.degradationPreference = 'maintain-framerate';
    await sender.setParameters(p);
  } catch (e) {
    console.warn('setParameters failed', e);
  }
}

function closeMovieCall() {
  if (S.movieCall) { try { S.movieCall.close(); } catch { /* ignore */ } }
  S.movieCall = null;
  S.videoSender = null;
  S.prev = null;
}

/* ================= Stats & quality badge ================= */
async function collectStats() {
  const pc = S.movieCall && S.movieCall.peerConnection;
  if (!pc || pc.connectionState === 'closed') { renderStats(null); return; }
  let rep;
  try { rep = await pc.getStats(); } catch { return; }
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
  if (s.rtt == null && S.dataRtt) s.rtt = S.dataRtt;

  const rtp = S.role === 'host' ? out : inb;
  if (rtp) {
    s.w = rtp.frameWidth; s.h = rtp.frameHeight; s.fps = rtp.framesPerSecond;
    const bytes = S.role === 'host' ? rtp.bytesSent : rtp.bytesReceived;
    const prev = S.prev;
    if (prev && prev.bytes != null && now > prev.t) s.kbps = ((bytes - prev.bytes) * 8) / (now - prev.t);
    if (S.role === 'viewer') {
      const lost = rtp.packetsLost || 0, recv = rtp.packetsReceived || 0;
      if (prev && prev.recv != null) {
        const dl = lost - prev.lost, dr = recv - prev.recv;
        s.loss = dl + dr > 0 ? (100 * Math.max(0, dl)) / (dl + dr) : 0;
      }
      S.prev = { t: now, bytes, lost, recv };
    } else {
      if (remIn && remIn.fractionLost != null) s.loss = remIn.fractionLost * 100;
      S.prev = { t: now, bytes };
    }
  }
  renderStats(s);
}

function quality(s) {
  if (!s || s.rtt == null) return null;
  const active = S.role === 'host' ? (S.mode === 'test' || (S.mode === 'movie' && !el.player.paused)) : S.hostState === 'playing' || S.hostState === 'test';
  const loss = s.loss || 0, rtt = s.rtt, fps = s.fps;
  if (rtt > 400 || loss > 8 || (active && fps != null && fps < 10)) return 'poor';
  if (rtt > 150 || loss > 2 || (active && fps != null && fps < 20)) return 'ok';
  return 'good';
}

function renderStats(s) {
  const dash = '—';
  el.sType.textContent = s && s.relay != null ? (s.relay ? 'Relay (TURN)' : 'Direct') : dash;
  el.sRtt.textContent = s && s.rtt != null ? Math.round(s.rtt) + ' ms' : dash;
  el.sRate.textContent = s && s.kbps != null ? (s.kbps >= 1000 ? (s.kbps / 1000).toFixed(1) + ' Mbps' : Math.round(s.kbps) + ' kbps') : dash;
  el.sRes.textContent = s && s.w ? `${s.w}×${s.h}` : dash;
  el.sFps.textContent = s && s.fps != null ? Math.round(s.fps) : dash;
  el.sLoss.textContent = s && s.loss != null ? s.loss.toFixed(1) + ' %' : dash;

  const q = quality(s);
  el.badge.className = 'badge ' + (q || 'none');
  el.badge.textContent = q ? { good: 'Good', ok: 'OK', poor: 'Poor' }[q] : '—';
  el.badge.title = s
    ? ['Type', 'Round trip', 'Bitrate', 'Resolution', 'FPS', 'Packet loss']
        .map((k, i) => `${k}: ${[el.sType, el.sRtt, el.sRate, el.sRes, el.sFps, el.sLoss][i].textContent}`).join('\n')
    : 'No stream yet';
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
el.player.addEventListener('dblclick', toggleFs);
document.addEventListener('keydown', (e) => {
  if (e.target.closest('input, textarea, dialog')) return;
  if (e.key === 'f' || e.key === 'F') toggleFs();
  else if (e.key === 'm' || e.key === 'M') el.muteBtn.click();
  else if (S.role === 'host' && e.key === ' ') { e.preventDefault(); togglePlay(); }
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
      '<p>Hosting needs Chrome, Edge or Firefox on a laptop. Safari can’t capture video from a player.</p><p>The viewer can use any modern browser.</p>');
  }
  if (!window.isSecureContext) toast('Not a secure context: open via HTTPS or localhost.', 'error', 10000);
  initAudio();
  initCanvas();
  setVideoTrack(S.canvasTrack);
  openHostPeer();
  bindHostUi();
  checkBattery();
  S.pingTimer = setInterval(() => {
    sendStatus();
    if (S.conn && S.conn.open && S.viewerSeen && Date.now() - S.viewerSeen > PEER_TIMEOUT_MS * 1.5) {
      setConn('Viewer not responding…', 'warn');
    }
  }, PING_MS);
  S.statsTimer = setInterval(collectStats, STATS_MS);
  addSys('Room created. Copy the link and send it to your friend.');
}

function openHostPeer() {
  const peer = makePeer(ID_PREFIX + S.code);
  S.peer = peer;
  setConn('Connecting to signaling…', 'warn');
  peer.on('open', () => setConn('Waiting for viewer…', 'warn'));
  peer.on('connection', (conn) => {
    attachConn(conn);
    conn.on('open', () => {
      S.viewerSeen = Date.now();
      setConn('Viewer connected', 'good');
      addSys('Viewer joined');
      toast('Your friend joined 🎉', 'good');
      callViewer(conn.peer);
      sendStatus();
      sendMicState();
      callVoice();
    });
  });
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
    try { await navigator.clipboard.writeText(shareLink()); toast('Link copied: ' + shareLink(), 'good'); }
    catch { prompt('Copy this link:', shareLink()); }
  };
  const onFile = (input) => () => { if (input.files[0]) loadFile(input.files[0]); input.value = ''; };
  el.fileInput.onchange = onFile(el.fileInput);
  el.fileInput2.onchange = onFile(el.fileInput2);
  el.testBtn.onclick = el.testBtn2.onclick = () => (S.mode === 'test' ? stopTest() : startTest());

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

  el.playBtn.onclick = togglePlay;
  el.player.addEventListener('click', () => { if (S.mode === 'movie') togglePlay(); });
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
  resumeAudio();
  if (el.player.paused) el.player.play().catch((e) => toast('Couldn’t play: ' + e.message, 'error'));
  else el.player.pause();
}
function seekBy(d) {
  if (S.mode !== 'movie' || !el.player.duration) return;
  el.player.currentTime = Math.max(0, Math.min(el.player.duration, el.player.currentTime + d));
}

/* ----- Audio graph: host local volume independent of what the viewer hears ----- */
function initAudio() {
  if (S.ac) { resumeAudio(); return; }
  const AC = window.AudioContext || window.webkitAudioContext;
  const ac = new AC();
  const src = ac.createMediaElementSource(el.player);
  const dest = ac.createMediaStreamDestination();
  const local = ac.createGain();
  src.connect(dest);           // full volume to viewer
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

/* ----- Outgoing stream ----- */
function outgoingStream() {
  const tracks = [S.videoTrack || S.canvasTrack];
  const a = S.dest && S.dest.stream.getAudioTracks()[0];
  if (a) tracks.push(a);
  return new MediaStream(tracks);
}

function setVideoTrack(track) {
  if (!track) return;
  try { track.contentHint = S.mode === 'test' ? 'motion' : S.mode === 'movie' ? 'motion' : 'detail'; } catch { /* ignore */ }
  S.videoTrack = track;
  const pc = S.movieCall && S.movieCall.peerConnection;
  if (!pc) return;
  const sender = S.videoSender || pc.getSenders().find((s) => (s.track && s.track.kind === 'video') || (!s.track && s.dtmf == null));
  if (sender) {
    sender.replaceTrack(track).catch((e) => {
      console.warn('replaceTrack failed, re-calling', e);
      if (S.conn && S.conn.open) callViewer(S.conn.peer);
    });
  }
}

function callViewer(viewerId) {
  closeMovieCall();
  resumeAudio();
  const call = S.peer.call(viewerId, outgoingStream(), { metadata: { kind: 'movie' } });
  if (!call) return;
  S.movieCall = call;
  const pc = call.peerConnection;
  S.videoSender = pc && pc.getSenders().find((s) => s.track && s.track.kind === 'video');
  watchPc(call);
  call.on('close', () => { if (S.movieCall === call) { S.movieCall = null; S.videoSender = null; } });
  call.on('error', (e) => console.warn('movie call error', e));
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
      // moving block for motion / smoothness
      const x = ((t * 400) % (W + 200)) - 200;
      ctx.fillStyle = '#7c6cff'; ctx.fillRect(x, H * 0.62, 200, 90);
      // beep flash: on the first 150ms of every second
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
  if (!(S.conn && S.conn.open)) toast('Test running. Stats appear once your friend joins.', 'warn');
}

function stopTest() {
  if (S.mode !== 'test') return;
  clearTimeout(S.testTimer);
  try { S.osc.stop(); S.osc.disconnect(); S.oscGain.disconnect(); } catch { /* ignore */ }
  S.osc = null;
  el.testBtn.textContent = 'Connection test';
  el.testBtn.classList.remove('on');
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
  if (S.mode === 'test') { S.prevMode = 'movie'; stopTestSilently(); }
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

function stopTestSilently() {
  clearTimeout(S.testTimer);
  try { S.osc.stop(); S.osc.disconnect(); S.oscGain.disconnect(); } catch { /* ignore */ }
  S.osc = null;
  el.testBtn.textContent = 'Connection test';
  el.testBtn.classList.remove('on');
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

/* ----- Status to viewer ----- */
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
  send({ t: 'status', state: hostState(), title: S.mode === 'movie' ? S.title : '', time: el.player.currentTime || 0, dur: el.player.duration || 0 });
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
  showApp('viewer');
  el.start.classList.remove('hidden');
  showStatus('Connecting to host…');
  setConn('Connecting…', 'warn');
  el.startBtn.onclick = () => {
    S.unlocked = true;
    el.start.classList.add('hidden');
    tryPlayViewer();
    S.voiceAudio.play().catch(() => {});
  };

  const peer = makePeer();
  S.peer = peer;
  peer.on('open', connectToHost);
  peer.on('call', handleIncomingCall);
  peer.on('disconnected', () => {
    if (peer.destroyed) return;
    setTimeout(() => { if (!peer.destroyed && peer.disconnected) peer.reconnect(); }, 2000);
  });
  peer.on('error', (e) => {
    console.warn('peer error', e.type, e);
    if (e.type === 'peer-unavailable') {
      setConn('Host not online yet, retrying…', 'warn');
      showStatus('Waiting for the host to open the room…');
      scheduleRetry();
    } else peerErrorToast(e);
  });

  S.pingTimer = setInterval(() => {
    if (S.conn && S.conn.open) {
      send({ t: 'ping', ts: Date.now() });
      if (S.lastPong && Date.now() - S.lastPong > PEER_TIMEOUT_MS) {
        S.lastPong = 0;
        setConn('Lost contact with host, reconnecting…', 'warn');
        showStatus('Reconnecting to host…');
        try { S.conn.close(); } catch { /* ignore */ }
        S.conn = null;
        closeMovieCall();
        scheduleRetry();
        connectToHost();
      }
    }
  }, PING_MS);
  S.statsTimer = setInterval(collectStats, STATS_MS);

  el.player.addEventListener('waiting', () => { if (S.hostState === 'playing') showStatus('Buffering…'); });
  el.player.addEventListener('playing', () => onHostStatus({ state: S.hostState || 'playing' }));
}

function connectToHost() {
  if (!S.peer || S.peer.destroyed) return;
  if (S.peer.disconnected) { S.peer.reconnect(); return; }
  if (S.conn) { try { S.conn.close(); } catch { /* ignore */ } S.conn = null; }
  const conn = S.peer.connect(ID_PREFIX + S.code, { reliable: true });
  if (!conn) return;
  attachConn(conn);
  conn.on('open', () => {
    S.lastPong = Date.now();
    clearInterval(S.retryTimer); S.retryTimer = null;
    setConn('Connected to host', 'good');
    addSys('Connected to host');
    callVoice();
    sendMicState();
  });
}

function scheduleRetry() {
  if (S.retryTimer) return;
  S.retryTimer = setInterval(() => {
    if (S.conn && S.conn.open) { clearInterval(S.retryTimer); S.retryTimer = null; return; }
    connectToHost();
  }, RETRY_MS);
}

function tryPlayViewer() {
  if (!el.player.srcObject) return;
  el.player.play().then(() => el.start.classList.add('hidden')).catch(() => {
    // Autoplay blocked: keep/show the click-to-start overlay
    el.start.classList.remove('hidden');
  });
}

function onHostStatus(m) {
  if (S.role !== 'viewer') return;
  S.hostState = m.state;
  if (m.title !== undefined) document.title = m.title ? `${m.title} · Watch Together` : 'Watch Together';
  if (!el.player.srcObject) { showStatus('Connecting to stream…'); return; }
  const map = {
    idle: '', // the stream itself shows a "waiting" card
    paused: '⏸ Paused by host',
    buffering: '⏳ Buffering…',
    ended: 'The end 🎬',
    playing: '',
    test: '',
  };
  showStatus(map[m.state] ?? '');
}

boot();
