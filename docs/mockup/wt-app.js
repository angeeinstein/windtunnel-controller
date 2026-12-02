/* App shell for the mockup: header, navigation, routing, modals, keypad, PIN, toasts. */
(function () {
  const $ = (s, r = document) => r.querySelector(s);
  const h = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };
  WT.$ = $; WT.h = h;

  const P = 'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';
  const I = (d) => `<svg viewBox="0 0 24 24" ${P} aria-hidden="true">${d}</svg>`;
  WT.icon = {
    logo: I('<path d="M3 7h11a3 3 0 1 0-3-3"/><path d="M3 12h16a3 3 0 1 1-3 3"/><path d="M3 17h8"/>'),
    tunnel: I('<path d="M4 16a8 8 0 1 1 16 0"/><path d="M12 16l4-5"/><circle cx="12" cy="16" r="1.5"/>'),
    data: I('<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>'),
    seq: I('<path d="M9 6h11M9 12h11M9 18h11"/><path d="M4 6h1M4 12h1M4 18h1"/>'),
    chan: I('<path d="M3 12h3l3-7 4 14 3-7h5"/>'),
    calib: I('<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>'),
    nodes: I('<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/>'),
    system: I('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>'),
    lock: I('<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'),
    unlock: I('<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.5-2"/>'),
    stop: I('<rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor"/>'),
    play: I('<path d="M7 5l12 7-12 7z" fill="currentColor"/>'),
    pause: I('<path d="M8 5v14M16 5v14"/>'),
    plus: I('<path d="M12 5v14M5 12h14"/>'),
    minus: I('<path d="M5 12h14"/>'),
    expand: I('<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>'),
    edit: I('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>'),
    usb: I('<path d="M12 2v14"/><circle cx="12" cy="19" r="2.5"/><path d="M12 12l-4-3V6M12 10l4-3V5"/><rect x="6.5" y="4" width="3" height="2"/><circle cx="16" cy="4" r="1"/>'),
    wifi: I('<path d="M5 12.5a10 10 0 0 1 14 0M8.5 16a5 5 0 0 1 7 0M2 9a15 15 0 0 1 20 0"/><circle cx="12" cy="19.5" r="1"/>'),
    check: I('<path d="M5 12l5 5 9-10"/>'),
    x: I('<path d="M6 6l12 12M18 6L6 18"/>'),
    refresh: I('<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>'),
    export: I('<path d="M12 3v12M7 10l5 5 5-5"/><path d="M5 21h14"/>'),
    zin: I('<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3M11 8v6M8 11h6"/>'),
    zout: I('<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3M8 11h6"/>'),
    flag: I('<path d="M5 21V4M5 4h11l-2 4 2 4H5"/>'),
    bolt: I('<path d="M13 2L4 14h7l-1 8 9-12h-7z"/>'),
  };

  // ---------- formatting ----------
  WT.fmt = function (v, dig = 2) { if (v == null || !isFinite(v)) return '—'; const s = Number(v).toFixed(dig); return WT.display.decimal === ',' ? s.replace('.', ',') : s; };
  WT.vconv = (v) => (WT.display.vunit === 'km/h' ? v * 3.6 : v);
  WT.vback = (v) => (WT.display.vunit === 'km/h' ? v / 3.6 : v);
  WT.vunit = () => WT.display.vunit;
  WT.time = (t, sec = true) => { const d = new Date(t * 1000), p = (n) => String(n).padStart(2, '0'); return `${p(d.getHours())}:${p(d.getMinutes())}${sec ? ':' + p(d.getSeconds()) : ''}`; };
  WT.date = (t) => { const d = new Date(t * 1000); return d.toISOString().slice(0, 10); };
  WT.dur = (s) => { s = Math.max(0, Math.round(s)); const m = Math.floor(s / 60), r = s % 60; return m ? `${m} min ${String(r).padStart(2, '0')} s` : `${r} s`; };
  WT.esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---------- theme ----------
  WT.applyTheme = function () { const r = document.documentElement; if (WT.display.theme === 'auto') r.removeAttribute('data-theme'); else r.setAttribute('data-theme', WT.display.theme); };
  try { const t = localStorage.getItem('wt-theme'); if (t) WT.display.theme = t; } catch (e) {}
  WT.applyTheme();

  // ---------- toasts ----------
  WT.toast = function (msg) { const el = h(`<div class="toast">${WT.esc(msg)}</div>`); $('#toasts').append(el); setTimeout(() => el.remove(), 3200); };
  WT.on('toast', WT.toast);

  // ---------- modals ----------
  WT.modal = function ({ title, body, actions = [], wide = false, onClose }) {
    const scrim = h(`<div class="scrim" role="dialog" aria-modal="true"><div class="modal ${wide ? 'wide' : ''}">
      <div class="mh"><h2>${WT.esc(title)}</h2><span style="flex:1"></span><button class="iconbtn" data-x aria-label="Close">${WT.icon.x}</button></div>
      <div class="mb"></div>${actions.length ? '<div class="mf"></div>' : ''}</div></div>`);
    const close = () => { scrim.remove(); onClose && onClose(); };
    scrim.querySelector('[data-x]').onclick = close;
    scrim.addEventListener('pointerdown', (e) => { if (e.target === scrim) close(); });
    const mb = scrim.querySelector('.mb');
    if (typeof body === 'string') mb.innerHTML = body; else if (body) mb.append(body);
    actions.forEach((a) => { const b = h(`<button class="btn ${a.cls || ''}">${a.label}</button>`); b.onclick = () => a.fn(close, mb); scrim.querySelector('.mf').append(b); });
    $('#overlay').append(scrim);
    return { close, el: mb, root: scrim };
  };
  WT.confirm = function (title, text, okLabel, fn, cls = 'pri') {
    WT.modal({ title, body: `<p style="margin:0">${text}</p>`, actions: [{ label: 'Cancel', fn: (c) => c() }, { label: okLabel, cls, fn: (c) => { c(); fn(); } }] });
  };

  // ---------- numeric keypad ----------
  WT.keypad = function ({ title, unit = '', value = '', min = -Infinity, max = Infinity, dig = 1, hint = '', onOk }) {
    let s = value === '' || value == null ? '' : String(Number(value).toFixed(dig));
    const body = h(`<div class="keypad" style="display:flex;flex-direction:column;gap:12px">
      <div class="disp"><span data-d></span><small>${WT.esc(unit)}</small></div>
      <div class="muted" data-hint style="font-size:14px">${WT.esc(hint || `Range ${min} – ${max} ${unit}`)}</div>
      <div class="keys">${['7', '8', '9', '4', '5', '6', '1', '2', '3', '.', '0', '⌫'].map((k) => `<button data-k="${k}" class="${k === '⌫' ? 'fn' : ''}">${k === '.' ? WT.display.decimal : k}</button>`).join('')}</div></div>`);
    const d = body.querySelector('[data-d]'), hint_ = body.querySelector('[data-hint]');
    const show = () => (d.textContent = (s || '0').replace('.', WT.display.decimal));
    body.querySelectorAll('[data-k]').forEach((b) => (b.onclick = () => {
      const k = b.dataset.k;
      if (k === '⌫') s = s.slice(0, -1); else if (k === '.') { if (!s.includes('.')) s = (s || '0') + '.'; } else if (s.length < 7) s = s === '0' ? k : s + k;
      show();
    }));
    show();
    const m = WT.modal({ title, body, actions: [{ label: 'Clear', fn: () => { s = ''; show(); } }, { label: 'Cancel', fn: (c) => c() }, { label: 'Set', cls: 'pri', fn: (c) => {
      const v = parseFloat(s || '0');
      if (!(v >= min && v <= max)) { hint_.innerHTML = `<span style="color:var(--crit)">Enter a value between ${min} and ${max} ${WT.esc(unit)}.</span>`; return; }
      c(); onOk(v);
    } }] });
    const kd = (e) => { if (!document.body.contains(m.root)) return document.removeEventListener('keydown', kd); if (/^[0-9]$/.test(e.key)) { s += e.key; show(); } else if (e.key === 'Backspace') { s = s.slice(0, -1); show(); } else if (e.key === '.' || e.key === ',') { if (!s.includes('.')) s += '.'; show(); } };
    document.addEventListener('keydown', kd);
  };

  // ---------- admin PIN ----------
  WT.adminUntil = 0;
  WT.isAdmin = () => Date.now() < WT.adminUntil;
  WT.requireAdmin = function (fn, why = 'This change needs the admin PIN.') {
    if (WT.isAdmin()) return fn();
    let pin = '';
    const body = h(`<div style="display:flex;flex-direction:column;gap:12px">
      <p style="margin:0">${WT.esc(why)} Ask the person responsible for the tunnel if you need it.</p>
      <div class="pin-dots">${'<i></i>'.repeat(4)}</div><div class="muted" data-e style="text-align:center;min-height:20px;font-size:14px">Mockup PIN: 1234</div>
      <div class="keys">${['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', '⌫'].map((k) => (k ? `<button data-k="${k}" class="${k === '⌫' ? 'fn' : ''}">${k}</button>` : '<span></span>')).join('')}</div></div>`);
    const dots = body.querySelectorAll('.pin-dots i'), err = body.querySelector('[data-e]');
    const m = WT.modal({ title: 'Admin PIN', body });
    const upd = () => dots.forEach((d, i) => d.classList.toggle('f', i < pin.length));
    body.querySelectorAll('[data-k]').forEach((b) => (b.onclick = () => {
      if (b.dataset.k === '⌫') pin = pin.slice(0, -1); else if (pin.length < 4) pin += b.dataset.k;
      upd();
      if (pin.length === 4) {
        if (pin === '1234') { WT.adminUntil = Date.now() + 10 * 60 * 1000; m.close(); renderTop(); renderNav(); WT.toast('Admin unlocked for 10 minutes'); fn(); }
        else { err.innerHTML = '<span style="color:var(--crit)">Wrong PIN. Try again.</span>'; pin = ''; setTimeout(upd, 250); }
      }
    }));
  };
  WT.lock = () => { WT.adminUntil = 0; renderTop(); renderNav(); WT.toast('Admin locked'); route(); };

  // ---------- header ----------
  function renderTop() {
    const top = $('#top');
    top.innerHTML = `
      <div class="brand">${WT.icon.logo}<div>Wind Tunnel<small>Mockup · simulated data</small></div></div>
      <div class="chips" id="chips"></div>
      <div class="clock" id="clock"></div>
      <button class="lockbtn ${WT.isAdmin() ? 'open' : ''}" id="lockbtn" aria-label="${WT.isAdmin() ? 'Lock admin' : 'Admin PIN'}" title="${WT.isAdmin() ? 'Admin unlocked: tap to lock' : 'Admin PIN'}">${WT.isAdmin() ? WT.icon.unlock : WT.icon.lock}</button>
      <button class="btn-stop" id="stopbtn">${WT.icon.stop}STOP</button>`;
    $('#stopbtn').onclick = () => { WT.stop('user'); WT.toast('Stopped: fan setpoint 0 V'); };
    $('#lockbtn').onclick = () => (WT.isAdmin() ? WT.lock() : WT.requireAdmin(() => route(), 'Unlock admin settings.'));
    updTop();
  }
  function updTop() {
    const chips = $('#chips'); if (!chips) return;
    const C = WT.ctl, n = WT.nodes, u = WT.sys.uplink;
    const fanTxt = C.running ? (C.mode === 'manual' ? `Fan ${WT.fmt(C.u, 0)} % manual` : `Airspeed control · ${WT.fmt(WT.vconv(C.target), 1)} ${WT.vunit()}`) : 'Fan stopped';
    chips.innerHTML = `
      <span class="chip" data-go="tunnel"><i class="dot ${C.running ? 'ok' : ''}"></i>${fanTxt}</span>
      ${n.map((x) => `<span class="chip" data-go="nodes"><i class="dot ${x.online ? 'ok' : 'crit'}"></i>${WT.esc(x.name)}${x.online ? '' : ' · offline'}</span>`).join('')}
      <span class="chip" data-go="data"><i class="dot rec"></i>${WT.recRun ? 'Run: ' + WT.esc(WT.recRun.name) : 'Recording'}</span>
      <span class="chip" data-go="system"><i class="dot ${u.internet ? 'ok' : ''}"></i>${u.internet ? 'Internet via hotspot' : 'Offline'}</span>`;
    chips.querySelectorAll('[data-go]').forEach((c) => (c.onclick = () => (location.hash = c.dataset.go)));
    $('#clock').textContent = WT.time(Date.now() / 1000);
    if (WT.adminUntil && !WT.isAdmin()) { WT.adminUntil = 0; renderTop(); renderNav(); }
    // alarm banner
    let b = $('#alarm');
    if (WT.ctl.alarm && !b) { b = h(`<div class="banner" id="alarm" role="alert"><span></span><button class="btn sm" style="color:#fff;border-color:#fff;background:transparent">Dismiss</button></div>`); b.querySelector('button').onclick = () => { WT.ctl.alarm = null; b.remove(); }; document.body.append(b); }
    if (b) { if (!WT.ctl.alarm) b.remove(); else b.querySelector('span').textContent = WT.ctl.alarm; }
  }

  // ---------- navigation + routing ----------
  const NAV = [
    ['tunnel', 'Tunnel', 'tunnel'], ['data', 'Data', 'data'], ['sequences', 'Sequences', 'seq'], ['channels', 'Channels', 'chan'],
    ['calibration', 'Calibrate', 'calib'], 'sep', ['nodes', 'Nodes', 'nodes', true], ['system', 'System', 'system', true],
  ];
  WT.views = {};
  let current = null, curName = null;
  function renderNav() {
    $('#nav').innerHTML = NAV.map((n) => (n === 'sep' ? '<div class="sep"></div>' :
      `<a href="#${n[0]}" class="${curName === n[0] ? 'on' : ''}" ${curName === n[0] ? 'aria-current="page"' : ''}>${WT.icon[n[2]]}${n[1]}${n[3] && !WT.isAdmin() ? `<span class="lk">${WT.icon.lock}</span>` : ''}</a>`)).join('');
  }
  function route() {
    const name = (location.hash || '#tunnel').slice(1);
    const v = WT.views[name] || WT.views.tunnel;
    if (current && current.destroy) current.destroy();
    curName = WT.views[name] ? name : 'tunnel';
    const main = $('#view'); main.innerHTML = ''; main.scrollTop = 0;
    current = v(main) || {};
    renderNav();
  }
  WT.route = route;
  window.addEventListener('hashchange', route);
  WT.on('tick', () => { updTop(); current && current.tick && current.tick(); });
  WT.on('runs', () => updTop());
  WT.on('stopped', () => { current && current.tick && current.tick(true); });
  document.addEventListener('DOMContentLoaded', () => {});
  window.addEventListener('load', () => { renderTop(); route(); });
})();
