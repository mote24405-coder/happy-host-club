/* coop.js — HHCCoop: host-authoritative co-op session on top of HHCNet.
 *
 *   HOST  (player 0): runs the real simulation. Every 1/snapHz s calls game.serialize() and ships only the top-level
 *                     keys that changed (full keyframe every keyEveryMs and after every (re)connect).
 *                     Guest intents arrive as game.dispatch(1, intent).
 *   GUEST (player 1): never simulates. Sends intents via session.input(intent); receives snapshots, buffers them and
 *                     exposes an interpolated view (session.view()) 'interpDelay' ms in the past (x/y lerp).
 *   Peer lost  -> 'mode' event 'degraded' (host keeps running; guest keeps showing last view, input is queued/resent)
 *   Peer left  -> 'mode' event 'solo'.  Host: game.onPeerLeft(1) (second owner removed).  Guest: session.promoteToSolo()
 *                 hands the last full state to the game so the guest can continue alone as the new host.
 *
 *   game adapter (see COOP_SPEC.md):
 *     host : serialize():{[key]:json}   dispatch(playerId,intent)   onPeerJoin?(1)   onPeerLeft?(1)   onPeerBack?(1)
 *     guest: apply(view, meta)  (called by session.frame())   onStart?(cfg)   onHostLeft?(lastState)
 */
(function (root) {
  'use strict';
  const now = () => performance.now();
  const clone = o => (o === undefined ? undefined : JSON.parse(JSON.stringify(o)));

  /** Blend two snapshots: every object that has numeric x,y in both is lerped (teleports > snapDist are not smoothed). */
  function lerpState(a, b, f, snapDist = 420) {
    if (b === null || typeof b !== 'object') return b;
    if (Array.isArray(b)) {
      const byId = Array.isArray(a) && b.length && b[0] && typeof b[0] === 'object' && 'id' in b[0];
      return b.map((e, i) => lerpState(Array.isArray(a) ? (byId ? a.find(o => o && o.id === e.id) : a[i]) : undefined, e, f, snapDist));
    }
    const out = {};
    for (const k in b) out[k] = a && typeof a === 'object' ? lerpState(a[k], b[k], f, snapDist) : b[k];
    if (a && typeof a === 'object' && typeof a.x === 'number' && typeof b.x === 'number' && typeof a.y === 'number' && typeof b.y === 'number') {
      if (Math.hypot(b.x - a.x, b.y - a.y) <= snapDist) { out.x = a.x + (b.x - a.x) * f; out.y = a.y + (b.y - a.y) * f; }
    }
    return out;
  }

  class Session {
    /** opts: {net, game, snapHz=12, interpDelay=110, keyEveryMs=3000, maxIntentAgeMs=5000, autoFrame=false} */
    constructor(opts) {
      Object.assign(this, { snapHz: 12, interpDelay: 110, keyEveryMs: 3000, maxIntentAgeMs: 5000, autoFrame: false }, opts);
      this.role = this.net.role;           // 'host' | 'guest'
      this.playerId = this.role === 'host' ? 0 : 1;
      this.mode = 'coop';                  // coop | degraded | solo
      this.h = {};
      this.seq = 0; this.lastIn = 0;       // guest: last intent seq sent; host: last intent seq applied
      this.pending = [];                   // guest: unacked intents
      this.snapSeq = 0; this.lastSent = {}; this.lastKey = 0; this.needFull = true;
      this.buf = []; this.state = {}; this.clockOff = null; this.lastAck = 0; this.snapIn = 0; this.snapOut = 0; this.bytesOut = 0;
      const n = this.net;
      n.on('msg', d => this._msg(d));
      n.on('peer-lost', () => this._mode('degraded'));
      n.on('peer-back', () => { this.needFull = true; this._resend(); this._mode('coop'); if (this.role === 'host' && this.game.onPeerBack) this.game.onPeerBack(1); });
      n.on('peer-left', () => this._peerLeft());
      n.on('open', () => {   // a (new) guest linked up -- possibly after a previous guest left and we fell back to solo
        this.needFull = true;
        if (this.role === 'host') { this.lastIn = 0; if (this.mode === 'solo') { this.mode = 'coop'; this.emit('mode', 'coop'); } if (this.game.onPeerJoin) this.game.onPeerJoin(1); this.emit('peer-join', 1); }
      });
      // Session is usually created inside the lobby's 'open' handler, so that event already fired: announce the guest ourselves.
      if (this.role === 'host' && n.status === 'connected' && this.game.onPeerJoin) setTimeout(() => this.game.onPeerJoin(1), 0);
    }
    on(ev, fn) { (this.h[ev] = this.h[ev] || []).push(fn); return this; }
    emit(ev, a) { for (const f of (this.h[ev] || []).slice()) { try { f(a); } catch (e) { console.error('[HHCCoop]', ev, e); } } }
    _mode(m) { if (this.mode !== m && this.mode !== 'solo') { this.mode = m; this.emit('mode', m); } }

    start() {
      if (this.role === 'host') {
        this._tick = setInterval(() => this.pump(), 1000 / this.snapHz);
      } else if (this.autoFrame) {
        const loop = () => { if (this._stopped) return; this.frame(); this._raf = requestAnimationFrame(loop); };
        this._raf = requestAnimationFrame(loop);
      }
      return this;
    }
    stop() { this._stopped = true; clearInterval(this._tick); if (this._raf) cancelAnimationFrame(this._raf); }

    /** Host -> guest: one-shot "begin this stage" etc.  Reliable. */
    startGame(cfg) { if (this.role === 'host') { this.needFull = true; this.net.send({ k: 'start', cfg }); } }
    /** Either side: one-shot effect (sfx, score pop, notice).  Reliable, not part of state. */
    event(name, data) { return this.net.send({ k: 'ev', n: name, d: data }); }

    // ------------------------------------------------------------ host side
    pump() {
      if (this.role !== 'host' || this.mode === 'solo' || this.net.status !== 'connected') return;
      const cur = this.game.serialize();
      const t = now();
      const full = this.needFull || t - this.lastKey > this.keyEveryMs;
      const d = {};
      let any = false;
      for (const k in cur) {
        const s = JSON.stringify(cur[k]);
        if (full || this.lastSent[k] !== s) { d[k] = cur[k]; this.lastSent[k] = s; any = true; }
      }
      const del = Object.keys(this.lastSent).filter(k => !(k in cur));
      for (const k of del) { delete this.lastSent[k]; any = true; }
      if (!any && t - (this._lastIdle || 0) < 500) return;
      this._lastIdle = t;
      if (full) { this.lastKey = t; this.needFull = false; }
      const msg = { k: 'snap', n: ++this.snapSeq, ht: Math.round(performance.now()), ack: this.lastIn, full, d, del };
      this.bytesOut += JSON.stringify(msg).length; this.snapOut++;
      this.net.send(msg);
    }
    /** Host's own taps go here (or call game.dispatch(0,...) yourself). */
    localInput(intent) { this.game.dispatch(0, intent); }

    // ----------------------------------------------------------- guest side
    /** Guest: send an intent {type:'tap',id:'table-1'} etc.  Returns seq. */
    input(intent) {
      const rec = { k: 'in', s: ++this.seq, t: Date.now(), i: intent };
      this.pending.push(rec); if (this.pending.length > 40) this.pending.shift();
      this.net.send(rec);
      return rec.s;
    }
    _resend() { if (this.role === 'guest') for (const r of this.pending) this.net.send(r); }

    _msg(d) {
      if (d.k === 'in' && this.role === 'host') {
        if (d.s <= this.lastIn) return;                         // duplicate after reconnect
        if (Date.now() - d.t > this.maxIntentAgeMs) { this.lastIn = d.s; return; }   // stale
        this.lastIn = d.s;
        try { this.game.dispatch(1, d.i); } catch (e) { console.error('[HHCCoop] dispatch', e); }
      } else if (d.k === 'snap' && this.role === 'guest') this._snap(d);
      else if (d.k === 'start' && this.role === 'guest') { this.emit('start', d.cfg); if (this.game.onStart) this.game.onStart(d.cfg); }
      else if (d.k === 'ev') this.emit('event', { name: d.n, data: d.d });
    }
    _snap(d) {
      this.snapIn++;
      if (d.full) this.state = {};
      Object.assign(this.state, d.d); for (const k of d.del || []) delete this.state[k];
      this.lastAck = d.ack; this.pending = this.pending.filter(r => r.s > d.ack);
      const t = now();
      const off = t - d.ht;                                      // host clock -> local clock offset (min filter keeps jitter out)
      this.clockOff = this.clockOff == null ? off : Math.min(this.clockOff + 2, off);   // drifts up slowly so it can recover
      this.buf.push({ ht: d.ht, state: clone(this.state) });
      while (this.buf.length > 30) this.buf.shift();
      this.emit('snapshot', d);
    }
    /** Guest: interpolated state for "now". null until first snapshot. */
    view() {
      if (!this.buf.length) return null;
      const rt = now() - this.clockOff - this.interpDelay;
      const b = this.buf;
      if (rt <= b[0].ht) return b[0].state;
      for (let i = b.length - 1; i > 0; i--) {
        if (b[i - 1].ht <= rt && rt <= b[i].ht) return lerpState(b[i - 1].state, b[i].state, (rt - b[i - 1].ht) / Math.max(1, b[i].ht - b[i - 1].ht));
      }
      return b[b.length - 1].state;                              // starved: hold last
    }
    /** Guest: call once per rendered frame (or set autoFrame). */
    frame() {
      const v = this.view();
      if (v && this.game.apply) this.game.apply(v, { ack: this.lastAck, ping: this.net.latency, mode: this.mode, pending: this.pending.length });
      return v;
    }

    // ------------------------------------------------------------ fallback
    _peerLeft() {
      if (this.mode === 'solo') return;
      this.mode = 'solo'; this.emit('mode', 'solo');
      if (this.role === 'host') { if (this.game.onPeerLeft) this.game.onPeerLeft(1); }
      else if (this.game.onHostLeft) this.game.onHostLeft(clone(this.state));
    }
    /** Guest: take over as host with the last full state (call from the 'solo' handler / onHostLeft). */
    promoteToSolo() { this.stop(); return clone(this.state); }
  }

  root.HHCCoop = { Session, lerpState };
})(typeof window !== 'undefined' ? window : globalThis);
