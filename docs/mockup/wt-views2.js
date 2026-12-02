/* Screens, part 2: Sequences (optional module), Channels, Calibration. */
(function () {
  const { h, icon, fmt, esc } = WT;
  const C = WT.ctl, S = WT.store;
  const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
  function canvasIn(box, draw) {
    const cv = h('<canvas style="position:absolute;inset:0;width:100%;height:100%"></canvas>'); box.style.position = 'relative'; box.append(cv);
    const ctx = cv.getContext('2d');
    const ro = new ResizeObserver(() => { const r = box.getBoundingClientRect(), d = devicePixelRatio || 1; cv.width = r.width * d; cv.height = r.height * d; ctx.setTransform(d, 0, 0, d, 0, 0); draw(ctx, r.width, r.height); });
    ro.observe(box); return { redraw: () => { const r = box.getBoundingClientRect(); draw(ctx, r.width, r.height); }, destroy: () => ro.disconnect() };
  }

  // ---------- Sequences ----------
  const seqDur = (s) => s.steps.reduce((a, b) => a + b.dur, 0);
  const stepTxt = (st) => (st.type === 'hold' ? `Hold ${fmt(WT.vconv(st.v), 1)} ${WT.vunit()}` : `Ramp ${fmt(WT.vconv(st.from), 1)} → ${fmt(WT.vconv(st.to), 1)} ${WT.vunit()}`);
  WT.views.sequences = function (root) {
    let selI = 0, edit = null;
    const el = h(`<div class="page">
      <div class="page-h"><div><h1>Sequences</h1><p>Optional speed programs that run the airspeed controller for you and save a run. For most lab work, set the airspeed by hand on the Tunnel screen.</p></div></div>
      <div class="cols"><div style="display:flex;flex-direction:column;gap:16px">
        <section class="panel"><div class="ph"><h2>Programs</h2><span class="sp"></span><button class="btn sm" data-new>${icon.plus}New</button></div><div class="tw"><table class="t" data-list></table></div></section>
        <section class="panel"><div class="ph"><h2>Test matrix</h2><span class="sp"></span><span class="pill">planned</span></div><div class="pb">
          <p style="margin:0">Airspeed × angle-of-attack grid: at each point the tunnel settles, averages for a set time and stores one result row, so a polar can be read off directly. Automatic AoA needs an AoA actuator node; until then the operator sets the angle by hand when prompted.</p></div></section>
      </div>
      <section class="panel" data-detail></section></div></div>`);
    root.append(el);
    const q = (s) => el.querySelector(s);
    function list() {
      q('[data-list]').innerHTML = `<tr><th>Program</th><th class="r">Steps</th><th class="r">Length</th><th class="r">At the end</th></tr>` + WT.sequences.map((s, i) => `<tr class="${i === selI ? 'sel' : ''}" data-i="${i}" style="cursor:pointer"><td><b>${esc(s.name)}</b></td><td class="r num">${s.steps.length}</td><td class="r num">${WT.dur(seqDur(s))}</td><td class="r">${s.end === 'stop' ? 'Stop fan' : 'Keep last speed'}</td></tr>`).join('');
      el.querySelectorAll('[data-i]').forEach((r) => (r.onclick = () => { selI = +r.dataset.i; edit = null; list(); detail(); }));
    }
    let prof = null;
    function detail() {
      const s = edit || WT.sequences[selI], Q = WT.seq, act = Q.active === WT.sequences[selI] && !edit;
      const d = q('[data-detail]'); prof && prof.destroy();
      d.innerHTML = `<div class="ph"><h2>${edit ? 'Edit program' : esc(s.name)}</h2><span class="sp"></span>${edit ? '' : `<button class="btn sm" data-ed>${icon.edit}Edit</button>`}</div>
        <div class="pb" style="display:flex;flex-direction:column;gap:14px">
          ${edit ? `<div class="field"><label class="label" for="seq-name">Name</label><input id="seq-name" value="${esc(s.name)}"></div>` : ''}
          <div style="height:150px" data-prof></div>
          <div class="steplist">${s.steps.map((st, i) => `<div class="st ${act && Q.idx === i ? 'cur' : ''}"><span class="num muted">${i + 1}</span>
            ${edit ? `<div class="seg sm" data-ty="${i}"><button data-t="hold" class="${st.type === 'hold' ? 'on' : ''}">Hold</button><button data-t="ramp" class="${st.type === 'ramp' ? 'on' : ''}">Ramp</button></div>
              <span style="display:flex;gap:6px;flex-wrap:wrap">${st.type === 'hold' ? `<button class="btn sm" data-f="${i}:v">${fmt(WT.vconv(st.v), 1)} ${WT.vunit()}</button>` : `<button class="btn sm" data-f="${i}:from">${fmt(WT.vconv(st.from), 1)}</button>→<button class="btn sm" data-f="${i}:to">${fmt(WT.vconv(st.to), 1)} ${WT.vunit()}</button>`}<button class="btn sm" data-f="${i}:dur">${st.dur} s</button></span>
              <button class="iconbtn" data-del="${i}" aria-label="Remove step">${icon.x}</button>`
            : `<span>${st.type === 'hold' ? 'Hold' : 'Ramp'}</span><span>${stepTxt(st)}</span><span class="num muted">${act && Q.idx === i ? `${fmt(Q.tIn, 0)} / ` : ''}${st.dur} s</span>`}</div>`).join('')}</div>
          ${edit ? `<div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn" data-add="hold">${icon.plus}Hold step</button><button class="btn" data-add="ramp">${icon.plus}Ramp step</button><span style="flex:1"></span>
              <div class="seg sm" data-end><button data-e="stop" class="${s.end === 'stop' ? 'on' : ''}">Then stop fan</button><button data-e="hold" class="${s.end === 'hold' ? 'on' : ''}">Then keep speed</button></div></div>
              <div style="display:flex;gap:10px;justify-content:flex-end"><button class="btn" data-cancel>Cancel</button><button class="btn pri" data-save>Save program</button></div>`
          : `<div style="display:flex;gap:10px;flex-wrap:wrap">${act ? `<button class="btn lg" data-pause>${Q.paused ? icon.play + 'Resume' : icon.pause + 'Pause'}</button><button class="btn lg danger" data-sstop>${icon.stop}Stop program</button>`
              : `<button class="btn go lg" data-run ${Q.active ? 'disabled' : ''}>${icon.play}Run program</button>`}<span class="muted" style="align-self:center;font-size:14px">${WT.dur(seqDur(s))} · starts airspeed control and saves a run</span></div>`}
        </div>`;
      const box = d.querySelector('[data-prof]');
      prof = canvasIn(box, (ctx, w, hh) => {
        ctx.clearRect(0, 0, w, hh); const L = 36, B = 20, pw = w - L - 6, ph = hh - B - 6, tot = seqDur(s) || 1;
        ctx.strokeStyle = css('--line-2'); ctx.fillStyle = css('--muted'); ctx.font = '12px Barlow, system-ui'; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
        for (let v = 0; v <= 20; v += 5) { const y = 6 + ph - (v / 20) * ph; ctx.beginPath(); ctx.moveTo(L, y); ctx.lineTo(L + pw, y); ctx.stroke(); ctx.fillText(String(v), L - 6, y); }
        ctx.strokeStyle = css('--set'); ctx.lineWidth = 2.5; ctx.beginPath(); let t = 0;
        const X = (t) => L + (t / tot) * pw, Y = (v) => 6 + ph - (Math.min(v, 20) / 20) * ph;
        s.steps.forEach((st, i) => { const a = st.type === 'hold' ? st.v : st.from, b = st.type === 'hold' ? st.v : st.to; i ? ctx.lineTo(X(t), Y(a)) : ctx.moveTo(X(t), Y(a)); t += st.dur; ctx.lineTo(X(t), Y(b)); });
        ctx.stroke();
        if (act) { let tt = 0; for (let i = 0; i < Q.idx; i++) tt += s.steps[i].dur; tt += Q.tIn; ctx.strokeStyle = css('--fg'); ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(X(tt), 6); ctx.lineTo(X(tt), 6 + ph); ctx.stroke(); }
        ctx.fillStyle = css('--muted'); ctx.textAlign = 'center'; ctx.textBaseline = 'top'; ctx.fillText('0 s', L, 6 + ph + 4); ctx.fillText(`${tot} s`, L + pw - 12, 6 + ph + 4);
      });
      const on = (sel, fn) => d.querySelectorAll(sel).forEach((b) => (b.onclick = () => fn(b)));
      on('[data-ed]', () => { edit = JSON.parse(JSON.stringify(WT.sequences[selI])); detail(); });
      on('[data-run]', () => { WT.seqStart(selI); WT.toast('Program started'); detail(); });
      on('[data-pause]', () => { Q.paused = !Q.paused; detail(); });
      on('[data-sstop]', () => { WT.seqStop(); WT.stop('user'); detail(); });
      if (edit) {
        d.querySelectorAll('[data-ty] button').forEach((b) => (b.onclick = () => { const i = +b.parentElement.dataset.ty, st = edit.steps[i], v = st.v ?? st.to ?? 10; edit.steps[i] = b.dataset.t === 'hold' ? { type: 'hold', v, dur: st.dur } : { type: 'ramp', from: v, to: v, dur: st.dur }; detail(); }));
        on('[data-f]', (b) => { const [i, f] = b.dataset.f.split(':'), st = edit.steps[+i], isDur = f === 'dur'; WT.keypad({ title: isDur ? 'Step length' : 'Airspeed', unit: isDur ? 's' : WT.vunit(), value: isDur ? st.dur : WT.vconv(st[f]), min: isDur ? 1 : 0, max: isDur ? 3600 : +fmt(WT.vconv(C.maxV), 0), dig: isDur ? 0 : 1, onOk: (v) => { st[f] = isDur ? v : WT.vback(v); detail(); } }); });
        on('[data-del]', (b) => { edit.steps.splice(+b.dataset.del, 1); detail(); });
        on('[data-add]', (b) => { edit.steps.push(b.dataset.add === 'hold' ? { type: 'hold', v: 10, dur: 30 } : { type: 'ramp', from: 0, to: 10, dur: 30 }); detail(); });
        on('[data-end] button', (b) => { edit.end = b.dataset.e; detail(); });
        on('[data-cancel]', () => { if (edit._new) WT.sequences.pop(); edit = null; list(); detail(); });
        on('[data-save]', () => { edit.name = d.querySelector('#seq-name').value || edit.name; delete edit._new; WT.sequences[selI] = edit; edit = null; list(); detail(); WT.toast('Program saved'); });
      }
    }
    q('[data-new]').onclick = () => { WT.sequences.push({ name: 'New program', end: 'stop', steps: [{ type: 'hold', v: 10, dur: 30 }] }); selI = WT.sequences.length - 1; edit = JSON.parse(JSON.stringify(WT.sequences[selI])); edit._new = true; list(); detail(); };
    list(); detail();
    let lastIdx = -1, lastAct = null, t = 0;
    return { tick: () => { const Q = WT.seq; if (Q.active !== lastAct || Q.idx !== lastIdx) { lastAct = Q.active; lastIdx = Q.idx; if (!edit) { list(); detail(); } } else if (Q.active && !edit && Date.now() - t > 500) { t = Date.now(); prof && prof.redraw(); const c = q('.st.cur .num.muted:last-child'); if (c) c.textContent = `${fmt(Q.tIn, 0)} / ${Q.active.steps[Q.idx].dur} s`; } }, destroy: () => prof && prof.destroy() };
  };

  // Safe formula evaluator: numbers, names, + − * / ^, parentheses and whitelisted functions.
  function evalExpr(src, env) {
    const s = src.replace(/\s+/g, ''); let i = 0;
    const primary = () => {
      if (s[i] === '(') { i++; const v = expr(); if (s[i++] !== ')') throw new Error('Missing )'); return v; }
      if (s[i] === '-') { i++; return -primary(); }
      let m = /^(\d+\.?\d*|\.\d+)(e[-+]?\d+)?/i.exec(s.slice(i)); if (m) { i += m[0].length; return parseFloat(m[0]); }
      m = /^[a-zA-Z_]\w*/.exec(s.slice(i));
      if (m) { i += m[0].length; const n = m[0];
        if (s[i] === '(') { i++; const a = []; if (s[i] !== ')') { a.push(expr()); while (s[i] === ',') { i++; a.push(expr()); } } if (s[i++] !== ')') throw new Error('Missing )'); if (typeof env[n] !== 'function') throw new Error(`Unknown function "${n}"`); return env[n](...a); }
        if (!(n in env) || typeof env[n] === 'function') throw new Error(`Unknown name "${n}"`); return env[n]; }
      throw new Error(s[i] ? `Unexpected "${s[i]}"` : 'Formula ends too early');
    };
    const pow = () => { let v = primary(); if (s[i] === '^') { i++; v = Math.pow(v, pow()); } return v; };
    const term = () => { let v = pow(); while (s[i] === '*' || s[i] === '/') { const o = s[i++], r = pow(); v = o === '*' ? v * r : v / r; } return v; };
    const expr = () => { let v = term(); while (s[i] === '+' || s[i] === '-') { const o = s[i++], r = term(); v = o === '+' ? v + r : v - r; } return v; };
    const v = expr(); if (i < s.length) throw new Error(`Unexpected "${s[i]}"`); return v;
  }

  // ---------- Channels ----------
  const KIND = { node: ['Node', 'acc'], derived: ['Built-in', 'ok'], virtual: ['Formula', 'warn'], system: ['System', ''] };
  WT.views.channels = function (root) {
    const el = h(`<div class="page">
      <div class="page-h"><div><h1>Channels</h1><p>Every measured, computed or commanded value. Nodes deliver raw values; calibration and physics are applied here on the Pi.</p></div><span class="sp"></span><button class="btn" data-add>${icon.plus}Formula channel</button></div>
      <div class="cols">
        <section class="panel"><div class="ph"><h2>All channels</h2></div><div class="tw"><table class="t" data-tab></table></div></section>
        <div style="display:flex;flex-direction:column;gap:16px">
          <section class="panel"><div class="ph"><h2>Model &amp; constants</h2><span class="sp"></span><span class="muted" style="font-size:13px">anyone can change</span></div><div class="pb" data-const></div></section>
          <section class="panel"><div class="ph"><h2>Formula channels</h2></div><div class="pb" style="display:flex;flex-direction:column;gap:10px" data-virt></div></section>
        </div></div></div>`);
    root.append(el);
    const q = (s) => el.querySelector(s), M = WT.model;
    function consts() {
      const rows = [['Model', M.name, null], ['Angle of attack (by hand)', `${fmt(M.aoa, 1)} °`, ['aoa', '°', -15, 25, 1]], ['Chord c', `${fmt(M.chord, 3)} m`, ['chord', 'm', 0.01, 1, 3]], ['Span b', `${fmt(M.span, 3)} m`, ['span', 'm', 0.01, 1, 3]],
        ['Reference area A = c · b', `${fmt(M.chord * M.span, 4)} m²`, null], ['Ambient pressure', `${fmt(M.pAmb, 1)} hPa`, ['pAmb', 'hPa', 800, 1100, 1]]];
      q('[data-const]').innerHTML = `<table class="t">${rows.map(([n, v, e], i) => `<tr><td>${esc(n)}</td><td class="r num">${esc(v)}</td><td class="r">${e ? `<button class="btn sm" data-c="${i}">${icon.edit}</button>` : ''}</td></tr>`).join('')}</table><p class="muted" style="font-size:13px;margin:8px 0 0">Constants are saved with every run and can be used in formulas as <span class="mono">area</span>, <span class="mono">chord</span>, <span class="mono">span</span>, <span class="mono">aoa</span>.</p>`;
      el.querySelectorAll('[data-c]').forEach((b) => (b.onclick = () => { const [k, u, mn, mx, dg] = rows[+b.dataset.c][2]; WT.keypad({ title: rows[+b.dataset.c][0], unit: u, value: M[k], min: mn, max: mx, dig: dg, onOk: (v) => { M[k] = v; consts(); } }); }));
    }
    function virt() {
      q('[data-virt]').innerHTML = WT.channels.filter((c) => c.kind === 'virtual').map((c) => `<div style="display:flex;gap:10px;align-items:center"><b style="min-width:52px">${esc(c.label)}</b><span class="code" style="flex:1;padding:4px 8px">${esc(c.formula)}</span><button class="btn sm" data-v="${c.key}">${icon.edit}</button></div>`).join('') + '<p class="muted" style="font-size:13px;margin:0">Editing formulas needs the admin PIN. Values below 3 Pa dynamic pressure are not computed.</p>';
      el.querySelectorAll('[data-v]').forEach((b) => (b.onclick = () => WT.requireAdmin(() => formula(WT.ch[b.dataset.v]), 'Changing formula channels needs the admin PIN.')));
    }
    function formula(c) {
      const isNew = !c; c = c || { key: 'new', label: 'q / (0.5 · ρ)', unit: 'm²/s²', formula: 'q / (0.5 * rho)', kind: 'virtual' };
      const body = h(`<div style="display:flex;flex-direction:column;gap:12px"><div class="grid2"><div class="field"><label class="label" for="f-name">Name</label><input id="f-name" value="${esc(c.label)}"></div><div class="field"><label class="label" for="f-unit">Unit</label><input id="f-unit" value="${esc(c.unit)}"></div></div>
        <div class="field"><label class="label" for="f-expr">Formula</label><input id="f-expr" class="mono" value="${esc(c.formula)}"></div>
        <div class="muted" style="font-size:14px">Names you can use: ${['airspeed', 'q', 'rho', 'tair', 'lift', 'drag', 'moment', 'area', 'chord', 'span', 'aoa'].map((x) => `<span class="mono">${x}</span>`).join(', ')}. Functions: sqrt, abs, min, max, sin, cos, pi.</div>
        <div class="note" data-res></div></div>`);
      const test = () => { const ex = body.querySelector('#f-expr').value; let r; try { const env = { airspeed: S.latest('airspeed'), q: S.latest('q'), rho: S.latest('rho'), tair: S.latest('tair'), lift: S.latest('lift'), drag: S.latest('drag'), moment: S.latest('moment'), area: WT.model.chord * WT.model.span, chord: WT.model.chord, span: WT.model.span, aoa: WT.model.aoa, sqrt: Math.sqrt, abs: Math.abs, min: Math.min, max: Math.max, sin: Math.sin, cos: Math.cos, pi: Math.PI }; r = evalExpr(ex, env); body.querySelector('[data-res]').innerHTML = `Current value: <b class="num">${fmt(r, 4)}</b> ${esc(body.querySelector('#f-unit').value)}`; } catch (e) { body.querySelector('[data-res]').innerHTML = `<span style="color:var(--crit)">${esc(e.message)}</span>`; } };
      body.querySelector('#f-expr').oninput = test; test();
      WT.modal({ title: isNew ? 'New formula channel' : 'Edit ' + c.label, body, actions: [{ label: 'Cancel', fn: (x) => x() }, { label: 'Save', cls: 'pri', fn: (x) => { if (!isNew) { c.label = body.querySelector('#f-name').value; c.unit = body.querySelector('#f-unit').value; c.formula = body.querySelector('#f-expr').value; } x(); virt(); tab(); WT.toast(isNew ? 'Mockup: new channels are not computed' : 'Formula saved'); } }] });
    }
    q('[data-add]').onclick = () => WT.requireAdmin(() => formula(null), 'Adding formula channels needs the admin PIN.');
    function tab() {
      q('[data-tab]').innerHTML = `<tr><th>Channel</th><th class="r">Now</th><th>Unit</th><th>Source</th></tr>` + WT.channels.map((c) => `<tr style="cursor:pointer" data-k="${c.key}"><td><span style="display:inline-block;width:10px;height:10px;border-radius:50%;background:var(${c.color});margin-right:8px"></span><b>${esc(c.label)}</b> <span class="pill ${KIND[c.kind][1]}" style="font-size:11px;padding:1px 7px">${KIND[c.kind][0]}</span></td><td class="r num" data-now="${c.key}"></td><td class="muted">${esc(c.unit || '–')}</td><td class="muted" style="font-size:14px">${c.kind === 'virtual' ? `<span class="mono">${esc(c.formula)}</span>` : esc(c.source)}</td></tr>`).join('');
      el.querySelectorAll('[data-k]').forEach((r) => (r.onclick = () => WT.openChart([r.dataset.k], null, 120)));
      now();
    }
    const now = () => el.querySelectorAll('[data-now]').forEach((td) => { const c = WT.ch[td.dataset.now]; td.textContent = fmt(S.latest(c.key), c.dig); });
    consts(); virt(); tab();
    let t = 0; return { tick: () => { if (Date.now() - t > 500) { t = Date.now(); now(); } } };
  };

  // ---------- Calibration ----------
  WT.views.calibration = function (root) {
    const A = WT.cal.airspeed, B = WT.cal.balance;
    const el = h(`<div class="page">
      <div class="page-h"><div><h1>Calibration</h1><p>Zeroing and taring are part of normal use. New calibrations and controller tuning need the admin PIN.</p></div></div>
      <div class="cols">
        <section class="panel"><div class="ph"><h2>Airspeed (pitot + SDP811)</h2><span class="sp"></span><button class="btn sm" data-newcal>${icon.lock}New calibration</button></div>
          <div class="pb" style="display:flex;flex-direction:column;gap:12px">
            <div style="height:260px" data-curve></div>
            <div class="code">Δp_true = ${fmt(A.a, 3)} · s ${A.b < 0 ? '−' : '+'} ${fmt(Math.abs(A.b), 5)} · s²      (s = sensor reading in Pa)\nv = √(2 · Δp_true / ρ),   ρ = p_amb / (287.05 · T)</div>
            <dl class="kv"><dt>Calibrated</dt><dd>${esc(A.date)}</dd><dt>Reference</dt><dd>${esc(A.reference)}</dd><dt>Tubing</dt><dd>${esc(A.tubing)}. Changing tubes or the Prandtl tube needs a new calibration.</dd><dt>Accuracy</dt><dd>±0.36 m/s above 3 m/s (fit residuals); below 3 m/s low confidence</dd><dt>Zero offset</dt><dd class="num" data-zero></dd></dl>
          </div></section>
        <div style="display:flex;flex-direction:column;gap:16px">
          <section class="panel"><div class="ph"><h2>Force balance</h2><span class="sp"></span><button class="btn sm" data-tare>Tare</button><button class="btn sm" data-wcal>${icon.lock}Calibrate</button></div>
            <div class="tw"><table class="t"><tr><th>Load cell</th><th class="r">Factor</th><th class="r">Tare</th><th class="r">Now</th></tr>
              ${[['Lift front', 'lf_raw'], ['Lift rear', 'lr_raw'], ['Drag', 'dr_raw']].map(([n, k], i) => `<tr><td>${n}</td><td class="r num">${B.k[i]} counts/N</td><td class="r num" data-tare-v="${i}"></td><td class="r num" data-raw="${k}"></td></tr>`).join('')}</table></div>
            <div class="pb"><dl class="kv"><dt>Geometry</dt><dd>Lift cells ${fmt(B.d * 1000, 0)} mm apart; moment about the balance centre</dd><dt>Calibrated</dt><dd>${esc(B.date)} · ${esc(B.method)}</dd></dl></div></section>
          <section class="panel"><div class="ph"><h2>Airspeed controller</h2><span class="sp"></span><button class="btn sm" data-tune>${icon.lock}Tune</button></div><div class="pb" data-ctl></div></section>
        </div></div></div>`);
    root.append(el);
    const q = (s) => el.querySelector(s);
    const curve = canvasIn(q('[data-curve]'), (ctx, w, hh) => {
      ctx.clearRect(0, 0, w, hh); const L = 46, Bm = 34, pw = w - L - 12, ph = hh - Bm - 10, X = (s) => L + (s / 14) * pw, Y = (p) => 10 + ph - (p / 250) * ph;
      ctx.strokeStyle = css('--line-2'); ctx.fillStyle = css('--muted'); ctx.font = '12px Barlow, system-ui'; ctx.textBaseline = 'middle'; ctx.textAlign = 'right';
      for (let p = 0; p <= 250; p += 50) { ctx.beginPath(); ctx.moveTo(L, Y(p)); ctx.lineTo(L + pw, Y(p)); ctx.stroke(); ctx.fillText(p, L - 6, Y(p)); }
      ctx.textAlign = 'center'; ctx.textBaseline = 'top'; for (let s = 0; s <= 14; s += 2) ctx.fillText(s, X(s), 10 + ph + 4);
      ctx.fillText('SDP811 reading s [Pa]', L + pw / 2, 10 + ph + 18);
      ctx.save(); ctx.translate(12, 10 + ph / 2); ctx.rotate(-Math.PI / 2); ctx.fillText('Reference Δp [Pa]', 0, 0); ctx.restore();
      ctx.strokeStyle = css('--faint'); ctx.setLineDash([5, 4]); ctx.beginPath(); ctx.moveTo(X(0), Y(0)); ctx.lineTo(X(14), Y(14 * 17.5)); ctx.stroke(); ctx.setLineDash([]);
      ctx.strokeStyle = css('--accent'); ctx.lineWidth = 2.5; ctx.beginPath(); for (let s = 0; s <= 13.9; s += 0.1) { const p = A.a * s + A.b * s * s; s ? ctx.lineTo(X(s), Y(p)) : ctx.moveTo(X(s), Y(p)); } ctx.stroke();
      ctx.fillStyle = css('--set'); for (const [s, p] of A.points) { ctx.beginPath(); ctx.arc(X(s), Y(p), 4.5, 0, 7); ctx.fill(); }
      const sNow = S.latest('dp_raw'); if (!isNaN(sNow)) { ctx.strokeStyle = css('--fg'); ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(X(sNow), 10); ctx.lineTo(X(sNow), 10 + ph); ctx.stroke(); }
      ctx.textAlign = 'left'; ctx.textBaseline = 'top'; ctx.fillStyle = css('--muted');
      ctx.fillText('● measured points   — fitted curve   - - old factor 17.5   | now', L + 8, 14);
    });
    function ctl() { q('[data-ctl]').innerHTML = `<dl class="kv"><dt>Structure</dt><dd>PI + feedforward from the fan map, anti-windup</dd><dt>Gains</dt><dd class="num">Kp ${fmt(C.kp, 2)} %/(m/s) · Ki ${fmt(C.ki, 2)} %/(m·s⁻¹·s)</dd><dt>Feedforward</dt><dd>${C.ff ? 'on' : 'off'}</dd><dt>Setpoint ramp</dt><dd class="num">${fmt(C.ramp, 1)} m/s per s</dd><dt>Max airspeed</dt><dd class="num">${fmt(C.maxV, 1)} m/s</dd></dl>`; }
    ctl();
    q('[data-tune]').onclick = () => WT.requireAdmin(() => {
      const f = [['kp', 'Kp', '%/(m/s)', 0, 20, 2], ['ki', 'Ki', '', 0, 10, 2], ['ramp', 'Setpoint ramp', 'm/s per s', 0.2, 10, 1], ['maxV', 'Max airspeed', 'm/s', 5, 30, 1]];
      const body = h(`<div style="display:flex;flex-direction:column;gap:10px">${f.map(([k, n, u]) => `<div style="display:flex;align-items:center;gap:10px"><span style="flex:1">${n} <span class="muted">${u}</span></span><button class="btn num" data-k="${k}">${fmt(C[k], 2)}</button></div>`).join('')}
        <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="tune-ff" ${C.ff ? 'checked' : ''} style="width:20px;height:20px"> Feedforward from fan map</label>
        <div class="note" style="font-size:14px">Tip: change one gain at a time and watch the airspeed plot after a setpoint step. Changes apply immediately.</div></div>`);
      body.querySelectorAll('[data-k]').forEach((b) => (b.onclick = () => { const r = f.find((x) => x[0] === b.dataset.k); WT.keypad({ title: r[1], unit: r[2], value: C[r[0]], min: r[3], max: r[4], dig: r[5], onOk: (v) => { C[r[0]] = v; b.textContent = fmt(v, 2); ctl(); } }); }));
      body.querySelector('#tune-ff').onchange = (e) => { C.ff = e.target.checked; ctl(); };
      WT.modal({ title: 'Tune airspeed controller', body, actions: [{ label: 'Done', cls: 'pri', fn: (c) => c() }] });
    }, 'Controller tuning needs the admin PIN.');
    q('[data-tare]').onclick = () => (C.running ? WT.toast('Stop the fan first') : WT.confirm('Tare balance', 'Averages 2 s of each load cell and stores it as zero. Do not touch the model.', 'Tare now', () => { ['lf_raw', 'lr_raw', 'dr_raw'].forEach((k, i) => (B.tare[i] = S.stats(k, 2).mean)); WT.toast('Balance tared'); }));
    q('[data-wcal]').onclick = () => WT.requireAdmin(() => wizard('balance'), 'Calibrating the balance needs the admin PIN.');
    q('[data-newcal]').onclick = () => WT.requireAdmin(() => wizard('airspeed'), 'A new airspeed calibration needs the admin PIN.');
    function wizard(kind) {
      const pts = [], air = kind === 'airspeed';
      const body = h(`<div style="display:flex;flex-direction:column;gap:12px">
        <p style="margin:0">${air ? 'Set a steady airspeed (Tunnel screen or the buttons below), hold the reference instrument next to the Prandtl tube, then capture. Repeat over the whole range; 8–15 points recommended.' : 'Choose a load cell, hang a known mass on the model and capture. Start with no mass, then add weights.'}</p>
        ${air ? `<div style="display:flex;gap:8px;flex-wrap:wrap">${[20, 35, 50, 65, 80].map((u) => `<button class="btn sm" data-u="${u}">Fan ${u} %</button>`).join('')}<button class="btn sm" data-u="0">Stop</button></div>` : `<div class="seg sm" data-cell><button class="on">Lift front</button><button>Lift rear</button><button>Drag</button></div>`}
        <div class="tw"><table class="t" data-pts></table></div>
        <button class="btn pri" data-cap>${icon.plus}Capture point (average 5 s)</button><div class="note" data-fit>Capture at least 3 points to see the fit.</div></div>`);
      const show = () => {
        body.querySelector('[data-pts]').innerHTML = `<tr><th>#</th><th class="r">${air ? 'Sensor s [Pa]' : 'Raw [counts]'}</th><th class="r">${air ? 'Reference [Pa]' : 'Mass [g]'}</th></tr>` + pts.map((p, i) => `<tr><td>${i + 1}</td><td class="r num">${fmt(p[0], air ? 2 : 0)}</td><td class="r num">${fmt(p[1], 1)}</td></tr>`).join('');
        if (pts.length >= 3) { const n = pts.length; let sx = 0, sy = 0, sxx = 0, sxy = 0; pts.forEach(([x, y]) => { sx += x; sy += y; sxx += x * x; sxy += x * y; }); const k = (n * sxy - sx * sy) / (n * sxx - sx * sx); body.querySelector('[data-fit]').innerHTML = air ? `Linear check: slope ${fmt(k, 2)} (old curve ≈ 18–20). The real backend fits the quadratic and shows the residuals.` : `Factor: <b class="num">${fmt(1000 / (k * 9.81) * 1, 0)}</b> counts/N from ${n} points.`; }
      };
      if (air) body.querySelectorAll('[data-u]').forEach((b) => (b.onclick = () => { if (+b.dataset.u === 0) WT.stop('user'); else { WT.setMode('manual'); C.manual = +b.dataset.u; WT.start(); } }));
      else body.querySelectorAll('[data-cell] button').forEach((b) => (b.onclick = () => { body.querySelectorAll('[data-cell] button').forEach((x) => x.classList.toggle('on', x === b)); }));
      body.querySelector('[data-cap]').onclick = () => {
        const x = S.stats(air ? 'dp_raw' : 'lf_raw', 5).mean;
        WT.keypad({ title: air ? 'Reference reading' : 'Known mass', unit: air ? 'Pa' : 'g', value: '', min: 0, max: air ? 500 : 2000, dig: 1, hint: air ? 'Value shown by the handheld instrument' : 'Total mass hanging on the model', onOk: (v) => { pts.push(air ? [x, v] : [x, v]); show(); } });
      };
      show();
      WT.modal({ title: air ? 'New airspeed calibration' : 'Calibrate force balance', body, actions: [{ label: 'Cancel', fn: (c) => c() }, { label: 'Save calibration', cls: 'pri', fn: (c) => { if (pts.length < 3) { WT.toast('Capture at least 3 points'); return; } c(); WT.toast('Mockup: calibration not applied'); } }] });
    }
    let t = 0;
    return { tick: () => { if (Date.now() - t < 500) return; t = Date.now(); curve.redraw(); q('[data-zero]').textContent = `${fmt(WT.cal.zeroDp, 3)} Pa (zero with the fan stopped on the Tunnel screen)`; el.querySelectorAll('[data-raw]').forEach((td) => (td.textContent = fmt(S.latest(td.dataset.raw), 0))); el.querySelectorAll('[data-tare-v]').forEach((td) => (td.textContent = fmt(B.tare[+td.dataset.tareV], 0))); }, destroy: () => curve.destroy() };
  };
})();
