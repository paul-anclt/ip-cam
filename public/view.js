'use strict';
// Page à mettre dans OBS (source navigateur).
// Paramètres d'URL :
//   cam=telephone   nom de la caméra (doit correspondre à celui choisi sur le téléphone)
//   fit=cover       remplir le cadre (rogne) au lieu de tout afficher
//   mirror=1        effet miroir
//   status=1        affiche l'état de la connexion (pour régler, à enlever ensuite)
//   placeholder=1   affiche un texte quand aucune image n'a encore été reçue
//   audio=1         joue le son du téléphone (si le micro est activé sur le téléphone)

const params = new URLSearchParams(location.search);
const cam = (params.get('cam') || 'telephone').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'telephone';
const myId = sessionStorage.getItem('viewerId') || randomId();
sessionStorage.setItem('viewerId', myId);
const wantAudio = params.get('audio') === '1';

if (params.get('fit') === 'cover') document.body.classList.add('cover');
if (params.get('mirror') === '1') document.body.classList.add('mirror');
if (params.get('status') === '1') document.body.classList.add('show-status');
const showPlaceholder = params.get('placeholder') === '1';
document.getElementById('placeholder').textContent = `En attente de la caméra « ${cam} »…`;

const stage = document.getElementById('stage');
const statusEl = document.getElementById('status');

let pc = null;
let pcId = null;
let senderPresent = false;
let currentVideo = null; // vidéo affichée (garde la dernière image pendant une coupure)
let gotFirstFrame = false;
const candidates = new CandidateQueue();
let lastFrames = 0;
let lastFramesChange = Date.now();
let lastRestartAsk = 0;
let statsLine = '';

const signaling = new Signaling({
  join: { role: 'viewer', cam, id: myId },
  onState: () => updateStatus(),
  onMessage: handleMessage,
});

function updateStatus() {
  const ws = signaling.state === 'open' ? 'serveur OK' : 'serveur : reconnexion…';
  const cam = !senderPresent ? 'caméra absente' : (pc ? `vidéo : ${pc.connectionState}` : 'caméra présente');
  statusEl.textContent = `${ws} | ${cam}${statsLine ? '\n' + statsLine : ''}`;
  document.body.classList.toggle('placeholder', showPlaceholder && !gotFirstFrame);
}

function closePc() {
  if (pc) {
    pc.ontrack = pc.onicecandidate = pc.onconnectionstatechange = null;
    try { pc.close(); } catch (_) { /* ignore */ }
  }
  pc = null;
  pcId = null;
}

function handleMessage(msg) {
  switch (msg.type) {
    case 'joined':
      senderPresent = !!msg.sender;
      break;
    case 'sender-joined':
      senderPresent = true;
      break;
    case 'sender-left':
      // On garde la dernière image affichée ; la vidéo reprendra au retour du téléphone
      senderPresent = false;
      break;
    case 'signal':
      handleSignal(msg.data);
      break;
  }
  updateStatus();
}

async function handleSignal(data) {
  if (!data) return;
  if (data.kind === 'offer') {
    if (data.pcId !== pcId) {
      closePc();
      createPc(data.pcId);
    }
    const myPc = pc;
    try {
      await myPc.setRemoteDescription({ type: 'offer', sdp: data.sdp });
      tuneReceivers(myPc);
      const answer = await myPc.createAnswer();
      await myPc.setLocalDescription(answer);
      if (myPc !== pc) return;
      signaling.signal(null, { kind: 'answer', pcId: data.pcId, sdp: myPc.localDescription.sdp });
      await candidates.flush(myPc, data.pcId);
    } catch (e) {
      console.warn('Offre refusée', e);
      askRestart('offer-error');
    }
  } else if (data.kind === 'candidate') {
    if (pc && data.pcId === pcId && pc.remoteDescription) {
      try { await pc.addIceCandidate(data.candidate); } catch (_) { /* ignore */ }
    } else {
      candidates.push(data.pcId, data.candidate);
    }
  }
}

function createPc(id) {
  pcId = id;
  pc = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' });
  const myPc = pc;
  lastFrames = 0;
  lastFramesChange = Date.now();
  myPc.onicecandidate = (ev) => {
    if (ev.candidate && myPc === pc) signaling.signal(null, { kind: 'candidate', pcId: id, candidate: ev.candidate.toJSON() });
  };
  myPc.onconnectionstatechange = () => updateStatus();
  myPc.ontrack = (ev) => {
    tuneReceivers(myPc);
    if (ev.track.kind !== 'video' && !wantAudio) return;
    const stream = ev.streams[0] || new MediaStream([ev.track]);
    if (ev.track.kind === 'video') showStream(stream);
  };
}

// Latence minimale : on demande au navigateur de ne pas garder de tampon
function tuneReceivers(p) {
  for (const r of p.getReceivers()) {
    try { if ('jitterBufferTarget' in r) r.jitterBufferTarget = 0; } catch (_) { /* ignore */ }
    try { r.playoutDelayHint = 0; } catch (_) { /* ignore */ }
  }
}

// Double tampon : la nouvelle vidéo ne remplace l'ancienne qu'à sa première image,
// pour ne jamais afficher de noir pendant une reconnexion.
function showStream(stream) {
  if (currentVideo && currentVideo.srcObject === stream) return;
  const v = document.createElement('video');
  v.autoplay = true;
  v.playsInline = true;
  v.muted = !wantAudio;
  v.style.visibility = 'hidden';
  v.srcObject = stream;
  stage.appendChild(v);

  let swapped = false;
  const swap = () => {
    if (swapped) return;
    swapped = true;
    v.style.visibility = 'visible';
    const old = currentVideo;
    currentVideo = v;
    gotFirstFrame = true;
    if (old && old !== v) { old.srcObject = null; old.remove(); }
    updateStatus();
  };
  if ('requestVideoFrameCallback' in v) v.requestVideoFrameCallback(() => swap());
  else v.addEventListener('playing', swap, { once: true });
  v.addEventListener('loadeddata', () => setTimeout(swap, 500), { once: true });

  v.play().catch(() => {
    // Lecture auto bloquée (son) : on rejoue en muet
    v.muted = true;
    v.play().catch(() => {});
  });
  // Si la vidéo se met en pause (onglet caché, etc.), on relance
  v.addEventListener('pause', () => { if (v === currentVideo) v.play().catch(() => {}); });
}

function askRestart(reason) {
  if (!senderPresent || signaling.state !== 'open') return;
  if (Date.now() - lastRestartAsk < 4000) return;
  lastRestartAsk = Date.now();
  console.log('Demande de reconnexion vidéo :', reason);
  signaling.signal(null, { kind: 'restart', reason });
}

// Surveillance : si plus aucune image n'arrive alors que la caméra est là, on relance
setInterval(async () => {
  if (!senderPresent) { statsLine = ''; updateStatus(); return; }
  if (!pc) {
    if (Date.now() - lastFramesChange > 3000) askRestart('no-pc');
    return;
  }
  if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
    askRestart(pc.connectionState);
    return;
  }
  try {
    const stats = await pc.getStats();
    let frames = 0, fps = 0, w = 0, h = 0, jitter = null, codec = '';
    let codecId = null;
    stats.forEach((s) => {
      if (s.type === 'inbound-rtp' && s.kind === 'video') {
        frames = s.framesDecoded || 0;
        fps = s.framesPerSecond || 0;
        w = s.frameWidth || 0;
        h = s.frameHeight || 0;
        codecId = s.codecId;
        if (s.jitterBufferEmittedCount) jitter = Math.round(1000 * s.jitterBufferDelay / s.jitterBufferEmittedCount);
      }
    });
    if (codecId && stats.get(codecId)) codec = stats.get(codecId).mimeType.replace('video/', '');
    statsLine = frames ? `${w}x${h} ${Math.round(fps)} i/s ${codec}${jitter != null ? ` tampon ${jitter} ms` : ''}` : '';
    if (frames !== lastFrames) { lastFrames = frames; lastFramesChange = Date.now(); }
    else if (Date.now() - lastFramesChange > 4000 && pc.connectionState !== 'connecting') {
      askRestart('frozen');
    }
  } catch (_) { /* ignore */ }
  updateStatus();
}, 1000);

updateStatus();
