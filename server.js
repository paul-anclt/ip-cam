'use strict';
// Serveur webcam -> OBS
//  - HTTPS (port 8443 par défaut) : page caméra pour le téléphone (getUserMedia exige HTTPS)
//  - HTTP  (port 8080 par défaut) : page à ajouter dans OBS (source navigateur) + tableau de bord
//  - WebSocket /ws sur les deux : signalisation WebRTC (la vidéo, elle, passe en direct téléphone -> OBS)

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { WebSocketServer } = require('ws');
const selfsigned = require('selfsigned');
const QRCode = require('qrcode');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const CERT_DIR = path.join(ROOT, 'certs');

function loadConfig() {
  const defaults = { httpPort: 8080, httpsPort: 8443 };
  try {
    const file = path.join(ROOT, 'config.json');
    if (fs.existsSync(file)) Object.assign(defaults, JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (e) {
    console.warn('config.json illisible, valeurs par défaut utilisées :', e.message);
  }
  if (process.env.HTTP_PORT) defaults.httpPort = Number(process.env.HTTP_PORT);
  if (process.env.HTTPS_PORT) defaults.httpsPort = Number(process.env.HTTPS_PORT);
  return defaults;
}
const config = loadConfig();

// ---------- Adresses IP locales ----------
function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal) continue;
      if (a.address.startsWith('169.254.')) continue; // auto-config sans DHCP
      const virtual = /vEthernet|virtual|vmware|vbox|hyper-v|wsl|docker|loopback|tailscale|zerotier|hamachi|bluetooth/i.test(name);
      let score = virtual ? 0 : 10;
      if (/wi-?fi|wlan|wireless|sans fil/i.test(name)) score += 3;
      if (/ethernet|^eth|^en/i.test(name)) score += 2;
      if (a.address.startsWith('192.168.')) score += 2;
      else if (a.address.startsWith('10.')) score += 1;
      out.push({ name, address: a.address, score });
    }
  }
  return out.sort((x, y) => y.score - x.score);
}

// ---------- Certificat auto-signé (conservé entre deux lancements) ----------
async function getCertificate(ips) {
  fs.mkdirSync(CERT_DIR, { recursive: true });
  const keyFile = path.join(CERT_DIR, 'key.pem');
  const certFile = path.join(CERT_DIR, 'cert.pem');
  const metaFile = path.join(CERT_DIR, 'meta.json');
  try {
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    const covered = ips.every((ip) => meta.ips.includes(ip));
    const valid = new Date(meta.notAfter) > new Date(Date.now() + 7 * 864e5);
    if (covered && valid && fs.existsSync(keyFile) && fs.existsSync(certFile)) {
      return { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) };
    }
  } catch (_) { /* pas encore de certificat */ }

  const allIps = [...new Set(['127.0.0.1', ...ips])];
  const notAfter = new Date(Date.now() + 800 * 864e5);
  const hostname = os.hostname();
  const altNames = [
    { type: 2, value: 'localhost' },
    { type: 2, value: hostname },
    { type: 2, value: `${hostname}.local` },
    ...allIps.map((ip) => ({ type: 7, ip })),
  ];
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'Webcam OBS (local)' }], {
    keySize: 2048,
    algorithm: 'sha256',
    notAfterDate: notAfter,
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames },
    ],
  });
  fs.writeFileSync(keyFile, pems.private);
  fs.writeFileSync(certFile, pems.cert);
  fs.writeFileSync(metaFile, JSON.stringify({ ips: allIps, notAfter: notAfter.toISOString() }, null, 2));
  console.log('Nouveau certificat auto-signé créé (le téléphone demandera de l\'accepter une fois).');
  return { key: pems.private, cert: pems.cert };
}

// ---------- Fichiers statiques ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

function isLocalRequest(req) {
  const ra = req.socket.remoteAddress || '';
  return ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
}

function sendFile(res, file) {
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('Introuvable'); return; }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
}

function json(res, obj) {
  res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function handler(isHttps) {
  return async (req, res) => {
    const url = new URL(req.url, 'http://x');
    let p = url.pathname;

    if (p === '/api/info') {
      return json(res, {
        ips: lanAddresses().map((a) => ({ name: a.name, address: a.address })),
        httpPort: config.httpPort,
        httpsPort: config.httpsPort,
        hostname: os.hostname(),
        rooms: roomSummary(),
      });
    }
    if (p === '/api/qr') {
      const text = url.searchParams.get('text') || '';
      try {
        const svg = await QRCode.toString(text.slice(0, 500), { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
        res.writeHead(200, { 'Content-Type': MIME['.svg'], 'Cache-Control': 'no-store' });
        return res.end(svg);
      } catch (e) {
        res.writeHead(400); return res.end('QR impossible');
      }
    }

    if (p === '/') {
      // Sur le PC : tableau de bord. Depuis un autre appareil : la page caméra.
      if (isLocalRequest(req)) p = '/index.html';
      else if (isHttps) { res.writeHead(302, { Location: '/send' + url.search }); return res.end(); }
      else {
        const host = (req.headers.host || '').split(':')[0];
        res.writeHead(302, { Location: `https://${host}:${config.httpsPort}/send` });
        return res.end();
      }
    }
    if (p === '/send') p = '/send.html';
    if (p === '/view') p = '/view.html';
    if (p === '/dashboard') p = '/index.html';

    // Le téléphone arrive en HTTP : on le renvoie vers HTTPS pour la caméra.
    if (!isHttps && p === '/send.html' && !isLocalRequest(req)) {
      const host = (req.headers.host || '').split(':')[0];
      res.writeHead(302, { Location: `https://${host}:${config.httpsPort}/send${url.search}` });
      return res.end();
    }

    const file = path.normalize(path.join(PUBLIC_DIR, p));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
    sendFile(res, file);
  };
}

// ---------- Signalisation ----------
// rooms : nom de caméra -> { sender: ws|null, viewers: Map(id -> ws) }
const rooms = new Map();
const dashboards = new Set();
const CAM_RE = /^[A-Za-z0-9_-]{1,32}$/;
const ID_RE = /^[A-Za-z0-9_-]{4,64}$/;

function room(cam) {
  let r = rooms.get(cam);
  if (!r) { r = { sender: null, viewers: new Map(), stats: null }; rooms.set(cam, r); }
  return r;
}

function send(ws, obj) {
  if (ws && ws.readyState === 1) {
    try { ws.send(JSON.stringify(obj)); } catch (_) { /* ignore */ }
  }
}

function roomSummary() {
  const list = [];
  for (const [cam, r] of rooms) {
    if (!r.sender && r.viewers.size === 0) continue;
    list.push({
      cam,
      sender: !!r.sender,
      senderInfo: r.sender ? r.sender.info || null : null,
      viewers: r.viewers.size,
      stats: r.sender ? r.stats : null,
    });
  }
  return list.sort((a, b) => a.cam.localeCompare(b.cam));
}

let dashTimer = null;
function notifyDashboards() {
  if (dashTimer) return;
  dashTimer = setTimeout(() => {
    dashTimer = null;
    const msg = { type: 'rooms', rooms: roomSummary() };
    for (const ws of dashboards) send(ws, msg);
  }, 100);
}

function cleanupRoom(cam) {
  const r = rooms.get(cam);
  if (r && !r.sender && r.viewers.size === 0) rooms.delete(cam);
}

function onJoin(ws, msg) {
  if (msg.role === 'dashboard') {
    ws.role = 'dashboard';
    dashboards.add(ws);
    send(ws, { type: 'rooms', rooms: roomSummary() });
    return;
  }
  const cam = String(msg.cam || '');
  const id = String(msg.id || '');
  if (!CAM_RE.test(cam) || !ID_RE.test(id) || (msg.role !== 'sender' && msg.role !== 'viewer')) {
    send(ws, { type: 'error', message: 'Paramètres invalides' });
    return ws.close();
  }
  ws.role = msg.role; ws.cam = cam; ws.id = id;
  const r = room(cam);

  if (msg.role === 'sender') {
    ws.info = { device: String(msg.device || '').slice(0, 80) };
    if (r.sender && r.sender !== ws) {
      // Un seul émetteur par caméra : le plus récent gagne (ex. page rechargée)
      const old = r.sender;
      send(old, { type: 'replaced' });
      old.replaced = true;
      old.terminate();
    }
    r.sender = ws;
    send(ws, { type: 'joined', role: 'sender', viewers: [...r.viewers.keys()] });
    for (const [vid, v] of r.viewers) send(v, { type: 'sender-joined', id });
    console.log(`[${cam}] caméra connectée (${ws.info.device || 'appareil inconnu'})`);
  } else {
    const old = r.viewers.get(id);
    if (old && old !== ws) { old.replaced = true; old.terminate(); }
    r.viewers.set(id, ws);
    send(ws, { type: 'joined', role: 'viewer', sender: r.sender ? r.sender.id : null });
    if (r.sender) send(r.sender, { type: 'viewer-joined', id });
    console.log(`[${cam}] affichage connecté (${r.viewers.size} au total)`);
  }
  notifyDashboards();
}

function onLeave(ws) {
  if (ws.role === 'dashboard') { dashboards.delete(ws); return; }
  if (!ws.cam) return;
  const r = rooms.get(ws.cam);
  if (!r) return;
  if (ws.role === 'sender' && r.sender === ws) {
    r.sender = null;
    r.stats = null;
    for (const v of r.viewers.values()) send(v, { type: 'sender-left', id: ws.id });
    console.log(`[${ws.cam}] caméra déconnectée`);
  } else if (ws.role === 'viewer' && r.viewers.get(ws.id) === ws) {
    r.viewers.delete(ws.id);
    if (r.sender) send(r.sender, { type: 'viewer-left', id: ws.id });
    console.log(`[${ws.cam}] affichage déconnecté (${r.viewers.size} restant)`);
  }
  cleanupRoom(ws.cam);
  notifyDashboards();
}

function onMessage(ws, raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch (_) { return; }
  if (!msg || typeof msg !== 'object') return;
  ws.lastSeen = Date.now();

  switch (msg.type) {
    case 'ping':
      return send(ws, { type: 'pong', t: msg.t });
    case 'join':
      return onJoin(ws, msg);
    case 'signal': {
      if (!ws.cam) return;
      const r = rooms.get(ws.cam);
      if (!r) return;
      if (ws.role === 'sender' && r.sender === ws) {
        send(r.viewers.get(String(msg.to)), { type: 'signal', from: ws.id, data: msg.data });
      } else if (ws.role === 'viewer') {
        send(r.sender, { type: 'signal', from: ws.id, data: msg.data });
      }
      return;
    }
    case 'stats': {
      if (ws.role !== 'sender') return;
      const r = rooms.get(ws.cam);
      if (r && r.sender === ws && msg.stats && typeof msg.stats === 'object') {
        r.stats = msg.stats;
        notifyDashboards();
      }
      return;
    }
  }
}

const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.lastSeen = Date.now();
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (data) => onMessage(ws, data.toString()));
  ws.on('close', () => onLeave(ws));
  ws.on('error', () => {});
});

// Détection des connexions mortes (téléphone parti sans prévenir)
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch (_) { /* ignore */ }
  }
}, 4000);

function attachUpgrade(server) {
  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url, 'http://x');
    if (pathname !== '/ws') { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
}

// ---------- Démarrage ----------
async function main() {
  const addrs = lanAddresses();
  const tls = await getCertificate(addrs.map((a) => a.address));

  const httpServer = http.createServer(handler(false));
  const httpsServer = https.createServer(tls, handler(true));
  for (const s of [httpServer, httpsServer]) {
    s.keepAliveTimeout = 5000;
    attachUpgrade(s);
    s.on('error', (e) => {
      if (e.code === 'EADDRINUSE') {
        console.error(`\nLe port ${e.port} est déjà utilisé. Le serveur tourne peut-être déjà, ou changez le port dans config.json.`);
      } else console.error(e);
      process.exit(1);
    });
  }
  await new Promise((ok) => httpServer.listen(config.httpPort, '0.0.0.0', ok));
  await new Promise((ok) => httpsServer.listen(config.httpsPort, '0.0.0.0', ok));

  const line = '─'.repeat(64);
  console.log(`\n${line}\n  Webcam -> OBS : serveur démarré\n${line}`);
  console.log(`  Tableau de bord (sur ce PC) : http://localhost:${config.httpPort}/`);
  console.log(`\n  Sur le téléphone (même Wi-Fi), ouvrir dans Chrome :`);
  for (const a of addrs) console.log(`     https://${a.address}:${config.httpsPort}/send   (${a.name})`);
  console.log(`\n  Dans OBS, ajouter une "Source navigateur" avec l'URL :`);
  console.log(`     http://localhost:${config.httpPort}/view?cam=telephone`);
  console.log(`\n  Le QR code à scanner est sur le tableau de bord.`);
  console.log(`  Laisser cette fenêtre ouverte. Ctrl+C pour arrêter.\n${line}\n`);
  if (!addrs.length) console.log('  Attention : aucune adresse réseau détectée. Le PC est-il connecté au Wi-Fi/Ethernet ?\n');

  if (process.argv.includes('--open') && process.platform === 'win32') {
    require('child_process').exec(`start "" "http://localhost:${config.httpPort}/"`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
