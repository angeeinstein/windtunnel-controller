/* Screens, part 1: Tunnel (main) and Data (runs, timeline, USB export). */
(function () {
  const { h, icon, fmt, esc } = WT;
  const C = WT.ctl, S = WT.store;
  const WINDOWS = [[30, '30 s'], [120, '2 min'], [600, '10 min'], [3600, '1 h']];

  // ---------- shared: chart panel ----------
  function chartPanel(title, keys, opts = {}) {
    const el = h(`<section class="panel plot">
      <div class="ph"><h2>${esc(title)}</h2><span class="sp"></span>
        <div class="seg sm" data-win>${WINDOWS.map(([s, l]) => `<button data-s="${s}">${l}</button>`).join('')}</div>
        <button class="live-badge" data-live>LIVE</button>
        <button class="iconbtn" data-zo aria-label="Zoom out">${icon.zout}</button><button class="iconbtn" data-zi aria-label="Zoom in">${icon.zin}</button>
        ${opts.noExpand ? '' : `<button class="iconbtn" data-ex aria-label="Expand">${icon.expand}</button>`}</div>
      <div class="legend" data-leg></div><div class="cv"><canvas></canvas></div></section>`);
    const leg = el.querySelector('[data-leg]');
    const setLeg = (k) => (leg.innerHTML = k.map((x) => `<span><i style="background:var(${WT.ch[x].color})${x === 'setpoint' ? ';background:repeating-linear-gradient(90deg,var(--set) 0 5px,transparent 5px 8px)' : ''}"></i>${esc(WT.ch[x].label)}${WT.ch[x].unit ? ' (' + WT.ch[x].unit + ')' : ''}</span>`).join(''));
    setLeg(keys);
    const onView = (c) => {
      const b = el.querySelector('[data-live]'); b.textContent = c.live ? 'LIVE' : 'PAUSED · back to live'; b.classList.toggle('paused', !c.live);
      el.querySelectorAll('[data-win] button').forEach((x) => x.classList.toggle('on', Math.abs(+x.dataset.s - c.span) < 1));
      opts.onView && opts.onView(c);
    };
    let chart;
    requestAnimationFrame(() => { chart = new WTChart(el.querySelector('canvas'), { keys, span: opts.span || 120, onView, bands: opts.bands }); onView(chart); el._chart = chart; if (opts.range) chart.setRange(...opts.range); });
    el.querySelectorAll('[data-win] button').forEach((b) => (b.onclick = () => chart.setSpan(+b.dataset.s)));
    el.querySelector('[data-live]').onclick = () => chart.goLive();
    el.querySelector('[data-zi]').onclick = () => chart.zoom(1 / 1.5);
    el.querySelector('[data-zo]').onclick = () => chart.zoom(1.5);
    const ex = el.querySelector('[data-ex]'); if (ex) ex.onclick = () => WT.openChart(chart.keys, chart.live ? null : [chart.end() - chart.span, chart.end()], chart.span);
    el.setKeys = (k) => { setLeg(k); chart && chart.setKeys(k); };
    el.destroy = () => chart && chart.destroy();
    return el;
  }
  WT.chartPanel = chartPanel;

  // ---------- fullscreen chart ----------
  WT.openChart = function (keys, range, span) {
    let sel = [...keys];
    const groups = [...new Set(WT.channels.map((c) => c.group))];
    const body = h(`<div style="display:flex;flex-direction:column;gap:12px;height:100%;min-height:0">
      <div class="series-pick">${groups.map((g) => WT.channels.filter((c) => c.group === g).map((c) => `<label><input type="checkbox" id="pick-${c.key}" value="${c.key}" ${sel.includes(c.key) ? 'checked' : ''}><span style="width:10px;height:10px;border-radius:50%;background:var(${c.color})"></span>${esc(c.label)}</label>`).join('')).join('')}</div>
      <div data-cp style="flex:1;min-height:320px;display:flex"></div>
      <div class="tw"><table class="t" data-st></table></div>
      <div class="muted" style="font-size:14px">Drag to move through time · pinch or mouse wheel to zoom · tap for values · double-tap to return to live. Statistics are for the visible time range.</div></div>`);
    const m = WT.modal({ title: 'Plot', body, wide: true, actions: [{ label: `${icon.export} Export visible range`, fn: (c) => { const ch = cp._chart; c(); WT.openExport({ range: [ch.end() - ch.span, ch.end()] }); } }, { label: 'Close', cls: 'pri', fn: (c) => c() }], onClose: () => cp.destroy() });
    m.el.style.flex = '1';
    const st = body.querySelector('[data-st]');
    const stats = (c) => {
      if (!c) return; const t1 = c.end(), s = c.span;
      st.innerHTML = `<tr><th>Channel</th><th class="r">Mean</th><th class="r">Std. dev.</th><th class="r">Min</th><th class="r">Max</th><th class="r">Samples</th></tr>` +
        sel.map((k) => { const ch = WT.ch[k], x = S.stats(k, s, t1); return `<tr><td><span style="display:inline-block;width:10px;height:10px;border-radius:50%;background:var(${ch.color});margin-right:8px"></span>${esc(ch.label)} <span class="muted">${ch.unit}</span></td><td class="r num">${fmt(x.mean, ch.dig)}</td><td class="r num">${fmt(x.sd, ch.dig + 1)}</td><td class="r num">${fmt(x.min, ch.dig)}</td><td class="r num">${fmt(x.max, ch.dig)}</td><td class="r num">${x.n}</td></tr>`; }).join('');
    };
    let lastStat = 0;
    const cp = chartPanel('Live data', sel, { noExpand: true, span: span || 120, range, onView: (c) => { stats(c); } });
    cp.style.flex = '1'; cp.style.boxShadow = 'none';
    body.querySelector('[data-cp]').append(cp);
    body.querySelectorAll('.series-pick input').forEach((i) => (i.onchange = () => { sel = [...body.querySelectorAll('.series-pick input:checked')].map((x) => x.value); cp.setKeys(sel); stats(cp._chart); }));
    const timer = setInterval(() => { if (!document.body.contains(cp)) return clearInterval(timer); if (cp._chart && cp._chart.live && Date.now() - lastStat > 1000) { lastStat = Date.now(); stats(cp._chart); } }, 300);
  };

  // ---------- Tunnel view ----------
  WT.views.tunnel = function (root) {
    const el = h(`<div class="tun">
      <div class="ctrl">
        <section class="panel"><div class="ph"><h2>Fan control</h2><span class="sp"></span><span class="pill" data-state>Stopped</span></div>
          <div class="pb">
            <div class="seg" data-mode><button data-m="airspeed">Airspeed</button><button data-m="manual">Fan power</button></div>
            <div><div class="label" data-tl>Target airspeed</div>
              <div class="target" data-tgt tabindex="0" role="button" aria-label="Enter value"><span class="v" data-tv></span><span class="u" data-tu></span><span class="e">${icon.edit}</span></div></div>
            <div><input type="range" class="big" id="tgt-slider" data-sl><div class="scale" data-scale></div></div>
            <div class="steps" data-steps></div>
            <div class="runrow"><button class="btn go lg" data-start>${icon.play}Start</button><button class="btn lg" data-stopfan>${icon.stop}Stop fan</button></div>
            <div class="muted" data-hint style="font-size:14px"></div>
          </div></section>
        <section class="panel"><div class="ph"><h2>Now</h2></div><div class="pb">
          <div class="state"><div><small>Airspeed</small><b data-av></b></div><div><small>Error</small><b data-err></b></div><div><small>Fan</small><b data-fan></b></div></div>
          <div class="kv" style="font-size:14px"><dt>Steady</dt><dd data-steady></dd><dt>Model</dt><dd>${esc(WT.model.name)} · <button class="btn sm" data-aoa style="min-height:28px">AoA <span class="num" data-aoav></span>°</button></dd><dt>AoA actuator</dt><dd class="muted">None connected (AoA set by hand)</dd></div>
        </div></section>
        <section class="panel"><div class="ph"><h2>Measurement</h2></div><div class="pb">
          <div data-run></div>
          <div class="runrow"><button class="btn" data-zero title="Pitot node: zero Δp">Zero airspeed</button><button class="btn" data-tare title="Force balance: tare all cells">Tare balance</button></div>
          <div class="muted" style="font-size:13px">Zero and tare only with the fan stopped and no flow. Everything is recorded continuously; a run just names a time range.</div>
        </div></section>
      </div>
      <div class="plots" data-plots></div>
      <div class="vals" data-vals></div></div>`);
    root.append(el);
    const q = (s) => el.querySelector(s);
    const p1 = chartPanel('Airspeed', ['airspeed', 'setpoint', 'fan'], { span: 120 });
    const p2 = chartPanel('Forces', ['lift', 'drag'], { span: 120 });
    q('[data-plots]').append(p1, p2);

    const CARDS = [['airspeed', 0], ['q', 1], ['lift', 0], ['drag', 0], ['moment', 1], ['ld', 1], ['cl', 1], ['cd', 1], ['tair', 1], ['rho', 1]];
    q('[data-vals]').innerHTML = CARDS.map(([k, sm]) => { const c = WT.ch[k]; return `<div class="panel val ${sm ? 'small' : ''}" data-card="${k}" style="--c:var(${c.color})" role="button" tabindex="0">
      <div class="n">${esc(c.label)}<span class="pill" data-p></span></div><div><span class="v" data-v></span><span class="u">${k === 'airspeed' ? '' : c.unit}</span></div><div class="q" data-q></div></div>`; }).join('');
    el.querySelectorAll('[data-card]').forEach((c) => (c.onclick = () => WT.openChart([c.dataset.card], null, 120)));

    // mode + target controls
    function renderMode() {
      const air = C.mode === 'airspeed', sl = q('[data-sl]');
      el.querySelectorAll('[data-mode] button').forEach((b) => b.classList.toggle('on', b.dataset.m === C.mode));
      q('[data-tl]').textContent = air ? 'Target airspeed' : 'Fan power (open loop)';
      q('[data-tu]').textContent = air ? WT.vunit() : '%';
      sl.classList.toggle('fan', !air);
      const vmax = WT.vconv(C.maxV);
      if (air) { sl.min = 0; sl.max = vmax; sl.step = WT.vunit() === 'km/h' ? 0.5 : 0.1; } else { sl.min = 0; sl.max = 100; sl.step = 1; }
      const tks = []; if (air) { const st = WT.vunit() === 'km/h' ? 20 : 5; for (let v = 0; v <= vmax + 1e-9; v += st) tks.push([v, fmt(v, 0)]); } else [0, 25, 50, 75, 100].forEach((x) => tks.push([x, x + ' %']));
      const smax = air ? vmax : 100;
      q('[data-scale]').innerHTML = tks.map(([v, l]) => `<span style="left:calc(20px + (100% - 40px) * ${v / smax})">${l}</span>`).join('');
      const st = air ? (WT.vunit() === 'km/h' ? [-5, -0.5, 0.5, 5] : [-1, -0.1, 0.1, 1]) : [-5, -1, 1, 5];
      q('[data-steps]').innerHTML = st.map((d) => `<button class="btn" data-d="${d}">${d > 0 ? '+' : '−'}${fmt(Math.abs(d), Math.abs(d) < 1 ? 1 : 0)}</button>`).join('');
      el.querySelectorAll('[data-d]').forEach((b) => (b.onclick = () => setVal(cur() + +b.dataset.d)));
      q('[data-hint]').textContent = air ? `The setpoint is ramped at ${fmt(WT.vconv(C.ramp), 1)} ${WT.vunit()}/s. So far the tunnel has not gone faster than about ${fmt(WT.vconv(20), 0)} ${WT.vunit()}: above ~85 % fan power the speed stopped increasing (0–10 V module or drive current limit, still to be checked).` : 'Fan power drives the cabinet input directly, without the airspeed controller. Use it to explore the fan; for measurements prefer airspeed control.';
      syncVal();
    }
    const cur = () => (C.mode === 'airspeed' ? WT.vconv(C.target) : C.manual);
    function setVal(v) {
      if (C.mode === 'airspeed') C.target = Math.round(WT.clamp(WT.vback(v), 0, C.maxV) * 100) / 100; else C.manual = Math.round(WT.clamp(v, 0, 100));
      syncVal();
    }
    function syncVal() {
      const air = C.mode === 'airspeed', v = cur(), sl = q('[data-sl]');
      q('[data-tv]').textContent = fmt(v, air ? (WT.vunit() === 'km/h' ? 1 : 1) : 0);
      q('[data-tv]').style.color = air ? 'var(--set)' : 'var(--fan)';
      if (document.activeElement !== sl) sl.value = v;
      sl.style.setProperty('--p', ((v - sl.min) / (sl.max - sl.min)) * 100 + '%');
    }
    el.querySelectorAll('[data-mode] button').forEach((b) => (b.onclick = () => { WT.setMode(b.dataset.m); renderMode(); }));
    q('[data-sl]').oninput = (e) => setVal(+e.target.value);
    q('[data-tgt]').onclick = () => WT.keypad({ title: C.mode === 'airspeed' ? 'Target airspeed' : 'Fan power', unit: C.mode === 'airspeed' ? WT.vunit() : '%', value: cur(), min: 0, max: C.mode === 'airspeed' ? +fmt(WT.vconv(C.maxV), 0) : 100, dig: C.mode === 'airspeed' ? 1 : 0, onOk: setVal });
    q('[data-start]').onclick = () => { WT.start(); WT.toast(C.mode === 'airspeed' ? 'Airspeed control started' : 'Fan started (manual power)'); };
    q('[data-stopfan]').onclick = () => { WT.stop('user'); WT.toast('Fan stopped'); };
    q('[data-aoa]').onclick = () => WT.keypad({ title: 'Angle of attack (set by hand)', unit: '°', value: WT.model.aoa, min: -15, max: 25, dig: 1, hint: 'Enter the angle you set on the model. It is stored with the data and used for the coefficients.', onOk: (v) => { WT.model.aoa = v; WT.toast(`AoA set to ${fmt(v, 1)}°`); } });
    const flowOk = () => !C.running && !(WT.store.latest('airspeed') > 0.8);
    q('[data-zero]').onclick = () => (flowOk() ? WT.confirm('Zero airspeed', 'Stores the current pitot reading as zero flow on the Pitot node. Make sure the fan is off and the air is still.', 'Zero now', () => { WT.cal.zeroDp = WT.store.latest('dp_raw') - 0.0; WT.toast('Airspeed zeroed'); }) : WT.toast('Stop the fan and wait for still air first'));
    q('[data-tare]').onclick = () => (flowOk() ? WT.confirm('Tare balance', 'Averages 2 s of each load cell and stores the result as zero. Do not touch the model or the balance.', 'Tare now', () => { const B = WT.cal.balance; ['lf_raw', 'lr_raw', 'dr_raw'].forEach((k, i) => (B.tare[i] = WT.store.stats(k, 2).mean)); WT.toast('Balance tared'); }) : WT.toast('Stop the fan and wait for still air first'));
    renderMode();

    function renderRun() {
      const r = WT.recRun;
      q('[data-run]').innerHTML = r ? `<div style="display:flex;align-items:center;gap:10px"><span class="dot rec"></span><div style="flex:1;min-width:0"><b>${esc(r.name)}</b><div class="muted num" style="font-size:14px">since ${WT.time(r.t0)} · ${WT.dur(S.last() - r.t0)}</div></div><button class="btn" data-endrun>${icon.stop}End run</button></div>`
        : `<button class="btn pri" style="width:100%" data-newrun>${icon.flag}Start run</button>`;
      const n = q('[data-newrun]'); if (n) n.onclick = () => { WT.runStart(`Run ${WT.time(Date.now() / 1000, false)} · AoA ${fmt(WT.model.aoa, 1)}°`); renderRun(); WT.toast('Run started: rename it later under Data'); };
      const e = q('[data-endrun]'); if (e) e.onclick = () => { WT.runStop(); renderRun(); WT.toast('Run saved'); };
    }
    renderRun();

    let lastRun = null, slowT = 0;
    function tick() {
      const st = C.state, pill = q('[data-state]');
      pill.textContent = st; pill.className = 'pill ' + ({ Steady: 'ok', Settling: 'acc', Ramping: 'acc', 'Manual power': 'acc', 'At fan limit': 'warn', 'Airspeed signal lost': 'crit' }[st] || '');
      const v = S.latest('airspeed');
      q('[data-av]').textContent = fmt(WT.vconv(v), 2);
      q('[data-err]').textContent = C.running && C.mode === 'airspeed' ? fmt(WT.vconv(C.target - v), 2) : '—';
      q('[data-fan]').textContent = fmt(C.u, 0) + ' %';
      q('[data-steady]').textContent = st === 'Steady' ? `${fmt(C.steadyFor, 0)} s within ±0.2 ${WT.vunit()}` : C.running ? 'not yet' : '—';
      q('[data-aoav]').textContent = fmt(WT.model.aoa, 1);
      q('[data-start]').disabled = C.running; q('[data-stopfan]').disabled = !C.running;
      if (lastRun !== WT.recRun) { lastRun = WT.recRun; renderRun(); }
      else if (WT.recRun) { const d = q('[data-run] .muted'); if (d) d.textContent = `since ${WT.time(WT.recRun.t0)} · ${WT.dur(S.last() - WT.recRun.t0)}`; }
      if (Date.now() - slowT < 450) return; slowT = Date.now();
      el.querySelectorAll('[data-card]').forEach((c) => {
        const k = c.dataset.card, ch = WT.ch[k], x = S.stats(k, 5), last = S.latest(k), stale = isNaN(last);
        const isV = k === 'airspeed';
        c.classList.toggle('stale', stale);
        c.querySelector('[data-v]').innerHTML = stale ? '—' : fmt(isV ? WT.vconv(x.mean) : x.mean, ch.dig) + (isV ? `<span class="u">${WT.vunit()}</span>` : '');
        c.querySelector('[data-q]').innerHTML = stale ? 'no data' : `± ${fmt(isV ? WT.vconv(x.sd) : x.sd, ch.dig + (ch.dig < 2 ? 1 : 0))}<br><span class="faint">5 s · ${fmt(x.n / 5, 0)} Hz</span>`;
        const p = c.querySelector('[data-p]');
        const nodeDown = (['lift', 'drag', 'moment', 'ld', 'cl', 'cd'].includes(k) && !WT.nodes[1].online) || (!['lift', 'drag', 'moment'].includes(k) && !WT.nodes[0].online);
        if (nodeDown) { p.textContent = 'node offline'; p.className = 'pill crit'; }
        else if (isV && !stale && x.mean < 3 && x.mean > 0.2) { p.textContent = 'low confidence'; p.className = 'pill warn'; }
        else if (['cl', 'cd', 'ld'].includes(k) && stale) { p.textContent = 'needs flow'; p.className = 'pill'; }
        else { p.textContent = ''; p.className = ''; }
      });
    }
    tick();
    return { tick, destroy: () => { p1.destroy(); p2.destroy(); } };
  };

  // ---------- Data view ----------
  function timeline(container, onSelect) {
    const cv = h('<canvas></canvas>'); container.append(cv);
    const ctx = cv.getContext('2d'); let w = 0, hh = 0, sel = null, drag = null;
    const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
    const t0 = () => S.first(), t1 = () => S.last();
    const xOf = (t) => ((t - t0()) / (t1() - t0())) * w, tOf = (x) => t0() + (x / w) * (t1() - t0());
    function size() { const r = container.getBoundingClientRect(), d = devicePixelRatio || 1; w = r.width; hh = r.height; cv.width = w * d; cv.height = hh * d; ctx.setTransform(d, 0, 0, d, 0, 0); draw(); }
    function draw() {
      ctx.clearRect(0, 0, w, hh); const B = 20, ph = hh - B;
      for (const r of WT.runs) { const a = xOf(r.t0), b = xOf(r.t1 ?? t1()); ctx.fillStyle = css('--accent-soft'); ctx.fillRect(a, 0, Math.max(2, b - a), ph); }
      ctx.strokeStyle = css('--accent'); ctx.lineWidth = 1.2; ctx.beginPath();
      const cols = Math.floor(w); for (let x = 0; x < cols; x++) { const s = S.stats('airspeed', (t1() - t0()) / cols, tOf(x + 1)); const v = isNaN(s.max) ? 0 : s.max; const y = ph - (v / 30) * (ph - 6); x ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
      ctx.stroke();
      ctx.fillStyle = css('--muted'); ctx.font = '12px Barlow, system-ui'; ctx.textBaseline = 'top';
      const step = (t1() - t0()) > 3600 ? 900 : 300;
      for (let t = Math.ceil(t0() / step) * step; t < t1(); t += step) { ctx.fillText(WT.time(t, false), xOf(t) - 14, ph + 4); }
      if (sel) { const a = xOf(Math.min(...sel)), b = xOf(Math.max(...sel)); ctx.fillStyle = css('--set'); ctx.globalAlpha = 0.18; ctx.fillRect(a, 0, b - a, ph); ctx.globalAlpha = 1; ctx.strokeStyle = css('--set'); ctx.strokeRect(a + 0.5, 0.5, b - a, ph - 1); }
    }
    cv.addEventListener('pointerdown', (e) => { cv.setPointerCapture(e.pointerId); drag = tOf(e.offsetX); sel = [drag, drag]; draw(); });
    cv.addEventListener('pointermove', (e) => { if (drag == null) return; sel = [drag, tOf(e.offsetX)]; draw(); });
    cv.addEventListener('pointerup', () => { drag = null; if (sel && Math.abs(sel[1] - sel[0]) < 3) sel = null; draw(); onSelect(sel ? [Math.min(...sel), Math.max(...sel)] : null); });
    const ro = new ResizeObserver(size); ro.observe(container);
    const iv = setInterval(draw, 2000);
    return { destroy: () => { ro.disconnect(); clearInterval(iv); }, draw, clear: () => { sel = null; draw(); onSelect(null); } };
  }

  WT.views.data = function (root) {
    let selection = null;
    const el = h(`<div class="page">
      <div class="page-h"><div><h1>Data</h1><p>Everything is recorded continuously. Runs are named time ranges you can open, compare and export.</p></div><span class="sp"></span>
        <button class="btn pri lg" data-exp>${icon.export}Export to USB</button></div>
      <section class="panel"><div class="ph"><h2>Recorded history</h2><span class="sp"></span><span class="muted" data-span style="font-size:14px"></span></div>
        <div class="pb"><div class="timeline" data-tl></div>
          <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-top:10px" data-selbar><span class="muted">Drag across the history to select a time range.</span></div></div></section>
      <div class="cols">
        <section class="panel"><div class="ph"><h2>Runs</h2><span class="sp"></span><span class="muted" style="font-size:14px" data-count></span></div><div class="tw"><table class="t" data-runs></table></div></section>
        <div style="display:flex;flex-direction:column;gap:16px">
          <section class="panel"><div class="ph"><h2>USB stick</h2></div><div class="pb" data-usb></div></section>
          <section class="panel"><div class="ph"><h2>Storage</h2></div><div class="pb">
            <div class="bar"><i style="width:${(WT.sys.ssd.used / WT.sys.ssd.size) * 100}%"></i></div>
            <dl class="kv" style="margin-top:10px"><dt>SSD</dt><dd>${WT.sys.ssd.used} GB of ${WT.sys.ssd.size} GB used</dd><dt>Measurement data</dt><dd>2.1 GB · about 40 MB per hour of tunnel time</dd><dt>Retention</dt><dd>Keep everything; the oldest data is deleted only when less than 10 % of the SSD is free</dd></dl>
          </div></section></div></div></div>`);
    root.append(el);
    const q = (s) => el.querySelector(s);
    q('[data-span]').textContent = `${WT.time(S.first(), false)} – now (mockup keeps 2 h)`;
    q('[data-exp]').onclick = () => WT.openExport({ range: selection });
    const tl = timeline(q('[data-tl]'), (s) => { selection = s; selBar(); });
    function selBar() {
      const b = q('[data-selbar]');
      if (!selection) { b.innerHTML = '<span class="muted">Drag across the history to select a time range.</span>'; return; }
      b.innerHTML = `<span class="pill acc num">${WT.time(selection[0])} – ${WT.time(selection[1])} · ${WT.dur(selection[1] - selection[0])}</span>
        <button class="btn sm" data-o>${icon.expand}Open in plot</button><button class="btn sm" data-r>${icon.flag}Save as run</button><button class="btn sm" data-e>${icon.export}Export selection</button><button class="btn sm" data-c>Clear</button>`;
      b.querySelector('[data-o]').onclick = () => WT.openChart(['airspeed', 'lift', 'drag'], selection);
      b.querySelector('[data-r]').onclick = () => editRun({ id: Date.now(), name: `Run ${WT.time(selection[0], false)}`, notes: '', t0: selection[0], t1: selection[1], aoa: WT.model.aoa, model: WT.model.name }, true);
      b.querySelector('[data-e]').onclick = () => WT.openExport({ range: selection });
      b.querySelector('[data-c]').onclick = () => tl.clear();
    }
    function renderRuns() {
      q('[data-count]').textContent = `${WT.runs.length} runs`;
      q('[data-runs]').innerHTML = `<tr><th>Run</th><th>Time</th><th class="r">Length</th><th class="r">AoA</th><th></th></tr>` + WT.runs.map((r) => `<tr>
        <td><b>${esc(r.name)}</b>${r.t1 == null ? ' <span class="pill crit">recording</span>' : ''}<div class="muted" style="font-size:13px">${esc(r.notes || r.model)}</div></td>
        <td class="num" style="white-space:nowrap">${WT.date(r.t0)}<br>${WT.time(r.t0, false)}–${r.t1 ? WT.time(r.t1, false) : 'now'}</td>
        <td class="r num">${WT.dur((r.t1 ?? S.last()) - r.t0)}</td><td class="r num">${fmt(r.aoa, 1)}°</td>
        <td class="r" style="white-space:nowrap"><button class="btn sm" data-open="${r.id}">Open</button> <button class="btn sm" data-edit="${r.id}">Edit</button> <button class="btn sm" data-xp="${r.id}">Export</button></td></tr>`).join('');
      const find = (id) => WT.runs.find((r) => String(r.id) === id);
      el.querySelectorAll('[data-open]').forEach((b) => (b.onclick = () => { const r = find(b.dataset.open); WT.openChart(['airspeed', 'setpoint', 'lift', 'drag'], [r.t0, r.t1 ?? S.last()]); }));
      el.querySelectorAll('[data-edit]').forEach((b) => (b.onclick = () => editRun(find(b.dataset.edit))));
      el.querySelectorAll('[data-xp]').forEach((b) => (b.onclick = () => WT.openExport({ run: find(b.dataset.xp) })));
    }
    function editRun(r, isNew) {
      const body = h(`<div style="display:flex;flex-direction:column;gap:12px">
        <div class="field"><label class="label" for="run-name">Name</label><input id="run-name" value="${esc(r.name)}"></div>
        <div class="field"><label class="label" for="run-notes">Notes</label><textarea id="run-notes">${esc(r.notes)}</textarea></div>
        <div class="muted num" style="font-size:14px">${WT.date(r.t0)} ${WT.time(r.t0)} – ${r.t1 ? WT.time(r.t1) : 'now'} · model ${esc(r.model)} · AoA ${fmt(r.aoa, 1)}°</div>
        <div class="note" style="font-size:14px">The touchscreen shows its on-screen keyboard for text fields.</div></div>`);
      const acts = [{ label: 'Cancel', fn: (c) => c() }, { label: isNew ? 'Save run' : 'Save', cls: 'pri', fn: (c) => { r.name = body.querySelector('#run-name').value || r.name; r.notes = body.querySelector('#run-notes').value; if (isNew) WT.runs.unshift(r); c(); renderRuns(); tl.draw(); WT.toast('Run saved'); } }];
      if (!isNew) acts.unshift({ label: 'Delete run', cls: 'danger', fn: (c) => { c(); WT.confirm('Delete run', 'Deletes the run label only. The recorded data stays.', 'Delete', () => { WT.runs.splice(WT.runs.indexOf(r), 1); if (WT.recRun === r) WT.recRun = null; renderRuns(); tl.draw(); }, 'danger'); } });
      WT.modal({ title: isNew ? 'Save selection as run' : 'Edit run', body, actions: acts });
    }
    function renderUsb() {
      const u = WT.usb;
      q('[data-usb]').innerHTML = u.present ? `<div style="display:flex;gap:12px;align-items:center"><span style="width:40px;height:40px;color:var(--accent)">${icon.usb}</span><div style="flex:1"><b>${esc(u.name)}</b><div class="muted" style="font-size:14px">${u.size} · ${u.free} free</div></div><button class="btn" data-ej>Eject</button></div>`
        : `<p class="muted" style="margin:0 0 10px">Plug a USB stick into the touchscreen's USB port.</p><button class="btn sm" data-ins>Simulate inserting a stick</button>`;
      const ej = q('[data-ej]'); if (ej) ej.onclick = () => { u.present = false; renderUsb(); WT.toast('You can remove the USB stick now'); };
      const ins = q('[data-ins]'); if (ins) ins.onclick = () => { u.present = true; renderUsb(); };
    }
    renderRuns(); renderUsb();
    const off = () => {}; WT.on('runs', () => document.body.contains(el) && renderRuns()); WT.on('usb', () => document.body.contains(el) && renderUsb());
    return { destroy: () => { tl.destroy(); off(); } };
  };

  // ---------- export dialog ----------
  WT.openExport = function ({ range, run } = {}) {
    let mode = run ? 'run' : range ? 'range' : 'run', runSel = run || WT.runs[0], lastMin = 30, sep = ',', iso = true, raw = false;
    const body = h(`<div style="display:flex;flex-direction:column;gap:14px">
      <div><div class="label">Time range</div><div class="seg" data-rm style="margin-top:6px"><button data-m="run">A run</button><button data-m="last">Last minutes</button>${range ? '<button data-m="range">Selection</button>' : ''}<button data-m="all">Everything</button></div><div data-rd style="margin-top:10px"></div></div>
      <div class="grid2"><div><div class="label">Channels</div><label style="display:flex;gap:8px;align-items:center;margin-top:8px"><input type="checkbox" id="exp-raw" style="width:20px;height:20px"> Include raw node values (Δp raw, load-cell counts)</label></div>
        <div><div class="label">Format</div><div style="margin-top:6px;font-size:15px">CSV, one column per channel (same layout as before)</div>
          <label style="display:flex;gap:8px;align-items:center;margin-top:6px"><input type="checkbox" id="exp-iso" checked style="width:20px;height:20px"> Add readable date/time column</label></div></div>
      <div><div class="label">Preview</div><div class="code" data-prev style="margin-top:6px"></div></div>
      <div data-dest></div><div data-prog></div></div>`);
    const q = (s) => body.querySelector(s);
    const rng = () => mode === 'run' ? [runSel.t0, runSel.t1 ?? S.last()] : mode === 'last' ? [S.last() - lastMin * 60, S.last()] : mode === 'range' ? range : [S.first(), S.last()];
    const keys = () => WT.channels.filter((c) => raw || c.kind !== 'node' || c.key === 'tair').map((c) => c.key);
    function renderR() {
      body.querySelectorAll('[data-rm] button').forEach((b) => b.classList.toggle('on', b.dataset.m === mode));
      const d = q('[data-rd]');
      if (mode === 'run') { d.innerHTML = `<div class="field"><label class="label" for="exp-run">Run</label><select id="exp-run">${WT.runs.map((r) => `<option value="${r.id}" ${r === runSel ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</select></div>`; d.querySelector('select').onchange = (e) => { runSel = WT.runs.find((r) => String(r.id) === e.target.value); prev(); }; }
      else if (mode === 'last') { d.innerHTML = `<button class="btn" data-lm>Last <b class="num">${lastMin}</b> minutes ${icon.edit}</button>`; d.querySelector('[data-lm]').onclick = () => WT.keypad({ title: 'Last minutes', unit: 'min', value: lastMin, min: 1, max: 600, dig: 0, onOk: (v) => { lastMin = v; renderR(); } }); }
      else d.innerHTML = '';
      prev();
    }
    function prev() {
      const [a, b] = rng(), ks = keys(), j0 = S.lower(a), j1 = S.lower(b), n = Math.max(0, j1 - j0);
      const head = ['Timestamp', ...(iso ? ['Time'] : []), 'Run', 'Sequence', 'Step', ...ks.map((k) => `${WT.ch[k].label}${WT.ch[k].unit ? ' [' + WT.ch[k].unit + ']' : ''}`)];
      const rows = [head.join(',')];
      for (let j = j0; j < Math.min(j1, j0 + 3); j++) { const t = S.T(j); rows.push([t.toFixed(1), ...(iso ? [new Date(t * 1000).toISOString()] : []), mode === 'run' ? `"${runSel.name}"` : '', '', '', ...ks.map((k) => { const v = S.V(k, j); return isNaN(v) ? '' : v.toFixed(WT.ch[k].dig + 1); })].join(',')); }
      rows.push(`… ${n.toLocaleString('en')} rows · ${ks.length} channels · about ${fmt((n * (ks.length * 8 + 40)) / 1e6, 1)} MB`);
      q('[data-prev]').textContent = rows.join('\n');
      const u = WT.usb, name = `windtunnel_${WT.date(a)}_${WT.time(a, false).replace(':', '')}${mode === 'run' ? '_' + runSel.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 30) : ''}.csv`;
      q('[data-dest]').innerHTML = u.present ? `<div class="note">Saves <b class="mono">${esc(name)}</b> to the USB stick <b>${esc(u.name)}</b> (${u.free} free).</div>` : `<div class="note warn">No USB stick found. Plug one into the touchscreen's USB port. <button class="btn sm" data-ins style="margin-left:8px">Simulate inserting a stick</button></div>`;
      const ins = q('[data-ins]'); if (ins) ins.onclick = () => { u.present = true; WT.emit('usb'); prev(); };
      body._name = name;
    }
    body.querySelectorAll('[data-rm] button').forEach((b) => (b.onclick = () => { mode = b.dataset.m; renderR(); }));
    q('#exp-raw').onchange = (e) => { raw = e.target.checked; prev(); };
    q('#exp-iso').onchange = (e) => { iso = e.target.checked; prev(); };
    renderR();
    WT.modal({ title: 'Export to USB stick', body, actions: [{ label: 'Close', fn: (c) => c() }, { label: `${icon.export} Export`, cls: 'pri', fn: (c, mb) => {
      if (!WT.usb.present) { WT.toast('Plug in a USB stick first'); return; }
      const p = q('[data-prog]'); let k = 0;
      p.innerHTML = `<div class="bar"><i></i></div><div class="muted" style="font-size:14px;margin-top:6px" data-pt>Writing…</div>`;
      const iv = setInterval(() => { k += 7; p.querySelector('i').style.width = Math.min(100, k) + '%'; if (k >= 100) { clearInterval(iv); p.querySelector('[data-pt]').innerHTML = `<b style="color:var(--ok)">Saved ${esc(body._name)}.</b> Eject the stick on the Data screen before removing it.`; } }, 120);
    } }] });
  };
})();
