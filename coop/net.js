/* net.js — HHCNet: room-code peer-to-peer transport for ハッピーホストクラブ co-op.
 *
 * Transport: PeerJS (WebRTC data channel) + PeerJS public broker (0.peerjs.com) used ONLY for signaling.
 * 4-digit room code  ->  PeerJS peer id "hhc-coop-" + code.  The host registers that id; the guest dials it.
 * Because the broker refuses duplicate ids ("unavailable-id"), a code collision is detected for free and the
 * host simply picks another code.  No server of our own is needed (static hosting / GitHub Pages OK).
 *
 * Exposes window.HHCNet = { Net, loadPeerJS, CODE_PREFIX, version }.
 * Net is a tiny emitter:   net.on('status'|'open'|'peer-lost'|'peer-back'|'peer-left'|'msg'|'latency'|'error', fn)
 *   status values: idle, connecting, waiting (host: room open, no guest), connected, reconnecting, closed
 * Wire protocol (JSON objects, field k = kind):
 *   hello{v,sid,name} guest->host   welcome{v,role:1} host->guest   full{} host->guest (room busy)
 *   ping{t} / pong{t}   heartbeat + RTT        bye{reason?} graceful leave, bye-ack{} acknowledges Home
 *   anything else is application traffic delivered through 'msg' (see coop.js: in, snap)
 */
(function (root) {
  'use strict';
  const VERSION = 1;
  const CODE_PREFIX = 'hhc-coop-';
  const PEERJS_SRCS = [root.document?.currentScript?.src ? new URL('vendor/peerjs.min.js', root.document.currentScript.src).href : 'vendor/peerjs.min.js',
    'https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js',
    'https://cdn.jsdelivr.net/npm/peerjs@1.5.4/dist/peerjs.min.js'];
  const rnd = n => Math.floor(Math.random() * n);
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  let peerjsPromise = null;
  function loadPeerJS(srcs) {
    if (root.Peer) return Promise.resolve(root.Peer);
    if (peerjsPromise) return peerjsPromise;
    const list = (srcs || PEERJS_SRCS).slice();
    peerjsPromise = new Promise((resolve, reject) => {
      const next = () => {
        const src = list.shift();
        if (!src) { peerjsPromise = null; return reject(new Error('PeerJS を読み込めません')); }
        const s = document.createElement('script');
        s.src = src; s.async = true;
        s.onload = () => root.Peer ? resolve(root.Peer) : next();
        s.onerror = () => { s.remove(); next(); };
        document.head.appendChild(s);
      };
      next();
    });
    return peerjsPromise;
  }

  // Loopback-only test transport. It substitutes for PeerJS below the Net handshake,
  // so both transports exercise the same room, heartbeat and reconnect logic.
  class LocalConnection extends EventTarget {
    constructor(peer, remote, id) {
      super();
      this.peer = peer;
      this.remote = remote;
      this.id = id;
      this.open = false;
    }
    on(event, fn) { this.addEventListener(event, e => fn(e.detail)); }
    emit(event, detail) { this.dispatchEvent(new CustomEvent(event, { detail })); }
    send(payload) { this.peer.post(this, 'data', payload); }
    ready() { this.open = true; this.emit('open'); }
    close(notify = true) {
      if (!this.peer.links.delete(this.id)) return;
      if (notify) this.peer.post(this, 'close');
      this.open = false;
      this.emit('close');
    }
  }

  class LocalPeer extends EventTarget {
    constructor(id = crypto.randomUUID()) {
      super();
      this.id = id;
      this.links = new Map();
      this.channel = new BroadcastChannel('hhc-coop-loopback');
      this.channel.onmessage = ({ data }) => this.receive(data);
      navigator.locks.request('hhc-coop-peer-' + id, { ifAvailable: true }, lock => {
        if (this.destroyed) return;
        if (!lock) return this.emit('error', { type: 'unavailable-id' });
        return new Promise(resolve => {
          this.release = resolve;
          this.emit('open');
        });
      });
    }
    on(event, fn) { this.addEventListener(event, e => fn(e.detail)); }
    emit(event, detail) { this.dispatchEvent(new CustomEvent(event, { detail })); }
    post(link, kind, payload) {
      this.channel.postMessage({ from: this.id, to: link.remote, id: link.id, kind, payload });
    }
    connect(remote) {
      const link = new LocalConnection(this, remote, crypto.randomUUID());
      this.links.set(link.id, link);
      this.post(link, 'connect');
      return link;
    }
    receive({ from, to, id, kind, payload }) {
      if (to !== this.id || !this.release) return;
      if (kind === 'connect') {
        const link = new LocalConnection(this, from, id);
        this.links.set(id, link);
        this.emit('connection', link);
        this.post(link, 'accept');
        link.ready();
        return;
      }
      const link = this.links.get(id);
      if (!link || link.remote !== from) return;
      if (kind === 'accept') link.ready();
      if (kind === 'data') link.emit('data', payload);
      if (kind === 'close') link.close(false);
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      for (const link of this.links.values()) link.close();
      this.channel.close();
      this.release?.();
    }
  }

  const loopback = () => ['localhost', '127.0.0.1'].includes(location.hostname);
  function testOptions() {
    if (!loopback()) return {};
    const q = new URLSearchParams(location.search);
    const localBroker = /^(localhost|127\.0\.0\.1):(\d+)$/.exec(q.get('broker'));
    return {
      transport: q.get('transport'),
      broker: localBroker ? { host: localBroker[1], port: +localBroker[2], path: '/', secure: false } : null,
      iceServers: q.get('ice') === 'none' ? [] : null,
      graceMs: +(q.get('grace') || 15000),
      debug: q.has('debug')
    };
  }

  class Net {
    /** opts: { broker:{host,port,path,secure,key}|null (null = PeerJS public cloud), iceServers?:[], name?:string,
     *          heartbeatMs=1000, deadMs=4500 (no traffic -> link considered lost), graceMs=15000 (reconnect window),
     *          joinTimeoutMs=10000, debug } */
    constructor(opts = {}) {
      this.o = Object.assign({ broker: null, iceServers: null, roomPrefix: CODE_PREFIX, name: '', heartbeatMs: 1000, deadMs: 4500, graceMs: 15000, joinTimeoutMs: 10000, debug: false }, opts);
      this.h = {};
      this.role = null;          // 'host' | 'guest'
      this.code = null;
      this.status = 'idle';
      this.latency = null;       // smoothed RTT ms
      this.sid = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2)) ;
      this.peerSid = null;
      this.peer = null; this.conn = null;
      this.lastRx = 0; this.sent = 0; this.recv = 0;
      this._timers = {}; this._closing = false; this._graceStart = 0; this.awayUntil = 0;
      this._visibility = () => this._raw({ k: document.hidden ? 'away' : 'back' });
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this._visibility);
    }
    on(ev, fn) { (this.h[ev] = this.h[ev] || []).push(fn); return this; }
    off(ev, fn) { this.h[ev] = (this.h[ev] || []).filter(f => f !== fn); }
    emit(ev, a, b) { for (const f of (this.h[ev] || []).slice()) { try { f(a, b); } catch (e) { console.error('[HHCNet] handler ' + ev + ': ' + (e && e.stack || e)); } } }
    log(...a) { if (this.o.debug) console.log('[HHCNet]', this.role || '', ...a); }
    setStatus(s) { if (this.status !== s) { this.status = s; this.log('status', s); this.emit('status', s); } }

    peerClass() { return this.o.transport === 'bc' && loopback() ? Promise.resolve(LocalPeer) : loadPeerJS(); }

    peerOpts() {
      const po = { debug: this.o.debug ? 3 : 0 };
      if (this.o.broker) Object.assign(po, this.o.broker);
      po.config = { iceServers: this.o.iceServers || [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:global.stun.twilio.com:3478' }] };
      return po;
    }

    // ---------------------------------------------------------------- host
    async createRoom() {
      this.role = 'host'; this._closing = false; this.setStatus('connecting');
      const Peer = await this.peerClass();
      if (this._closing) throw new Error('closed');
      for (let attempt = 0; attempt < 10; attempt++) {
        const code = String(rnd(10000)).padStart(4, '0');
        try { await this._hostRegister(Peer, code); this.code = code; break; }
        catch (e) {
          if (this._closing) throw e;
          if (e && e.type === 'unavailable-id') { this.log('code taken', code); continue; }
          this.setStatus('closed'); this.emit('error', { code: 'broker', message: '部屋サーバーに接続できません', cause: e }); throw e;
        }
      }
      if (!this.code) { this.setStatus('closed'); const e = new Error('部屋コードを確保できません'); this.emit('error', { code: 'no-code', message: e.message }); throw e; }
      if (this._closing) throw new Error('closed');
      this.setStatus('waiting');
      this._startHeartbeat();
      return this.code;
    }
    _hostRegister(Peer, code) {
      return new Promise((resolve, reject) => {
        const peer = new Peer(this.o.roomPrefix + code, this.peerOpts());
        let done = false;
        const finish = () => { done = true; clearTimeout(to); this._cancelOpen = null; };
        const fail = e => {
          if (done) return;
          finish();
          try { peer.destroy(); } catch (x) {}
          reject(e);
        };
        const to = setTimeout(() => fail(Object.assign(new Error('broker timeout'), { type: 'timeout' })), this.o.joinTimeoutMs);
        this._cancelOpen = () => fail(new Error('closed'));
        peer.on('open', () => {
          if (done) return;
          finish();
          this.peer = peer;
          peer.on('connection', c => this._hostAccept(c));
          peer.on('disconnected', () => { if (!this._closing && !peer.destroyed) { this.log('broker lost, reconnecting'); try { peer.reconnect(); } catch (e) {} } });
          peer.on('error', e => { this.log('peer error', e && e.type); if (this.status !== 'closed') this.emit('error', { code: e.type || 'peer', message: String(e && e.message || e) }); });
          resolve();
        });
        peer.on('error', fail);
      });
    }
    _hostAccept(conn) {
      let accepted = false;
      const reject = why => { try { conn.send({ k: 'full', why }); } catch (e) {} setTimeout(() => { try { conn.close(); } catch (e) {} }, 300); };
      conn.on('open', () => { /* wait for hello */ });
      conn.on('data', d => {
        if (!d || typeof d !== 'object') return;
        if (!accepted) {
          if (this._closing || d.k !== 'hello') return;
          if (d.v !== VERSION) return reject('version');
          const sameGuest = this.peerSid && d.sid === this.peerSid;
          if (this.conn && this.conn.open && !sameGuest) return reject('busy');
          if (this.peerSid && !sameGuest) return reject('busy');   // room is reserved for the first guest during the grace window
          accepted = true;
          const reconnect = !!this.peerSid;
          if (this.conn && this.conn !== conn) { this.conn._replaced = true; try { this.conn.close(); } catch (e) {} }
          this.conn = conn; this.peerSid = d.sid; this.peerName = d.name || ''; this.lastRx = now();
          this._graceStart = 0;
          conn.send({ k: 'welcome', v: VERSION, role: 1, sid: this.sid });
          this.setStatus('connected');
          this.emit(reconnect ? 'peer-back' : 'open', { name: this.peerName });
          return;
        }
        this._rx(d);
      });
      conn.on('close', () => { if (conn === this.conn && !conn._replaced && !this._closing) this._linkLost(); });
      conn.on('error', e => this.log('conn error', e));
    }

    // --------------------------------------------------------------- guest
    async joinRoom(code) {
      code = String(code).padStart(4, '0');
      if (!/^\d{4}$/.test(code)) { const e = { code: 'bad-code', message: '4けたの数字を入力してね' }; this.emit('error', e); throw Object.assign(new Error(e.message), e); }
      this.role = 'guest'; this.code = code; this._closing = false; this.setStatus('connecting');
      const Peer = await this.peerClass();
      if (this._closing) throw new Error('closed');
      try { await this._guestDial(Peer); }
      catch (e) {
        if (this._closing) throw e;
        this.log('join failed', e && e.type, e && e.message);
        this.setStatus('closed');
        const err = e && e.type === 'peer-unavailable' ? { code: 'no-room', message: 'その部屋は見つかりません' }
          : e && e.type === 'busy' ? { code: 'busy', message: 'その部屋はもう満員です' }
          : e && e.type === 'version' ? { code: 'version', message: 'ゲームのバージョンが違います' }
          : { code: e && e.type || 'connect', message: '接続できませんでした' };
        this.emit('error', err); this._teardown(); throw Object.assign(new Error(err.message), err);
      }
      if (!this._closing) this._startHeartbeat();
      return this.code;
    }
    _guestDial(Peer) {
      return new Promise((resolve, reject) => {
        const peer = new Peer(undefined, this.peerOpts());
        let done = false;
        const finish = () => { done = true; clearTimeout(to); this._cancelOpen = null; };
        const fail = e => {
          if (done) return;
          finish();
          try { peer.destroy(); } catch (x) {}
          reject(e);
        };
        const to = setTimeout(() => fail(Object.assign(new Error('timeout'), { type: 'timeout' })), this.o.joinTimeoutMs);
        this._cancelOpen = () => fail(new Error('closed'));
        peer.on('error', fail);
        peer.on('open', () => {
          if (done) return;
          const conn = peer.connect(this.o.roomPrefix + this.code, { reliable: true, serialization: 'binary' });
          conn.on('open', () => conn.send({ k: 'hello', v: VERSION, sid: this.sid, name: this.o.name }));
          conn.on('data', d => {
            if (!d || typeof d !== 'object') return;
            if (d.k === 'welcome') {
              if (done) return;
              finish();
              const reconnect = !!this.peerSid; this.peer = peer; this.conn = conn; this.peerSid = d.sid; this.lastRx = now(); this._graceStart = 0;
              peer.on('error', e => this.log('peer error', e && e.type));
              this.setStatus('connected'); this.emit(reconnect ? 'peer-back' : 'open', {});
              return resolve();
            }
            if (d.k === 'full') return fail(Object.assign(new Error(d.why), { type: d.why === 'version' ? 'version' : 'busy' }));
            this._rx(d);
          });
          conn.on('close', () => { if (!done) return fail(Object.assign(new Error('closed'), { type: 'closed' })); if (conn === this.conn && !this._closing) this._linkLost(); });
          conn.on('error', e => this.log('conn error', e));
        });
      });
    }
    async _guestRedial() {
      if (this._redialing || this._closing) return; this._redialing = true;
      try {
        while (!this._closing && this.status === 'reconnecting') {
          if (now() - this._graceStart > this.o.graceMs) break;
          try {
            if (this.peer) { try { this.peer.destroy(); } catch (e) {} this.peer = null; }
            const Peer = await this.peerClass();
            if (this._closing) return;
            await this._guestDial(Peer);
            return;
          }
          catch (e) {
            if (this._closing) return;
            this.log('redial failed', e && e.type);
            if (e && (e.type === 'busy' || e.type === 'version')) break;
            await new Promise(resolve => {
              const retry = setTimeout(() => this._cancelRetry(), 1500);
              this._cancelRetry = () => { clearTimeout(retry); this._cancelRetry = null; resolve(); };
            });
          }
        }
      } finally { this._redialing = false; }
      if (!this._closing && this.status === 'reconnecting') this._gone('timeout');
    }

    // -------------------------------------------------------- common plumbing
    _rx(d) {
      if (d.k === 'bye-ack') { this._ackHome?.(); return; }
      if (this._closing) return;
      this.lastRx = now(); this.recv++;
      switch (d.k) {
        case 'ping': this._raw({ k: 'pong', t: d.t }); break;
        case 'pong': { const rtt = now() - d.t; this.latency = this.latency == null ? rtt : this.latency * .7 + rtt * .3; this.emit('latency', Math.round(this.latency)); break; }
        case 'bye':
          if (d.reason === 'home') this._raw({ k: 'bye-ack' });
          this._gone(d.reason === 'home' || d.reason === 'disconnect' ? d.reason : 'bye');
          break;
        case 'away': this.awayUntil = now() + 60000; this.emit('peer-away', true); break;   // peer tab hidden (timers throttled): allow a longer silence
        case 'back': this.awayUntil = 0; this.emit('peer-away', false); break;
        default: this.emit('msg', d);
      }
    }
    _raw(d) { const c = this.conn; if (c && c.open) { try { c.send(d); this.sent++; return true; } catch (e) { this.log('send fail', e); } } return false; }
    /** Send application message (object with string field k). Returns false if link is down. */
    send(d) { return this.status === 'connected' && this._raw(d); }

    _startHeartbeat() {
      clearInterval(this._timers.hb);
      this._timers.hb = setInterval(() => {
        if (this.status === 'connected') {
          this._raw({ k: 'ping', t: now() });
          if (now() - this.lastRx > this.o.deadMs + (this.awayUntil > now() ? 60000 : 0)) { this.log('heartbeat dead'); try { this.conn && this.conn.close(); } catch (e) {} this._linkLost(); }
        } else if ((this.status === 'reconnecting') && this.role === 'host' && now() - this._graceStart > this.o.graceMs) this._gone('timeout');
      }, this.o.heartbeatMs);
    }
    _linkLost() {
      if (this.status !== 'connected') return;
      this._graceStart = now();
      this.setStatus('reconnecting'); this.emit('peer-lost', { graceMs: this.o.graceMs });
      if (this.role === 'guest') this._guestRedial();
    }
    _gone(why) {
      if (this.status === 'closed' || this._goneDone) return; this._goneDone = true;
      this.log('peer left', why);
      this.emit('peer-left', { why });
      if (this._closing) return;
      if (this.role === 'host') { this.peerSid = null; this.conn = null; this._goneDone = false; this.setStatus('waiting'); }   // room stays open for a new guest
      else {
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this._visibility);
        this.setStatus('closed'); this._teardown();
      }
    }
    /** Wait briefly for delivery before destroying the data channel. */
    close(reason = 'bye') {
      if (this._closing) return this._closed;
      this._closing = true;
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this._visibility);
      clearInterval(this._timers.hb);
      this._cancelOpen?.();
      this._cancelRetry?.();
      const sent = reason && this._raw({ k: 'bye', reason });
      this._closed = sent ? new Promise(resolve => {
        const finish = () => { clearTimeout(timeout); this._ackHome = null; resolve(); };
        const timeout = setTimeout(finish, reason === 'home' ? 750 : 120);
        if (reason === 'home') this._ackHome = finish;
      }).then(() => this._teardown()) : Promise.resolve(this._teardown());
      this.setStatus('closed');
      return this._closed;
    }
    _teardown() {
      clearInterval(this._timers.hb);
      try { this.conn && this.conn.close(); } catch (e) {}
      try { this.peer && this.peer.destroy(); } catch (e) {}
      this.conn = null; this.peer = null;
    }
    /** Test helper: kill the data channel without telling the peer (simulates a network drop). */
    _debugDrop() { try { this.conn && this.conn.close(); } catch (e) {} }
  }

  root.HHCNet = { Net, loadPeerJS, CODE_PREFIX, version: VERSION, testOptions };
})(typeof window !== 'undefined' ? window : globalThis);
