'use strict';
// Page caméra (téléphone). Envoie la vidéo en WebRTC à chaque affichage OBS connecté.

const $ = (id) => document.getElementById(id);
const preview = $('preview');
const pill = $('pill');
const statsEl = $('stats');
const errorEl = $('error');

// ---------- Réglages ----------
const SETTINGS_KEY = 'webcamobs.settings';
const defaults = {
  device: 'facing:environment',
  res: '1280x720',
  fps: '30',
  bitrate: '5000',
  codec: 'H264',
  priority: 'maintain-framerate',
  mic: 'off',
  hidePreview: false,
};
const settings = Object.assign({}, defaults, safeJson(localStorage.getItem(SETTINGS_KEY)));
function safeJson(s) { try { return JSON.parse(s) || {}; } catch (_) { return {}; } }
function saveSettings() { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); }

const params = new URLSearchParams(location.search);
let cam = (params.get('cam') || localStorage.getItem('webcamobs.cam') || 'telephone').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'telephone';
localStorage.setItem('webcamobs.cam', cam);
const myId = sessionStorage.getItem('senderId') || randomId();
sessionStorage.setItem('senderId', myId);

// ---------- État ----------
const stream = new MediaStream(); // flux stable : on n'échange que ses pistes
let videoTrack = null;
let audioTrack = null;
const peers = new Map(); // viewerId -> peer
let acquiring = null;
let wakeLock = null;
let lastStats = null;

function showError(text) {
  errorEl.hidden = !text;
  errorEl.textContent = text || '';
}

// ---------- Caméra ----------
function videoConstraints() {
  const [w, h] = settings.res.split('x').map(Number);
  const fps = Number(settings.fps);
  const c = {
    width: { ideal: w },
    height: { ideal: h },
    frameRate: { ideal: fps, max: fps },
  };
  if (settings.device.startsWith('facing:')) c.facingMode = { ideal: settings.device.slice(7) };
  else c.deviceId = { exact: settings.device };
  return c;
}

async function acquireVideo() {
  if (acquiring) return acquiring;
  acquiring = (async () => {
    // Beaucoup de téléphones Android n'ouvrent qu'une caméra à la fois : on libère l'ancienne d'abord.
    if (videoTrack) { videoTrack.onended = null; videoTrack.stop(); stream.removeTrack(videoTrack); }
    let s;
    try {
      s = await navigator.mediaDevices.getUserMedia({ video: videoConstraints(), audio: false });
    } catch (e) {
      if (e.name === 'OverconstrainedError' && !settings.device.startsWith('facing:')) {
        // Caméra disparue : retour à la caméra arrière
        settings.device = 'facing:environment';
        saveSettings();
        s = await navigator.mediaDevices.getUserMedia({ video: videoConstraints(), audio: false });
      } else throw e;
    }
    const t = s.getVideoTracks()[0];
    applyContentHint(t);
    t.onended = () => { if (t === videoTrack) retryAcquire('piste terminée'); };
    videoTrack = t;
    stream.addTrack(t);
    for (const p of peers.values()) {
      if (p.videoSender) p.videoSender.replaceTrack(t).catch(() => {});
    }
    preview.srcObject = stream;
    if (!settings.hidePreview) preview.play().catch(() => {});
    applyTorch();
    showError('');
    refreshDevices();
    return t;
  })();
  try { return await acquiring; } finally { acquiring = null; }
}

let retryTimer = null;
function retryAcquire(why) {
  if (retryTimer) return;
  console.log('Reprise de la caméra :', why);
  const attempt = async () => {
    retryTimer = null;
    if (document.visibilityState !== 'visible') return; // on réessaiera au retour à l'écran
    try { await acquireVideo(); } catch (e) {
      showError(cameraErrorText(e));
      retryTimer = setTimeout(attempt, 1500);
    }
  };
  retryTimer = setTimeout(attempt, 300);
}

async function acquireAudio() {
  if (settings.mic !== 'on') {
    if (audioTrack) { audioTrack.stop(); stream.removeTrack(audioTrack); audioTrack = null; }
  } else if (!audioTrack || audioTrack.readyState === 'ended') {
    try {
      const s = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      audioTrack = s.getAudioTracks()[0];
      stream.addTrack(audioTrack);
    } catch (e) {
      showError('Micro inaccessible : ' + e.message);
      audioTrack = null;
    }
  }
  for (const p of peers.values()) {
    if (p.audioSender) p.audioSender.replaceTrack(audioTrack).catch(() => {});
  }
}

function applyContentHint(t) {
  // "motion" = le navigateur privilégie la fluidité ; "detail" = la netteté
  try { t.contentHint = settings.priority === 'maintain-resolution' ? 'detail' : settings.priority === 'maintain-framerate' ? 'motion' : ''; } catch (_) { /* ignore */ }
}

function cameraErrorText(e) {
  if (!window.isSecureContext) return 'La caméra exige HTTPS. Ouvrez l\'adresse en https://… (voir le tableau de bord du PC).';
  switch (e && e.name) {
    case 'NotAllowedError': return 'Accès à la caméra refusé. Touchez le cadenas à gauche de l\'adresse > Autorisations > Caméra > Autoriser, puis rechargez.';
    case 'NotReadableError': return 'Caméra occupée par une autre application. Fermez-la, la reprise est automatique.';
    case 'NotFoundError': return 'Aucune caméra trouvée sur cet appareil.';
    default: return 'Caméra indisponible : ' + (e && e.message ? e.message : e);
  }
}

async function applyTorch() {
  const box = $('torch');
  if (!videoTrack) return;
  const caps = videoTrack.getCapabilities ? videoTrack.getCapabilities() : {};
  box.parentElement.hidden = !caps.torch;
  if (caps.torch) {
    try { await videoTrack.applyConstraints({ advanced: [{ torch: box.checked }] }); } catch (_) { /* ignore */ }
  }
}

async function refreshDevices() {
  const sel = $('device');
  let devices = [];
  try { devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput'); } catch (_) { /* ignore */ }
  const opts = [
    ['facing:environment', 'Arrière (principale)'],
    ['facing:user', 'Avant (selfie)'],
    ...devices.filter((d) => d.deviceId).map((d, i) => [d.deviceId, d.label || `Caméra ${i + 1}`]),
  ];
  sel.innerHTML = '';
  for (const [v, l] of opts) {
    const o = document.createElement('option');
    o.value = v; o.textContent = l;
    sel.appendChild(o);
  }
  sel.value = settings.device;
  if (sel.value !== settings.device) sel.value = 'facing:environment';
}

// ---------- WebRTC ----------
function orderedCodecs() {
  if (!window.RTCRtpSender || !RTCRtpSender.getCapabilities) return null;
  const caps = RTCRtpSender.getCapabilities('video');
  if (!caps) return null;
  const want = settings.codec;
  if (want === 'auto') return null;
  const first = caps.codecs.filter((c) => c.mimeType.toLowerCase() === 'video/' + want.toLowerCase());
  if (!first.length) return null;
  // On met le codec choisi en tête sans retirer les autres (repli automatique si OBS ne le gère pas)
  return [...first, ...caps.codecs.filter((c) => !first.includes(c))];
}

function newPcId() { return randomId(10); }

function createPeer(viewerId, reason) {
  closePeer(viewerId);
  console.log('Nouvelle connexion vidéo vers', viewerId, reason || '');
  const pc = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' });
  const peer = { viewerId, pc, pcId: newPcId(), timers: {}, restarts: 0, createdAt: Date.now() };
  peers.set(viewerId, peer);

  const vt = pc.addTransceiver(videoTrack || 'video', {
    direction: 'sendonly',
    streams: [stream],
    sendEncodings: [{ maxBitrate: Number(settings.bitrate) * 1000, maxFramerate: Number(settings.fps) }],
  });
  peer.videoSender = vt.sender;
  const codecs = orderedCodecs();
  if (codecs && vt.setCodecPreferences) { try { vt.setCodecPreferences(codecs); } catch (_) { /* ignore */ } }
  const at = pc.addTransceiver(audioTrack || 'audio', { direction: 'sendonly', streams: [stream] });
  peer.audioSender = at.sender;

  pc.onicecandidate = (ev) => {
    if (ev.candidate && peers.get(viewerId) === peer) {
      signaling.signal(viewerId, { kind: 'candidate', pcId: peer.pcId, candidate: ev.candidate.toJSON() });
    }
  };
  pc.onconnectionstatechange = () => onPeerState(peer);
  negotiate(peer, false);
  updatePill();
  return peer;
}

function closePeer(viewerId) {
  const p = peers.get(viewerId);
  if (!p) return;
  for (const t of Object.values(p.timers)) clearTimeout(t);
  p.pc.onicecandidate = p.pc.onconnectionstatechange = null;
  try { p.pc.close(); } catch (_) { /* ignore */ }
  peers.delete(viewerId);
  updatePill();
}

async function negotiate(peer, iceRestart) {
  try {
    const offer = await peer.pc.createOffer({ iceRestart });
    await peer.pc.setLocalDescription(offer);
    if (peers.get(peer.viewerId) !== peer) return;
    signaling.signal(peer.viewerId, { kind: 'offer', pcId: peer.pcId, sdp: peer.pc.localDescription.sdp });
  } catch (e) {
    console.warn('Négociation impossible', e);
  }
  // Filet de sécurité : si rien n'est connecté sous 8 s, on repart de zéro
  clearTimeout(peer.timers.connect);
  peer.timers.connect = setTimeout(() => {
    if (peers.get(peer.viewerId) === peer && peer.pc.connectionState !== 'connected' && signaling.state === 'open') {
      createPeer(peer.viewerId, 'délai dépassé');
    }
  }, 8000);
}

// Démarrage plus rapide à pleine qualité : on indique au navigateur le débit de départ
function withStartBitrate(sdp) {
  const start = Math.round(Number(settings.bitrate) * 0.6);
  const param = `x-google-start-bitrate=${start}`;
  return sdp.split(/(?=^m=)/m).map((section) => {
    if (!section.startsWith('m=video')) return section;
    const eol = section.includes('\r\n') ? '\r\n' : '\n';
    const lines = section.split(eol);
    const fmtp = new Map();
    lines.forEach((l, i) => { const m = l.match(/^a=fmtp:(\d+) /); if (m) fmtp.set(m[1], i); });
    const out = [];
    for (const l of lines) {
      const m = l.match(/^a=rtpmap:(\d+) ([^/]+)/);
      if (m && /^(VP8|VP9|H264|H265|AV1)$/i.test(m[2])) {
        out.push(l);
        if (!fmtp.has(m[1])) out.push(`a=fmtp:${m[1]} ${param}`);
        continue;
      }
      const f = l.match(/^a=fmtp:(\d+) /);
      if (f && !/apt=|x-google-start-bitrate/.test(l)) {
        const pt = f[1];
        const isVideoCodec = lines.some((x) => new RegExp(`^a=rtpmap:${pt} (VP8|VP9|H264|H265|AV1)/`, 'i').test(x));
        out.push(isVideoCodec ? `${l};${param}` : l);
        continue;
      }
      out.push(l);
    }
    return out.join(eol);
  }).join('');
}

async function onSignal(from, data) {
  const peer = peers.get(from);
  if (!data) return;
  if (data.kind === 'restart') {
    if (!videoTrack || videoTrack.readyState !== 'live') retryAcquire('demande OBS');
    createPeer(from, 'demandé par OBS (' + data.reason + ')');
    return;
  }
  if (!peer || data.pcId !== peer.pcId) return; // message d'une ancienne connexion
  if (data.kind === 'answer') {
    try {
      await peer.pc.setRemoteDescription({ type: 'answer', sdp: withStartBitrate(data.sdp) });
    } catch (e) {
      try { await peer.pc.setRemoteDescription({ type: 'answer', sdp: data.sdp }); } catch (e2) {
        console.warn('Réponse refusée', e2);
        return createPeer(from, 'réponse invalide');
      }
    }
    applyEncoding(peer);
  } else if (data.kind === 'candidate') {
    try { await peer.pc.addIceCandidate(data.candidate); } catch (_) { /* ignore */ }
  }
}

function onPeerState(peer) {
  if (peers.get(peer.viewerId) !== peer) return;
  const st = peer.pc.connectionState;
  clearTimeout(peer.timers.disc);
  if (st === 'connected') {
    clearTimeout(peer.timers.connect);
    peer.restarts = 0;
    applyEncoding(peer);
  } else if (st === 'disconnected') {
    // Coupure Wi-Fi brève : on attend un peu, puis on relance la négociation réseau (ICE restart)
    peer.timers.disc = setTimeout(() => restartIce(peer), 1500);
  } else if (st === 'failed') {
    restartIce(peer);
  }
  updatePill();
}

function restartIce(peer) {
  if (peers.get(peer.viewerId) !== peer) return;
  if (signaling.state !== 'open') return; // reprise au retour du serveur
  if (peer.restarts++ >= 2) return createPeer(peer.viewerId, 'échecs répétés');
  console.log('ICE restart vers', peer.viewerId);
  if (peer.pc.restartIce) peer.pc.restartIce();
  negotiate(peer, true);
}

async function applyEncoding(peer) {
  const s = peer.videoSender;
  if (!s) return;
  try {
    const p = s.getParameters();
    if (!p.encodings || !p.encodings.length) p.encodings = [{}];
    p.encodings[0].maxBitrate = Number(settings.bitrate) * 1000;
    p.encodings[0].maxFramerate = Number(settings.fps);
    p.encodings[0].priority = 'high';
    p.encodings[0].networkPriority = 'high';
    p.degradationPreference = settings.priority;
    await s.setParameters(p);
  } catch (e) {
    // Certains navigateurs refusent degradationPreference : on réessaie sans
    try {
      const p = s.getParameters();
      if (!p.encodings || !p.encodings.length) return;
      p.encodings[0].maxBitrate = Number(settings.bitrate) * 1000;
      p.encodings[0].maxFramerate = Number(settings.fps);
      delete p.degradationPreference;
      await s.setParameters(p);
    } catch (_) { /* ignore */ }
  }
}

// ---------- Signalisation ----------
const signaling = new Signaling({
  join: { role: 'sender', cam, id: myId, device: deviceName() },
  onState: () => updatePill(),
  onMessage(msg) {
    switch (msg.type) {
      case 'joined':
        // Garde les connexions vidéo encore vivantes, recrée les autres
        for (const id of [...peers.keys()]) if (!msg.viewers.includes(id)) closePeer(id);
        for (const id of msg.viewers) ensurePeer(id, 'reconnexion serveur');
        break;
      case 'viewer-joined':
        ensurePeer(msg.id, 'nouvel affichage');
        break;
      case 'viewer-left':
        closePeer(msg.id);
        break;
      case 'signal':
        onSignal(msg.from, msg.data);
        break;
      case 'replaced':
        showError('Cette caméra a été ouverte sur un autre onglet ou appareil avec le même nom. Rechargez pour reprendre la main.');
        break;
    }
    updatePill();
  },
});

function ensurePeer(id, reason) {
  const p = peers.get(id);
  if (p && (p.pc.connectionState === 'connected' || p.pc.connectionState === 'connecting' || p.pc.connectionState === 'new')) {
    if (p.pc.connectionState !== 'connected') negotiate(p, false); // renvoie l'offre au cas où elle s'est perdue
    return;
  }
  createPeer(id, reason);
}

function deviceName() {
  const ua = navigator.userAgent;
  const m = ua.match(/Android [\d.]+; ([^;)]+)/);
  if (m) return m[1].replace(/ Build.*/, '').trim();
  if (/iPhone|iPad/.test(ua)) return 'iPhone/iPad';
  return navigator.platform || 'navigateur';
}

function updatePill() {
  let cls = 'wait', text;
  const connected = [...peers.values()].filter((p) => p.pc.connectionState === 'connected').length;
  if (signaling.replaced) { cls = 'bad'; text = 'Remplacée par un autre appareil'; }
  else if (!videoTrack || videoTrack.readyState !== 'live') { cls = 'bad'; text = 'Caméra arrêtée'; }
  else if (signaling.state !== 'open') { cls = 'bad'; text = 'Serveur injoignable, reconnexion…'; }
  else if (connected > 0) { cls = 'ok'; text = connected === 1 ? 'En direct vers OBS' : `En direct vers ${connected} affichages`; }
  else if (peers.size > 0) { text = 'Connexion à OBS…'; }
  else { text = 'Prêt, en attente d\'OBS'; }
  pill.className = 'pill ' + cls;
  pill.textContent = `${text} · ${cam}`;
}

// ---------- Statistiques ----------
setInterval(async () => {
  const p = [...peers.values()].find((x) => x.pc.connectionState === 'connected');
  if (!p) {
    const t = videoTrack && videoTrack.getSettings ? videoTrack.getSettings() : null;
    statsEl.textContent = t && t.width ? `caméra ${t.width}x${t.height} ${Math.round(t.frameRate || 0)} i/s` : '';
    lastStats = null;
    return;
  }
  try {
    const r = await p.pc.getStats();
    let out = null, pair = null, codec = '';
    r.forEach((s) => {
      if (s.type === 'outbound-rtp' && s.kind === 'video') out = s;
      if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s;
    });
    if (!out) return;
    if (out.codecId && r.get(out.codecId)) codec = r.get(out.codecId).mimeType.replace('video/', '');
    const now = out.timestamp;
    let kbps = 0;
    if (lastStats && lastStats.id === out.id) kbps = Math.round(((out.bytesSent - lastStats.bytes) * 8) / (now - lastStats.t));
    lastStats = { id: out.id, bytes: out.bytesSent, t: now };
    const rtt = pair && pair.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : null;
    const limit = { bandwidth: 'Wi-Fi', cpu: 'processeur', none: '' }[out.qualityLimitationReason] ?? out.qualityLimitationReason;
    const info = {
      w: out.frameWidth || 0, h: out.frameHeight || 0, fps: Math.round(out.framesPerSecond || 0),
      kbps, rtt, codec, enc: out.encoderImplementation || '', limit,
    };
    statsEl.textContent =
      `${info.w}x${info.h} ${info.fps} i/s ${codec} ${(kbps / 1000).toFixed(1)} Mb/s` +
      (rtt != null ? ` · ${rtt} ms` : '') +
      (limit ? `\nlimité par : ${limit}` : '');
    signaling.sendRaw({ type: 'stats', stats: info });
  } catch (_) { /* ignore */ }
}, 1000);

// ---------- Écran allumé + retour au premier plan ----------
async function keepAwake() {
  if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
  try {
    if (!wakeLock || wakeLock.released) wakeLock = await navigator.wakeLock.request('screen');
  } catch (_) { /* ignore */ }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  keepAwake();
  if (!videoTrack || videoTrack.readyState !== 'live') retryAcquire('retour à l\'écran');
  else if (!settings.hidePreview) preview.play().catch(() => {});
  if (settings.mic === 'on' && (!audioTrack || audioTrack.readyState !== 'live')) acquireAudio();
});
document.addEventListener('click', keepAwake);

// ---------- Interface ----------
function bindSelect(id, key, onChange) {
  const el = $(id);
  el.value = settings[key];
  el.addEventListener('change', async () => {
    settings[key] = el.value;
    saveSettings();
    try { await onChange(); } catch (e) { showError(cameraErrorText(e)); }
  });
}

async function onCaptureChange() {
  // Résolution / images par seconde : on essaie sans couper la caméra
  if (videoTrack && videoTrack.readyState === 'live') {
    const c = videoConstraints();
    delete c.facingMode; delete c.deviceId;
    try {
      await videoTrack.applyConstraints(c);
      for (const p of peers.values()) applyEncoding(p);
      return;
    } catch (_) { /* on rouvre la caméra */ }
  }
  await acquireVideo();
  for (const p of peers.values()) applyEncoding(p);
}

bindSelect('device', 'device', acquireVideo);
bindSelect('res', 'res', onCaptureChange);
bindSelect('fps', 'fps', onCaptureChange);
bindSelect('bitrate', 'bitrate', async () => { for (const p of peers.values()) await applyEncoding(p); });
bindSelect('priority', 'priority', async () => {
  if (videoTrack) applyContentHint(videoTrack);
  for (const p of peers.values()) await applyEncoding(p);
});
bindSelect('codec', 'codec', async () => { for (const id of [...peers.keys()]) createPeer(id, 'changement de codec'); });
bindSelect('mic', 'mic', acquireAudio);

$('flip').addEventListener('click', async () => {
  const cur = settings.device;
  settings.device = cur === 'facing:user' ? 'facing:environment' : 'facing:user';
  saveSettings();
  $('device').value = settings.device;
  try { await acquireVideo(); } catch (e) { showError(cameraErrorText(e)); }
});

$('torch').addEventListener('change', applyTorch);

const hide = $('hidePreview');
hide.checked = !!settings.hidePreview;
function applyHidePreview() {
  document.body.classList.toggle('preview-hidden', settings.hidePreview);
  if (settings.hidePreview) preview.pause(); else preview.play().catch(() => {});
}
hide.addEventListener('change', () => { settings.hidePreview = hide.checked; saveSettings(); applyHidePreview(); });

const camInput = $('cam');
camInput.value = cam;
camInput.addEventListener('change', () => {
  const v = camInput.value.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
  if (!v || v === cam) { camInput.value = cam; return; }
  localStorage.setItem('webcamobs.cam', v);
  const u = new URL(location.href);
  u.searchParams.set('cam', v);
  location.href = u.toString();
});

function setObsHint(port) {
  $('obsHint').innerHTML =
    `Dans OBS : Source navigateur, URL <code>http://localhost:${port}/view?cam=${cam}</code>. ` +
    'Gardez cette page ouverte et l\'écran allumé.';
}
setObsHint(8080);
fetch('/api/info').then((r) => r.json()).then((i) => setObsHint(i.httpPort)).catch(() => {});

// ---------- Démarrage ----------
(async function start() {
  updatePill();
  if (!window.isSecureContext || !navigator.mediaDevices) {
    showError(cameraErrorText(null));
    return;
  }
  try {
    await acquireVideo();
    await acquireAudio();
  } catch (e) {
    showError(cameraErrorText(e));
    retryAcquire('échec au démarrage');
  }
  applyHidePreview();
  keepAwake();
  updatePill();
  // Les affichages déjà connectés reçoivent maintenant la vraie piste
  for (const p of peers.values()) if (p.videoSender && videoTrack) p.videoSender.replaceTrack(videoTrack).catch(() => {});
})();
