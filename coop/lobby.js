/* lobby.js — HHCLobby: DOM overlay (not canvas) for creating / joining a 4-digit room.  Designed for 844x390 landscape.
 *
 *   HHCLobby.open({
 *     netOpts: {...},                       // passed to HHCNet.Net (broker override for tests)
 *     name: '森光斗',                        // shown to the other player
 *     onConnected(net, role) {},            // both sides, once linked -> create HHCCoop.Session here
 *     onHostStart(net) {},                  // host pressed 「はじめる」 -> call session.startGame(cfg) and start the stage
 *     onGuestStart(cfg) {},                 // guest received 'start' (lobby closes itself)
 *     onSolo() {}, onHome() {},              // 「ひとりで遊ぶ」 / 「ホームへ戻る」
 *   })  -> { close(), net }
 *   HHCLobby.badge(net)                     // tiny always-on status chip: ping + connection state (returns {el, destroy})
 *   HHCLobby.roomFromURL()                  // '1234' from ?room=1234 (share link) or null
 */
(function (root) {
  'use strict';
  const CSS = `
.hhc-lobby{position:fixed;inset:0;z-index:9999;display:grid;place-items:center;background:rgba(33,23,45,.86);font-family:system-ui,"Hiragino Sans","Noto Sans JP",sans-serif;color:#4b2d43;-webkit-user-select:none;user-select:none;touch-action:manipulation}
.hhc-lobby *{box-sizing:border-box}
.hhc-lobby .panel{width:min(780px,96vw);max-height:94vh;background:#fff8ed;border:3px solid #e3c19a;border-radius:22px;padding:14px 20px;display:flex;flex-direction:column;gap:10px;box-shadow:0 10px 40px rgba(0,0,0,.4)}
.hhc-lobby h1{margin:0;font-size:22px;text-align:center;color:#e97699;letter-spacing:.04em}
.hhc-lobby p{margin:0;font-size:14px;text-align:center;color:#78586d}
.hhc-lobby .menu-actions{flex-wrap:wrap}
.hhc-lobby .row{display:flex;gap:12px;justify-content:center;align-items:stretch}
.hhc-lobby button{font:inherit;font-weight:800;font-size:18px;min-height:52px;min-width:120px;padding:8px 18px;border-radius:16px;border:2px solid #e3c19a;background:#fff;color:#4b2d43;cursor:pointer}
.hhc-lobby button:active{transform:translateY(1px)}
.hhc-lobby button.pri{background:#e97699;border-color:#d4577e;color:#fff}
.hhc-lobby button.mint{background:#53b99b;border-color:#3b9a7e;color:#fff}
.hhc-lobby button.big{flex:1;min-height:92px;font-size:22px}
.hhc-lobby button[disabled]{opacity:.45}
.hhc-lobby .code{font-size:64px;font-weight:900;letter-spacing:.18em;text-align:center;color:#4b2d43;background:#fff;border:3px dashed #e97699;border-radius:18px;padding:2px 16px;font-variant-numeric:tabular-nums}
.hhc-lobby .panel:has(.room-code, .join-code, .who){gap:6px;padding-block:10px}
.hhc-lobby :is(.room-code,.join-code){font-size:46px;line-height:1.1}
.hhc-lobby .keys{display:grid;grid-template-columns:repeat(5,1fr);gap:8px}
.hhc-lobby .keys button{min-width:0;min-height:48px;font-size:22px}
.hhc-lobby .msg{min-height:20px;font-size:14px;text-align:center;font-weight:700}
.hhc-lobby .msg:empty{display:none}
.hhc-lobby .msg.err{color:#d2455f}.hhc-lobby .msg.ok{color:#2f9a7b}
.hhc-lobby .who{display:flex;gap:10px;justify-content:center;font-weight:800}
.hhc-lobby .chip{padding:6px 12px;border-radius:999px;background:#fff;border:2px solid #e3c19a;font-size:15px}
.hhc-lobby .p1{border-color:#e9b746}.hhc-lobby .p2{border-color:#53b99b}
.hhc-lobby .panel{overflow:auto}
.hhc-lobby .panel,.hhc-lobby .panel *{touch-action:pan-y}
.hhc-lobby button.home,.hhc-home-dialog button{background:#fff7eb;border-color:#e0bb96}
dialog.hhc-home-dialog{position:fixed;inset:0;margin:auto;width:min(365px,92vw);padding:24px;border:2px solid #d5a3b9;border-radius:15px;background:#fff3e8;box-shadow:0 4px #60433622}
.hhc-home-dialog::backdrop{background:#2a193783}
.hhc-home-dialog p{font-size:18px;font-weight:900;line-height:1.55;color:#4b2d43;margin:0 0 18px}
.hhc-home-dialog button{min-height:44px;min-width:0;padding:6px 12px;font-size:15px;border-radius:10px;box-shadow:0 2px #60433622}
.hhc-home-dialog button.pri{background:#eb7799;border-color:#be5277}
.hhc-lineup{display:grid;gap:8px}
.hhc-lineup h2{margin:0;color:#4b2d43;font-size:17px}
.hhc-lineup .lineup-bar{display:flex;align-items:center;justify-content:space-between;gap:10px}
.hhc-lineup .lineup-cards{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:7px}
.hhc-lineup .lineup-card{background:#f5eaf8;border:1px solid #d9bbdf;border-radius:12px;text-align:center;padding:3px 2px 5px}
.hhc-lineup .lineup-card img{display:block;width:42px;height:42px;margin:auto}
.hhc-lineup .lineup-name,.hhc-lineup .lineup-role{display:block;font-size:13px;line-height:1.35;overflow-wrap:anywhere}
.hhc-lineup .lineup-role{font-size:12px;color:#78586d}
.hhc-lineup button{min-height:44px;min-width:0;padding:4px 10px;font-size:14px;border-radius:10px}
.hhc-lineup .lineup-form{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.hhc-lineup label{display:flex;align-items:center;gap:5px;font-size:13px;font-weight:700}
.hhc-lineup select{font:inherit;color:inherit;max-width:215px;min-height:44px;background:white;border:1px solid #c698bd;border-radius:8px;padding:3px 6px}
.hhc-lineup .lineup-status{text-align:left}
.hhc-lineup-dialog .panel{width:min(780px,96vw)}
.hhc-badge{position:fixed;right:6px;bottom:6px;z-index:9998;font:700 11px/1 system-ui,sans-serif;padding:4px 8px;border-radius:999px;background:rgba(33,23,45,.72);color:#fff;pointer-events:none}
.hhc-badge i{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:5px;background:#888}
.hhc-badge.good i{background:#53e0a8}.hhc-badge.mid i{background:#f4ce58}.hhc-badge.bad i{background:#ed7a7c}
`;
  function css() { if (document.getElementById('hhc-lobby-css')) return; const s = document.createElement('style'); s.id = 'hhc-lobby-css'; s.textContent = CSS; document.head.appendChild(s); }
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const roomFromURL = () => { const m = /[?&]room=(\d{4})(?:&|$)/.exec(location.search); return m ? m[1] : null; };

  function lineupPanel(mount, { read, edit, close, openEditor }) {
    const section = el('section', 'hhc-lineup');
    section.setAttribute('aria-label', 'ホスト編成');
    mount.appendChild(section);
    let data, selected = 1;
    const makeButton = (label, action, cls = '') => {
      const button = el('button', cls, label);
      button.addEventListener('click', action);
      return button;
    };
    function render() {
      section.replaceChildren();
      const bar = el('div', 'lineup-bar');
      bar.appendChild(el('h2', '', data ? '出勤ホスト ' + data.lineup.length + '/' + data.cap : '出勤ホストを受信中…'));
      if (close) bar.firstChild.textContent = 'ホスト編成　' + bar.firstChild.textContent;
      if (close || openEditor) bar.appendChild(makeButton(close ? 'とじる' : 'ホスト編成', close || openEditor, 'pri'));
      section.appendChild(bar);
      if (data) {
        const cards = el('div', 'lineup-cards');
        for (const host of data.lineup) {
          const card = el('div', 'lineup-card');
          card.dataset.hid = host.id;
          const portrait = el('img');
          portrait.src = host.portrait;
          portrait.alt = '';
          card.append(portrait, el('strong', 'lineup-name', host.name),
            el('span', 'lineup-role', host.role + (host.fixed ? '・固定' : '')));
          cards.appendChild(card);
        }
        section.appendChild(cards);
      }
      if (!edit && !openEditor) section.appendChild(el('p', 'lineup-status', '編成はホスト（1P）が決定します'));
      if (!edit || !data) return;
      const { lineup, owned, cap } = data;
      const form = el('div', 'lineup-form');
      const slot = el('select');
      const count = Math.min(lineup.length + 1, cap);
      for (let i = 1; i < count; i++)
        slot.appendChild(new Option(i + 1 + '枠目 ' + (lineup[i]?.name ?? '空き'), i));
      selected = Math.min(selected, count - 1);
      slot.value = selected;
      const picker = el('select');
      picker.appendChild(new Option('在籍ホストを選ぶ', ''));
      for (const host of owned) picker.appendChild(new Option(host.name + '　' + host.role, host.id));
      const status = el('p', 'lineup-status', '出勤順を変更するか、在籍ホストと入れ替えます。');
      status.setAttribute('role', 'status');
      let saving = false;
      async function change(index, id) {
        if (saving) return;
        saving = true;
        const saved = await edit(index, id);
        saving = false;
        if (!saved) {
          status.textContent = '編成を保存できませんでした。';
          return;
        }
        selected = index;
        data = read();
        render();
        section.querySelector('select')?.focus();
        section.querySelector('[role="status"]').textContent = '編成を保存しました。';
      }
      const swap = makeButton('', () => change(selected, picker.value), 'mint lineup-apply');
      const left = makeButton('前へ', () => change(selected - 1, lineup[selected].id));
      const right = makeButton('後ろへ', () => change(selected + 1, lineup[selected].id));
      const remove = makeButton('外す', () => change(selected, null));
      function update() {
        swap.textContent = lineup[selected] ? '入れ替える' : '追加する';
        swap.disabled = !picker.value || picker.value === lineup[selected]?.id ||
          (!lineup[selected] && lineup.some(host => host.id === picker.value));
        left.disabled = selected <= 1 || selected >= lineup.length;
        right.disabled = selected >= lineup.length - 1;
        remove.disabled = lineup.length <= 2 || selected >= lineup.length;
      }
      slot.addEventListener('change', () => { selected = Number(slot.value); update(); });
      picker.addEventListener('change', update);
      const slotLabel = el('label', '', '出演枠');
      const pickerLabel = el('label', '', '交代・追加');
      slotLabel.appendChild(slot);
      pickerLabel.appendChild(picker);
      form.append(slotLabel, pickerLabel, swap, left, right, remove);
      section.append(form, status);
      update();
    }
    data = read?.();
    render();
    return next => { data = next; render(); };
  }

  function lineupDialog(read, edit) {
    css();
    const overlay = el('div', 'hhc-lobby hhc-lineup-dialog');
    const panel = el('div', 'panel');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-label', 'ホスト編成');
    overlay.appendChild(panel);
    document.body.appendChild(overlay);
    const close = () => overlay.remove();
    lineupPanel(panel, { read, edit, close });
    panel.querySelector('select').focus();
    return close;
  }

  function homeDialog(message, actions, onClose, onCancel) {
    css();
    const dialog = el('dialog', 'hhc-lobby hhc-home-dialog');
    const prompt = el('p', '', message);
    prompt.id = 'hhc-home-message';
    dialog.setAttribute('aria-labelledby', prompt.id);
    const row = el('div', 'row');
    const close = () => { dialog.close(); dialog.remove(); onClose(); };
    for (const [label, action, style] of actions) {
      const button = el('button', style, label);
      button.addEventListener('click', () => { close(); action(); });
      row.appendChild(button);
    }
    dialog.addEventListener('cancel', event => { event.preventDefault(); close(); onCancel?.(); });
    dialog.append(prompt, row);
    document.body.appendChild(dialog);
    dialog.showModal();
    return close;
  }

  function open(o = {}) {
    css();
    const root_ = el('div', 'hhc-lobby'), panel = el('div', 'panel'); root_.appendChild(panel); (o.mount || document.body).appendChild(root_);
    let net = null, closed = false, closeLineup;
    const done = () => { closed = true; closeLineup?.(); root_.remove(); };
    let updateLineup;
    const clear = () => { panel.textContent = ''; updateLineup = null; };
    function showLineup(role) {
      if (o.lineupData) updateLineup = lineupPanel(panel, role === 'host' ?
        { read: o.lineupData, openEditor: () => {
          closeLineup = lineupDialog(o.lineupData, async (slot, id) => {
            if (!await o.editLineup(slot, id)) return false;
            updateLineup?.(o.lineupData());
            return true;
          });
        } } : {});
    }
    const btn = (label, cls, fn) => { const b = el('button', cls, label); b.addEventListener('click', fn); return b; };
    const home = () => btn('ホームへ戻る', 'home', o.onHome);
    const fresh = () => {
      if (net) { try { net.close(); } catch (e) {} }
      const N = root.HHCNet;
      const room = new N.Net(Object.assign({ name: o.name || '' }, o.netOpts || {}));
      net = room;
      room.on('error', e => { if (room === net) setMsg(e.message, 'err'); });
      room.on('latency', ms => { const p = panel.querySelector('[data-ping]'); if (room === net && p) p.textContent = ms + 'ms'; });
      return room;
    };
    let msgEl = null; const setMsg = (t, cls) => { if (msgEl) { msgEl.textContent = t || ''; msgEl.className = 'msg ' + (cls || ''); } };

    function menu() {
      closeLineup?.();
      net?.close(); net = null;
      clear(); panel.appendChild(el('h1', '', '2人プレイ（オンライン）'));
      panel.appendChild(el('p', '', '同じお店を2人のオーナーで一緒に回そう。部屋コード4けたでつながります。'));
      const row = el('div', 'row');
      row.append(btn('部屋をつくる\n（ホスト）', 'big pri', hostRoom), btn('部屋に入る\n（ゲスト）', 'big mint', joinScreen));
      row.querySelectorAll('button').forEach(b => b.style.whiteSpace = 'pre-line');
      panel.appendChild(row);
      msgEl = el('div', 'msg'); panel.appendChild(msgEl);
      const actions = [btn('ひとりで遊ぶ', '', () => { done(); o.onSolo && o.onSolo(); })];
      if (o.onManual) actions.push(btn('説明書', '', o.onManual));
      if (o.onNotice) actions.push(btn('お知らせ', 'home', o.onNotice));
      if (o.onHistory) actions.push(btn('アプデ一覧', 'home', o.onHistory));
      if (o.onHome) actions.unshift(home());
      panel.appendChild(el('div', 'row menu-actions')).append(...actions);
    }
    async function hostRoom() {
      clear(); const room = fresh(); panel.appendChild(el('h1', '', '部屋をつくっています…'));
      msgEl = el('div', 'msg'); panel.appendChild(msgEl);
      const row = el('div', 'row');
      if (o.onHome) row.append(home());
      panel.appendChild(row).appendChild(btn('やめる', '', menu));
      room.on('open', () => { if (room === net) connected('host'); });
      try {
        const code = await room.createRoom();
        if (room !== net || closed || room.status === 'connected') return;
        clear(); panel.appendChild(el('h1', '', 'この番号を相手に伝えてね'));
        panel.appendChild(el('div', 'code room-code', code));
        panel.appendChild(el('p', '', '相手が入るのを待っています…'));
        showLineup('host');
        msgEl = el('div', 'msg'); panel.appendChild(msgEl);
        const row = el('div', 'row');
        const link = new URL(location.href);
        link.searchParams.set('room', code);
        row.append(btn('リンクをコピー', '', async () => { try { if (navigator.share) await navigator.share({ title: 'ハッピーホストクラブ', text: '一緒に遊ぼう！部屋コード ' + code, url: link.href }); else { await navigator.clipboard.writeText(link.href); setMsg('コピーしました', 'ok'); } } catch (e) { setMsg(link.href); } }),
          btn('やめる', '', menu));
        if (o.onHome) row.prepend(home());
        panel.appendChild(row);
      } catch (e) { if (room !== net || closed) return; clear(); panel.appendChild(el('h1', '', '部屋をつくれませんでした')); msgEl = el('div', 'msg err', (e && e.message) || ''); panel.appendChild(msgEl); panel.appendChild(el('div', 'row')).appendChild(btn('もどる', '', menu)); }
    }
    function joinScreen(pre) {
      clear(); panel.appendChild(el('h1', '', '部屋コードを入力'));
      let val = typeof pre === 'string' ? pre : '';
      const disp = el('div', 'code join-code'); const render = () => { disp.textContent = (val + '····').slice(0, 4).split('').join(' '); go.disabled = val.length !== 4; };
      panel.appendChild(disp);
      const keys = el('div', 'keys');
      const add = d => () => { if (val.length < 4) { val += d; render(); } };
      for (const d of '1234567890') keys.appendChild(btn(d, '', add(d)));
      panel.appendChild(keys);
      msgEl = el('div', 'msg'); panel.appendChild(msgEl);
      const row = el('div', 'row');
      const go = btn('入る', 'mint', async () => {
        go.disabled = true; setMsg('つなげています…');
        const room = fresh(); room.on('open', () => { if (room === net) connected('guest'); });
        try { await room.joinRoom(val); } catch (e) { if (room === net) render(); }
      });
      row.append(btn('⌫', '', () => { val = val.slice(0, -1); render(); }), go, btn('もどる', '', menu));
      if (o.onHome) row.prepend(home());
      panel.appendChild(row); render();
      if (val.length === 4) go.click();
    }
    function connected(role) {
      if (closed) return;
      clear(); panel.appendChild(el('h1', '', 'つながりました！'));
      const who = el('div', 'who');
      who.append(el('span', 'chip p1', '🟡 オーナー1（ホスト）'), el('span', 'chip p2', '🟢 オーナー2（ゲスト）'));
      panel.appendChild(who);
      const ping = el('p', '', '通信: '); const pv = el('b', ''); pv.setAttribute('data-ping', ''); pv.textContent = '…'; ping.appendChild(pv); panel.appendChild(ping);
      msgEl = el('div', 'msg'); panel.appendChild(msgEl);
      showLineup(role);
      o.onConnected && o.onConnected(net, role);
      const row = el('div', 'row');
      if (o.onHome) row.append(home());
      if (role === 'host') {
        row.append(btn('はじめる', 'pri', () => { done(); o.onHostStart && o.onHostStart(net); }), btn('やめる', '', menu));
        panel.appendChild(row);
      } else {
        panel.appendChild(el('p', '', 'ホストが始めるのを待っています…'));
        net.on('msg', d => { if (d.k === 'start' && !closed) { done(); o.onGuestStart && o.onGuestStart(d.cfg); } });
        panel.appendChild(row).appendChild(btn('やめる', '', menu));
      }
      net.on('peer-left', () => {
        if (closed) return;
        menu(); setMsg('相手が退出しました', 'err');
      });
    }
    const pre = o.room || (o.useRoomLink === false ? null : roomFromURL());
    if (pre) joinScreen(pre); else menu();
    return { close: done, showLineup(data) { if (!closed) updateLineup?.(data); }, hide() { root_.style.display = 'none'; }, show() { root_.style.display = ''; }, get net() { return net; } };
  }

  /** Always-on connection chip.  net.status + latency. */
  function badge(net, mount) {
    css();
    const b = el('div', 'hhc-badge'); b.append(el('i'), el('span', '', ''));
    (mount || document.body).appendChild(b);
    const upd = () => {
      const ms = net.latency == null ? null : Math.round(net.latency);
      let cls = 'bad', t = '';
      switch (net.status) {
        case 'connected': cls = ms == null ? 'mid' : ms < 120 ? 'good' : ms < 300 ? 'mid' : 'bad'; t = '通信中 ' + (ms == null ? '' : ms + 'ms'); break;
        case 'reconnecting': cls = 'bad'; t = '再接続中…'; break;
        case 'waiting': cls = 'mid'; t = '相手待ち ' + (net.code || ''); break;
        default: t = net.status === 'closed' ? '切断' : '接続中…';
      }
      b.className = 'hhc-badge ' + cls; b.lastChild.textContent = t;
    };
    net.on('status', upd); net.on('latency', upd); upd();
    return { el: b, destroy() { net.off('status', upd); net.off('latency', upd); b.remove(); } };
  }

  root.HHCLobby = { open, badge, roomFromURL, lineupDialog, homeDialog };
})(window);
