/* Screens, part 3: Nodes and System (admin areas; viewing is open, changes need the PIN). */
(function () {
  const { h, icon, fmt, esc } = WT;
  const S = WT.store;
  const ADMIN = (fn, why) => () => WT.requireAdmin(fn, why);

  // ---------- Nodes ----------
  WT.views.nodes = function (root) {
    const el = h(`<div class="page">
      <div class="page-h"><div><h1>Nodes</h1><p>ESP32 sensor and actuator nodes on the tunnel network <span class="mono">windtunnel</span>. All run the same firmware; what each one does is set by its configuration.</p></div><span class="sp"></span>
        <button class="btn" data-upall>${icon.refresh}Update all nodes</button><button class="btn pri" data-add>${icon.plus}Add node</button></div>
      <div data-list style="display:flex;flex-direction:column;gap:16px"></div></div>`);
    root.append(el);
    const q = (s) => el.querySelector(s);
    function render() {
      q('[data-upall]').hidden = !WT.nodes.some((n) => n.fw !== WT.firmware.available);
      q('[data-list]').innerHTML = WT.nodes.map((n, i) => `<section class="panel"><div class="ph" style="flex-wrap:wrap"><span class="dot ${n.online ? 'ok' : 'crit'}"></span><h2 style="color:var(--fg);text-transform:none;letter-spacing:0;font-size:19px">${esc(n.name)}</h2>
          <span class="mono muted">${n.id}</span><span class="pill ${n.online ? 'ok' : 'crit'}">${n.online ? 'online' : 'offline'}</span>${n.adopted ? '' : '<span class="pill warn">new: not adopted</span>'}<span class="sp"></span>
          <button class="btn sm" data-a="identify:${i}">Identify</button><button class="btn sm" data-a="config:${i}">${icon.lock}Configure</button><button class="btn sm" data-a="reboot:${i}">${icon.lock}Restart</button>
          <button class="btn sm" data-a="sim:${i}" title="Mockup only: test how the UI behaves when a node drops out">${n.online ? 'Simulate dropout' : 'Simulate reconnect'}</button></div>
        <div class="pb" style="display:grid;grid-template-columns:minmax(220px,300px) minmax(0,1fr);gap:20px">
          <dl class="kv"><dt>Template</dt><dd>${esc(n.template)}</dd><dt>Firmware</dt><dd>${n.fw} ${n.fw !== WT.firmware.available ? `<button class="btn sm" data-a="ota:${i}" style="min-height:28px">${icon.lock}Update to ${WT.firmware.available}</button>` : '<span class="pill ok">current</span>'}</dd>
            <dt>Address</dt><dd class="num">${n.ip}</dd><dt>Signal</dt><dd class="num">${n.online ? n.rssi + ' dBm' : '—'}</dd><dt>Up for</dt><dd class="num">${n.online ? WT.dur(Date.now() / 1000 - n.boot).replace(/ \d+ s$/, '') : '—'}</dd><dt>Data</dt><dd>${esc(n.rate)}</dd><dt>Clock</dt><dd>${n.online ? 'synced to Pi (±2 ms)' : '—'}</dd></dl>
          <div class="tw"><table class="t"><tr><th>Component</th><th>Driver</th><th>Pins</th><th>Settings</th><th>Channels</th><th></th></tr>${n.components.map((c) => `<tr><td><b class="mono">${c.id}</b></td><td class="mono">${c.driver}</td><td class="num">${esc(c.pins)}</td><td>${esc(c.params)}${c.note ? `<div style="color:var(--warn);font-size:13px">${esc(c.note)}</div>` : ''}</td><td class="muted" style="font-size:14px">${(c.channels || []).map(esc).join('<br>')}</td>
            <td class="r">${(c.actions || []).map((a) => `<button class="btn sm" data-act="${i}:${c.id}:${a}">${a[0].toUpperCase() + a.slice(1)}</button>`).join('')}</td></tr>`).join('')}</table></div>
        </div></section>`).join('');
      el.querySelectorAll('[data-a]').forEach((b) => (b.onclick = () => { const [a, i] = b.dataset.a.split(':'); act(a, WT.nodes[+i]); }));
      el.querySelectorAll('[data-act]').forEach((b) => (b.onclick = () => { const [i, c, a] = b.dataset.act.split(':'); WT.toast(`${WT.nodes[+i].name}: ${a} ${c} done`); }));
    }
    function act(a, n) {
      if (a === 'identify') return WT.toast(`${n.name}: status LED blinks for 10 s`);
      if (a === 'sim') { n.online = !n.online; render(); return WT.toast(n.online ? `${n.name} reconnected` : `${n.name} dropped out: its channels show "no data"`); }
      if (a === 'reboot') return WT.requireAdmin(() => WT.confirm(`Restart ${n.name}`, 'The node restarts and reconnects within about 10 s. Its data has a gap meanwhile.', 'Restart', () => { n.online = false; render(); setTimeout(() => { n.online = true; n.boot = Date.now() / 1000; render(); WT.toast(`${n.name} is back`); }, 4000); }), 'Restarting a node needs the admin PIN.');
      if (a === 'ota') return WT.requireAdmin(() => ota([n]), 'Firmware updates need the admin PIN.');
      if (a === 'config') return WT.requireAdmin(() => config(n), 'Changing a node configuration needs the admin PIN.');
    }
    function ota(list) {
      const body = h(`<div style="display:flex;flex-direction:column;gap:12px"><p style="margin:0">Firmware ${WT.firmware.available}: ${esc(WT.firmware.notes)}. Each node downloads the image from the Pi, restarts, and goes back to the old version by itself if the new one does not come up.</p>${list.map((n, i) => `<div><div style="display:flex;justify-content:space-between"><b>${esc(n.name)}</b><span class="muted" data-s="${i}">waiting</span></div><div class="bar"><i data-b="${i}"></i></div></div>`).join('')}</div>`);
      WT.modal({ title: 'Update node firmware', body, actions: [{ label: 'Close', fn: (c) => c() }, { label: 'Start update', cls: 'pri', fn: (c, mb) => {
        list.forEach((n, i) => { let k = 0; const s = body.querySelector(`[data-s="${i}"]`), b = body.querySelector(`[data-b="${i}"]`);
          const iv = setInterval(() => { k += 4 + i; b.style.width = Math.min(100, k) + '%'; s.textContent = k < 100 ? `downloading ${Math.min(100, k)} %` : 'restarting…';
            if (k >= 130) { clearInterval(iv); n.fw = WT.firmware.available; s.textContent = `running ${n.fw} ✓`; render(); } }, 150); });
      } }] });
    }
    function config(n) {
      const body = h(`<div style="display:flex;flex-direction:column;gap:12px">
        <p style="margin:0">Components run on this node. Forms come from the driver descriptions the node reports, so new drivers need no UI changes.</p>
        ${n.components.map((c) => `<div class="panel" style="box-shadow:none"><div class="ph"><b class="mono">${c.id}</b><span class="sp"></span><select aria-label="Driver"><option>${c.driver}</option>${WT.drivers.filter((d) => d !== c.driver).map((d) => `<option>${d}</option>`).join('')}</select></div>
          <div class="pb grid2">${c.driver === 'hx711' ? `<div class="field"><label class="label">DOUT pin</label><select><option>${c.pins.match(/DOUT (\d+)/)[1]}</option><option>21</option><option>22</option></select></div><div class="field"><label class="label">SCK pin</label><select><option>${c.pins.match(/SCK (\d+)/)[1]}</option><option>23</option></select></div><div class="field"><label class="label">Gain</label><select><option>128</option><option>64</option><option>32</option></select></div>`
            : c.driver === 'sdp8xx' ? `<div class="field"><label class="label">Bus</label><select><option>i2c0</option></select></div><div class="field"><label class="label">Address</label><select><option>0x26 (SDP8x1)</option><option>0x25 (SDP8x0)</option></select></div><div class="field"><label class="label">Averaging</label><select><option>on</option><option>off</option></select></div>`
            : `<div class="field"><label class="label">SDA pin</label><select><option>16</option><option>21</option></select></div><div class="field"><label class="label">SCL pin</label><select><option>5</option><option>22</option></select></div><div class="field"><label class="label">Clock</label><select><option>400 kHz</option><option>100 kHz</option></select></div>`}
          ${c.note ? `<div class="note warn" style="grid-column:1/-1;font-size:14px">${esc(c.note)}: works, but avoid it in new wiring.</div>` : ''}</div></div>`).join('')}
        <button class="btn" data-addc>${icon.plus}Add component (e.g. servo_pwm for an AoA servo)</button></div>`);
      body.querySelector('[data-addc]').onclick = () => WT.toast('Mockup: the component editor opens here');
      WT.modal({ title: `Configure ${n.name}`, body, actions: [{ label: 'Cancel', fn: (c) => c() }, { label: 'Send to node', cls: 'pri', fn: (c) => { c(); WT.toast(`${n.name}: configuration checked and applied`); } }] });
    }
    function addNode() {
      let step = 0; const tmpl = ['Pitot node', 'Force-balance node', 'AoA servo node', 'Empty (configure later)'];
      const body = h('<div data-w style="display:flex;flex-direction:column;gap:12px"></div>');
      const w = () => {
        if (step === 0) body.innerHTML = `<p style="margin:0"><b>1. Connect</b> the new ESP32 with a USB cable to one of the Pi's USB ports.</p><div class="note">Found <span class="mono">/dev/ttyUSB0</span> · ESP32-D0WD-V3 · 4 MB flash · MAC 30:ae:a4:7c:19:08</div><p class="muted" style="margin:0;font-size:14px">On a laptop with Chrome or Edge you can also flash over Web Serial instead.</p><button class="btn pri" data-n>Flash firmware ${WT.firmware.available}</button>`;
        if (step === 1) { body.innerHTML = `<p style="margin:0"><b>2. Flashing</b> firmware and network settings (tunnel network, Pi address, node key)…</p><div class="bar"><i></i></div>`; let k = 0; const iv = setInterval(() => { k += 5; const i = body.querySelector('i'); if (!i) return clearInterval(iv); i.style.width = k + '%'; if (k >= 100) { clearInterval(iv); step = 2; w(); } }, 120); return; }
        if (step === 2) { body.innerHTML = `<p style="margin:0"><b>3. Waiting</b> for the node to join the network…</p>`; setTimeout(() => { step = 3; w(); }, 1600); return; }
        if (step === 3) body.innerHTML = `<p style="margin:0"><b>4. Adopt</b> node <span class="mono">wt-30aea47c1908</span>: it is online. You can unplug it from the Pi now.</p>
          <div class="field"><label class="label" for="nn">Name</label><input id="nn" value="AoA servo"></div>
          <div class="field"><label class="label" for="nt">Start from template</label><select id="nt">${tmpl.map((t, i) => `<option ${i === 2 ? 'selected' : ''}>${t}</option>`).join('')}</select></div><button class="btn pri" data-n>Adopt node</button>`;
        const nb = body.querySelector('[data-n]');
        if (nb) nb.onclick = () => {
          if (step === 3) { const name = body.querySelector('#nn').value || 'New node', t = body.querySelector('#nt').value;
            WT.nodes.push({ id: 'wt-30aea47c1908', name, template: t, fw: WT.firmware.available, ip: '10.42.0.31', rssi: -60, boot: Date.now() / 1000, online: true, adopted: true, rate: t.startsWith('AoA') ? 'setpoints at 20 Hz' : '—',
              components: t.startsWith('AoA') ? [{ id: 'aoa', driver: 'servo_pwm', pins: 'signal 25', params: '1000–2000 µs · −15…25° · 10°/s · failsafe hold', status: 'ok', channels: ['aoa.angle (out, °)', 'aoa.angle_cmd (°)'] }] : [] });
            m.close(); render(); WT.toast(`${name} adopted`); return; }
          step++; w();
        };
      };
      const m = WT.modal({ title: 'Add node', body }); w();
    }
    q('[data-add]').onclick = ADMIN(addNode, 'Adding a node needs the admin PIN.');
    q('[data-upall]').onclick = ADMIN(() => ota(WT.nodes.filter((n) => n.fw !== WT.firmware.available)), 'Firmware updates need the admin PIN.');
    render();
    let t = 0; return { tick: () => { if (Date.now() - t > 5000) { t = Date.now(); if (!document.querySelector('.scrim')) render(); } } };
  };

  // ---------- System ----------
  WT.views.system = function (root) {
    const Y = WT.sys;
    const el = h(`<div class="page">
      <div class="page-h"><div><h1>System</h1><p>Software updates, network, time and display. Changes other than display settings need the admin PIN.</p></div></div>
      <div class="cols">
        <div style="display:flex;flex-direction:column;gap:16px">
          <section class="panel"><div class="ph"><h2>Software update</h2></div><div class="pb" data-upd style="display:flex;flex-direction:column;gap:12px"></div></section>
          <section class="panel"><div class="ph"><h2>Tunnel network</h2></div><div class="pb" data-net></div></section>
        </div>
        <div style="display:flex;flex-direction:column;gap:16px">
          <section class="panel"><div class="ph"><h2>Display</h2><span class="sp"></span><span class="muted" style="font-size:13px">anyone can change</span></div><div class="pb" data-disp style="display:flex;flex-direction:column;gap:14px"></div></section>
          <section class="panel"><div class="ph"><h2>Time</h2></div><div class="pb" data-time></div></section>
          <section class="panel"><div class="ph"><h2>Admin &amp; power</h2></div><div class="pb" data-adm style="display:flex;gap:10px;flex-wrap:wrap"></div></section>
        </div></div></div>`);
    root.append(el);
    const q = (s) => el.querySelector(s);
    function upd() {
      const u = Y.uplink;
      q('[data-upd]').innerHTML = `<dl class="kv"><dt>Installed</dt><dd><b>${Y.version}</b> <span class="mono muted">${Y.branch} @ ${Y.commit}</span></dd><dt>Node firmware</dt><dd>${WT.firmware.available} bundled</dd>
          <dt>Internet</dt><dd>${u.internet ? `<span class="pill ok">connected</span> ${esc(u.kind)} → ${esc(u.network)}` : `<span class="pill">offline</span> Turn on the phone hotspot (saved network) or plug in the phone for USB tethering.`}</dd></dl>
        ${u.internet ? '' : '<button class="btn sm" data-hot style="align-self:flex-start">Mockup: hotspot turned on</button>'}
        ${u.internet && Y.behind ? `<div class="note"><b>${Y.behind} updates available</b><ul style="margin:6px 0 0;padding-left:20px">${Y.commits.map((c) => `<li>${esc(c)}</li>`).join('')}</ul></div>` : u.internet ? '<div class="note">Up to date.</div>' : ''}
        <div style="display:flex;gap:10px;flex-wrap:wrap"><button class="btn" data-chk ${u.internet ? '' : 'disabled'}>${icon.refresh}Check for updates</button><button class="btn pri" data-inst ${u.internet && Y.behind ? '' : 'disabled'}>${icon.lock}Install update</button><button class="btn" data-rb>${icon.lock}Roll back</button><button class="btn" data-rep>${icon.lock}Repair</button></div>
        <div class="log" data-log hidden></div>`;
      const on = (s, f) => { const b = q(s); if (b) b.onclick = f; };
      on('[data-hot]', () => { u.connected = u.internet = true; upd(); WT.toast('Internet via phone hotspot'); });
      on('[data-chk]', () => WT.toast(Y.behind ? `${Y.behind} updates available` : 'Up to date'));
      on('[data-inst]', ADMIN(() => job('Install update', ['git pull --ff-only origin main', `Updating ${Y.commit}..8b41d07`, ' 12 files changed', 'Toolchain up to date', 'TASK [app : Install backend dependencies] ok', 'TASK [app : Build frontend] changed (sources changed)', 'TASK [app : Fetch node firmware 1.1.0] ok (cached)', 'TASK [app : Restart windtunnel.service] changed', 'Backend restarted · reconnecting…', '✓ Update finished: 0.9.1 (8b41d07)'], () => { Y.version = '0.9.1'; Y.commit = '8b41d07'; Y.behind = 0; upd(); }), 'Installing updates needs the admin PIN.'));
      on('[data-rb]', ADMIN(() => WT.confirm('Roll back', `Returns to the version that was installed before the last update and applies it. Measurement data and settings stay.`, 'Roll back', () => job('Roll back', ['git checkout <previous>', 'Applying…', '✓ Rolled back'], () => {})), 'Rolling back needs the admin PIN.'));
      on('[data-rep]', ADMIN(() => job('Repair', ['./windtunnel apply', 'PLAY RECAP: ok=84 changed=0 failed=0', '✓ Everything matches the repository'], () => {}), 'Repair needs the admin PIN.'));
    }
    function job(name, lines, done) {
      const log = q('[data-log]'); log.hidden = false; log.textContent = `$ ${name}\n`; let i = 0;
      const iv = setInterval(() => { if (i >= lines.length) { clearInterval(iv); done(); return; } log.textContent += lines[i++] + '\n'; log.scrollTop = log.scrollHeight; }, 450);
    }
    function net() {
      const a = Y.ap, adm = WT.isAdmin();
      q('[data-net]').innerHTML = `<dl class="kv"><dt>Network name</dt><dd class="mono">${a.ssid}</dd><dt>Password</dt><dd class="mono">${adm ? esc(a.psk) : '•••••••• (admin)'}</dd><dt>Pi address</dt><dd class="mono">${a.addr} · windtunnel.local</dd><dt>Channel</dt><dd>${a.channel} (2.4 GHz)</dd></dl>
        <table class="t" style="margin-top:12px"><tr><th>Connected</th><th>Address</th><th class="r">Signal</th></tr>${WT.nodes.filter((n) => n.online).map((n) => `<tr><td>${esc(n.name)} <span class="muted mono">${n.id}</span></td><td class="mono">${n.ip}</td><td class="r num">${n.rssi} dBm</td></tr>`).join('')}<tr><td>Laptop</td><td class="mono">10.42.0.57</td><td class="r num">−48 dBm</td></tr></table>
        <div style="display:flex;gap:10px;margin-top:12px;flex-wrap:wrap"><button class="btn" data-ap>${icon.lock}Change network</button><button class="btn" data-up>${icon.lock}Internet uplink networks</button></div>`;
      q('[data-ap]').onclick = ADMIN(() => WT.modal({ title: 'Tunnel network', body: '<p style="margin:0">Name, password and channel of the access point. Nodes are told the new settings first, so they follow automatically. If the touchscreen loses the connection, the old settings come back after 3 minutes unless you confirm.</p>', actions: [{ label: 'Close', fn: (c) => c() }] }), 'Changing the network needs the admin PIN.');
      q('[data-up]').onclick = ADMIN(() => WT.modal({ title: 'Internet uplink', body: `<p style="margin:0">Saved networks for the USB WiFi stick. The Pi joins them by itself when they appear, e.g. your phone hotspot. USB tethering needs no setup.</p><table class="t"><tr><td>Phone hotspot</td><td class="r"><span class="pill">saved</span></td></tr></table>`, actions: [{ label: `${icon.plus} Add network`, fn: () => WT.toast('Mockup: network list opens here') }, { label: 'Close', cls: 'pri', fn: (c) => c() }] }), 'Changing uplink networks needs the admin PIN.');
    }
    function disp() {
      const D = WT.display, seg = (k, opts) => `<div class="seg" data-k="${k}">${opts.map(([v, l]) => `<button data-v="${v}" class="${D[k] === v ? 'on' : ''}">${l}</button>`).join('')}</div>`;
      q('[data-disp]').innerHTML = `<div><div class="label">Theme</div>${seg('theme', [['auto', 'Automatic'], ['light', 'Light'], ['dark', 'Dark']])}</div><div><div class="label">Airspeed unit</div>${seg('vunit', [['m/s', 'm/s'], ['km/h', 'km/h']])}</div><div><div class="label">Decimal separator</div>${seg('decimal', [['.', '12.5'], [',', '12,5']])}</div>`;
      el.querySelectorAll('[data-disp] [data-k] button').forEach((b) => (b.onclick = () => { const k = b.parentElement.dataset.k; D[k] = b.dataset.v; if (k === 'theme') { WT.applyTheme(); try { localStorage.setItem('wt-theme', D.theme); } catch (e) {} } disp(); }));
    }
    function time() {
      q('[data-time]').innerHTML = `<dl class="kv"><dt>Now</dt><dd class="num" data-now></dd><dt>Clock</dt><dd>${esc(Y.rtc)}</dd><dt>Nodes</dt><dd>get their time from the Pi</dd></dl><button class="btn" style="margin-top:10px" data-st>${icon.lock}Set time by hand</button>`;
      q('[data-st]').onclick = ADMIN(() => WT.toast('Mockup: date and time picker opens here'), 'Setting the clock needs the admin PIN.');
    }
    function adm() {
      q('[data-adm]').innerHTML = `${WT.isAdmin() ? `<button class="btn" data-lk>${icon.lock}Lock admin now</button>` : `<button class="btn" data-ul>${icon.unlock}Unlock admin</button>`}<button class="btn" data-pin>${icon.lock}Change PIN</button><button class="btn" data-rs>${icon.lock}Restart Pi</button><button class="btn danger" data-sd>${icon.lock}Shut down</button>`;
      const on = (s, f) => { const b = q(s); if (b) b.onclick = f; };
      on('[data-lk]', () => WT.lock()); on('[data-ul]', () => WT.requireAdmin(() => WT.route(), 'Unlock admin settings.'));
      on('[data-pin]', ADMIN(() => WT.keypad({ title: 'New admin PIN', unit: '', value: '', min: 0, max: 99999999, dig: 0, hint: '4 to 8 digits', onOk: () => WT.toast('PIN changed (mockup keeps 1234)') }), 'Changing the PIN needs the admin PIN.'));
      on('[data-rs]', ADMIN(() => WT.confirm('Restart Pi', 'The fan stops, the touchscreen goes dark for about 40 s, nodes reconnect by themselves.', 'Restart', () => WT.toast('Mockup: restarting')), 'Restarting needs the admin PIN.'));
      on('[data-sd]', ADMIN(() => WT.confirm('Shut down', 'The fan stops and the Pi powers off. Switch it back on at the power supply.', 'Shut down', () => WT.toast('Mockup: shutting down'), 'danger'), 'Shutting down needs the admin PIN.'));
    }
    upd(); net(); disp(); time(); adm();
    let lastAdm = WT.isAdmin();
    return { tick: () => { const n = q('[data-now]'); if (n) n.textContent = new Date().toLocaleString('en-GB'); if (WT.isAdmin() !== lastAdm) { lastAdm = WT.isAdmin(); net(); adm(); } } };
  };
})();
