'use strict';
// Connexion de signalisation qui se reconnecte toute seule.

function randomId(len = 12) {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const a = new Uint8Array(len);
  crypto.getRandomValues(a);
  return Array.from(a, (x) => chars[x % chars.length]).join('');
}

class Signaling {
  // opts : { join: {...}, onMessage(msg), onState(state) }  état : 'connecting' | 'open' | 'closed'
  constructor(opts) {
    this.opts = opts;
    this.ws = null;
    this.state = 'closed';
    this.retry = 0;
    this.timer = null;
    this.pingTimer = null;
    this.lastRx = 0;
    this.rtt = null;
    setTimeout(() => this.connect(), 0);
    // Reconnexion immédiate quand le réseau ou l'écran revient
    window.addEventListener('online', () => this.kick());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.kick();
    });
  }

  url() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${location.host}/ws`;
  }

  setState(s) {
    if (this.state === s) return;
    this.state = s;
    if (this.opts.onState) this.opts.onState(s);
  }

  connect() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      old.onopen = old.onclose = old.onmessage = old.onerror = null;
      try { old.close(); } catch (_) { /* ignore */ }
    }
    this.setState('connecting');
    let ws;
    try { ws = new WebSocket(this.url()); } catch (_) { return this.scheduleReconnect(); }
    this.ws = ws;
    // Si la connexion n'aboutit pas vite, on recommence
    const openTimeout = setTimeout(() => { if (ws.readyState !== 1) this.drop(ws); }, 4000);

    ws.onopen = () => {
      clearTimeout(openTimeout);
      this.retry = 0;
      this.lastRx = Date.now();
      this.sendRaw(Object.assign({ type: 'join' }, this.opts.join));
      this.setState('open');
      this.startPing();
    };
    ws.onmessage = (ev) => {
      this.lastRx = Date.now();
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      if (msg.type === 'pong') {
        if (msg.t) this.rtt = Date.now() - msg.t;
        return;
      }
      if (msg.type === 'replaced') { this.replaced = true; }
      this.opts.onMessage(msg);
    };
    ws.onclose = () => { clearTimeout(openTimeout); this.drop(ws); };
    ws.onerror = () => {};
  }

  drop(ws) {
    if (ws !== this.ws) return;
    this.stopPing();
    this.ws = null;
    ws.onopen = ws.onclose = ws.onmessage = ws.onerror = null;
    try { ws.close(); } catch (_) { /* ignore */ }
    this.setState('closed');
    this.scheduleReconnect();
  }

  scheduleReconnect() {
    if (this.timer) return;
    // Réseau local : on réessaie vite (300 ms, puis jusqu'à 2 s maximum)
    const delay = Math.min(300 * Math.pow(1.6, this.retry++), 2000);
    this.timer = setTimeout(() => { this.timer = null; this.connect(); }, delay);
  }

  kick() {
    if (this.state !== 'open') { this.retry = 0; this.connect(); }
    else this.sendRaw({ type: 'ping', t: Date.now() });
  }

  startPing() {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      if (!this.ws) return;
      // Pas de réponse depuis 5 s : la connexion est morte même si le navigateur ne le sait pas
      if (Date.now() - this.lastRx > 5000) return this.drop(this.ws);
      this.sendRaw({ type: 'ping', t: Date.now() });
    }, 1500);
  }

  stopPing() {
    clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  sendRaw(obj) {
    if (this.ws && this.ws.readyState === 1) {
      this.ws.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }

  signal(to, data) {
    return this.sendRaw({ type: 'signal', to, data });
  }
}

// Ajoute les candidats ICE qui arrivent avant la description distante
class CandidateQueue {
  constructor() { this.items = []; }
  push(pcId, c) { this.items.push({ pcId, c }); if (this.items.length > 200) this.items.shift(); }
  async flush(pc, pcId) {
    const mine = this.items.filter((x) => x.pcId === pcId);
    this.items = this.items.filter((x) => x.pcId !== pcId);
    for (const x of mine) { try { await pc.addIceCandidate(x.c); } catch (_) { /* ignore */ } }
  }
  clear() { this.items = []; }
}
