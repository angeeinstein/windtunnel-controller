/* Wind tunnel mockup: simulated tunnel, nodes, controller and data store.
   Everything here stands in for the real backend. */
(function () {
  const WT = (window.WT = {});
  const HZ = 10, DT = 1 / HZ, CAP = HZ * 3600 * 2; // 2 h ring buffer at 10 Hz
  WT.HZ = HZ;

  // ---------- channels ----------
  WT.channels = [
    { key: 'airspeed', label: 'Airspeed', unit: 'm/s', dig: 2, color: '--accent', group: 'Flow', kind: 'derived', source: 'Pitot Δp → calibration → ρ', main: true },
    { key: 'setpoint', label: 'Airspeed setpoint', unit: 'm/s', dig: 2, color: '--set', group: 'Control', kind: 'system', source: 'Controller (ramped setpoint)' },
    { key: 'fan', label: 'Fan output', unit: '%', dig: 1, color: '--fan', group: 'Control', kind: 'system', source: 'GPIO12 PWM → 0–10 V → drive BNC' },
    { key: 'q', label: 'Dynamic pressure', unit: 'Pa', dig: 1, color: '--temp', group: 'Flow', kind: 'derived', source: 'Calibrated pitot Δp' },
    { key: 'dp_raw', label: 'Pitot Δp (raw)', unit: 'Pa', dig: 2, color: '--faint', group: 'Raw', kind: 'node', source: 'Pitot node · pitot.dp (sdp8xx)' },
    { key: 'tair', label: 'Air temperature', unit: '°C', dig: 1, color: '--temp', group: 'Flow', kind: 'node', source: 'Pitot node · pitot.temp (sdp8xx)' },
    { key: 'rho', label: 'Air density', unit: 'kg/m³', dig: 3, color: '--muted', group: 'Flow', kind: 'derived', source: 'p_amb / (R · T)' },
    { key: 'lift', label: 'Lift', unit: 'N', dig: 3, color: '--lift', group: 'Forces', kind: 'derived', source: 'Balance: front + rear lift cells', main: true },
    { key: 'drag', label: 'Drag', unit: 'N', dig: 3, color: '--drag', group: 'Forces', kind: 'derived', source: 'Balance: drag cell', main: true },
    { key: 'moment', label: 'Pitching moment', unit: 'N·m', dig: 4, color: '--moment', group: 'Forces', kind: 'derived', source: 'Balance: (front − rear) · d / 2' },
    { key: 'ld', label: 'L/D', unit: '', dig: 1, color: '--muted', group: 'Coefficients', kind: 'virtual', formula: 'lift / drag' },
    { key: 'cl', label: 'C_L', unit: '', dig: 3, color: '--lift', group: 'Coefficients', kind: 'virtual', formula: 'lift / (q * area)' },
    { key: 'cd', label: 'C_D', unit: '', dig: 4, color: '--drag', group: 'Coefficients', kind: 'virtual', formula: 'drag / (q * area)' },
    { key: 'lf_raw', label: 'Lift cell front (raw)', unit: 'counts', dig: 0, color: '--faint', group: 'Raw', kind: 'node', source: 'Balance node · lift_front.raw (hx711)' },
    { key: 'lr_raw', label: 'Lift cell rear (raw)', unit: 'counts', dig: 0, color: '--faint', group: 'Raw', kind: 'node', source: 'Balance node · lift_rear.raw (hx711)' },
    { key: 'dr_raw', label: 'Drag cell (raw)', unit: 'counts', dig: 0, color: '--faint', group: 'Raw', kind: 'node', source: 'Balance node · drag.raw (hx711)' },
  ];
  WT.ch = Object.fromEntries(WT.channels.map((c) => [c.key, c]));
  const KEYS = WT.channels.map((c) => c.key);

  // ---------- ring-buffer store ----------
  const S = (WT.store = { t: new Float64Array(CAP), c: {}, start: 0, len: 0, ver: 0 });
  KEYS.forEach((k) => (S.c[k] = new Float32Array(CAP)));
  S.push = function (t, v) {
    let i;
    if (this.len < CAP) { i = (this.start + this.len) % CAP; this.len++; }
    else { i = this.start; this.start = (this.start + 1) % CAP; }
    this.t[i] = t;
    for (const k of KEYS) { const x = v[k]; this.c[k][i] = x == null || !isFinite(x) ? NaN : x; }
    this.ver++;
  };
  S.T = function (j) { return this.t[(this.start + j) % CAP]; };
  S.V = function (k, j) { return this.c[k][(this.start + j) % CAP]; };
  S.lower = function (t) { let lo = 0, hi = this.len; while (lo < hi) { const m = (lo + hi) >> 1; if (this.T(m) < t) lo = m + 1; else hi = m; } return lo; };
  S.first = function () { return this.len ? this.T(0) : 0; };
  S.last = function () { return this.len ? this.T(this.len - 1) : 0; };
  S.latest = function (k) { return this.len ? this.V(k, this.len - 1) : NaN; };
  S.stats = function (k, sec, tEnd) {
    const t1 = tEnd ?? this.last(), j0 = this.lower(t1 - sec), j1 = this.lower(t1 + 1e-6);
    let n = 0, s = 0, s2 = 0, mn = Infinity, mx = -Infinity;
    for (let j = j0; j < j1; j++) { const v = this.V(k, j); if (!isNaN(v)) { n++; s += v; s2 += v * v; if (v < mn) mn = v; if (v > mx) mx = v; } }
    if (!n) return { n: 0, mean: NaN, sd: NaN };
    const m = s / n; return { n, mean: m, sd: Math.sqrt(Math.max(0, s2 / n - m * m)), min: mn, max: mx };
  };

  // ---------- helpers ----------
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  function interp(tab, x) {
    if (x <= tab[0][0]) return tab[0][1];
    for (let i = 1; i < tab.length; i++) if (x <= tab[i][0]) { const [x0, y0] = tab[i - 1], [x1, y1] = tab[i]; return y0 + (y1 - y0) * (x - x0) / (x1 - x0); }
    return tab[tab.length - 1][1];
  }
  WT.clamp = clamp;

  // Static fan map from the legacy calibration sheet (fan % -> m/s). Rough: power axis went through the PWM module.
  const MAP = [[0, 0], [5, 0], [10, .6], [15, 1.8], [20, 3.1], [25, 4.5], [30, 5.8], [35, 7.4], [40, 8.8], [45, 10], [50, 11.5], [55, 12.9], [60, 14.1], [65, 15.4], [70, 16.8], [75, 18], [80, 19.3], [85, 20], [100, 20]];
  const MAPINV = MAP.slice(1, 18).map(([u, v]) => [v, u]);
  const vss = (u) => interp(MAP, u);
  const ffInv = (v) => (v <= 0 ? 0 : v >= 20 ? 85 : interp(MAPINV, v));

  // ---------- configuration (would live in the backend DB) ----------
  WT.cal = {
    airspeed: { a: 19.516, b: -0.14052, date: '2025-12 (legacy spreadsheet)', reference: 'PCE-PDA handheld + own Prandtl tube, side by side', tubing: 'Legacy setup (unchanged)',
      points: [[0.03, 0.2], [0.12, 2], [0.33, 5.9], [0.59, 12], [0.98, 20], [1.55, 33], [2.43, 46], [3.19, 60], [4.29, 80], [5.2, 100], [6.52, 120], [7.8, 142], [9.35, 170], [10.75, 195], [12.5, 223], [13.7, 240]] },
    balance: { k: [20850, 21120, 20400], tare: [81190, -40160, 12610], d: 0.08, date: '2026-12-02 09:41', method: '3-point, 0 / 100 / 200 g' },
    zeroDp: 0.0,
  };
  WT.model = { name: 'NACA 0012 (3D-printed)', chord: 0.10, span: 0.30, aoa: 4.0, pAmb: 975.0 };
  WT.display = { theme: 'auto', vunit: 'm/s', decimal: '.', window: 120 };

  // ---------- nodes ----------
  WT.nodes = [
    { id: 'wt-246f28a1b2c3', name: 'Pitot', template: 'Pitot node', fw: '1.0.0', ip: '10.42.0.23', rssi: -57, boot: Date.now() / 1000 - 5400, online: true, adopted: true, rate: '100 Hz → 10 Hz batches',
      components: [
        { id: 'i2c0', driver: 'i2c_bus', pins: 'SDA 16 · SCL 5', params: '400 kHz', status: 'ok' },
        { id: 'pitot', driver: 'sdp8xx', pins: 'bus i2c0', params: 'addr 0x26 · averaging on', status: 'ok', channels: ['pitot.dp (Pa)', 'pitot.temp (°C)'], actions: ['zero'] },
      ] },
    { id: 'wt-246f28d4e5f6', name: 'Force balance', template: 'Force-balance node', fw: '1.0.0', ip: '10.42.0.24', rssi: -63, boot: Date.now() / 1000 - 5390, online: true, adopted: true, rate: '10 Hz per cell',
      components: [
        { id: 'lift_front', driver: 'hx711', pins: 'DOUT 16 · SCK 4', params: 'gain 128', status: 'ok', channels: ['lift_front.raw (counts)'], actions: ['tare'] },
        { id: 'lift_rear', driver: 'hx711', pins: 'DOUT 18 · SCK 19', params: 'gain 128', status: 'ok', channels: ['lift_rear.raw (counts)'], actions: ['tare'] },
        { id: 'drag', driver: 'hx711', pins: 'DOUT 17 · SCK 5', params: 'gain 128', status: 'warn', note: 'GPIO5 is a strapping pin', channels: ['drag.raw (counts)'], actions: ['tare'] },
      ] },
  ];
  WT.firmware = { available: '1.1.0', notes: 'HX711 data-ready timeout handling, faster reconnect' };
  WT.drivers = ['i2c_bus', 'sdp8xx', 'hx711', 'servo_pwm', 'gpio_in', 'gpio_out', 'adc', 'sim'];

  // ---------- system ----------
  WT.sys = {
    version: '0.9.0', commit: '3f2a9c1', branch: 'main', behind: 3,
    commits: ['Show settling time on the tunnel screen', 'Balance calibration: least-squares fit', 'Node firmware pin → 1.1.0'],
    uplink: { kind: 'USB WiFi (wlan1)', network: 'Phone hotspot', connected: false, internet: false },
    ap: { ssid: 'windtunnel', psk: 'kite-vortex-27', channel: 6, addr: '10.42.0.1' },
    ssd: { used: 18.6, size: 238 }, rtc: 'Battery OK · synced via NTP 2 days ago',
  };
  WT.usb = { present: true, name: 'KINGSTON', size: '28.8 GB', free: '27.4 GB', path: '/media/windtunnel/KINGSTON' };

  // ---------- controller (runs on the Pi) ----------
  const C = (WT.ctl = { mode: 'airspeed', running: false, target: 10.0, manual: 30, spEff: 0, I: 0, u: 0, state: 'Stopped', steadyFor: 0, settleT: null,
    kp: 3.0, ki: 1.2, ff: true, ramp: 2.0, maxV: 20.0, alarm: null, tStart: null });
  WT.ffInv = ffInv;

  // ---------- plant ----------
  const P = { v: 0, drive: 0, tair: 21.3 };
  let meas = { v: NaN };

  function stepPlant(dt) {
    P.drive += clamp(C.u - P.drive, -10 * dt, 6 * dt); // cabinet ramps (current limit)
    const vs = vss(P.drive), tau = vs > P.v ? 2.2 : 3.6;
    P.v += ((vs - P.v) * dt) / tau;
    P.tair += ((21.3 + P.drive * 0.012) - P.tair) * dt / 600;
  }

  function sample(t) {
    const pit = WT.nodes[0].online, bal = WT.nodes[1].online, M = WT.model, B = WT.cal.balance, A = WT.cal.airspeed;
    const T = P.tair + 0.03 * gauss();
    const rho = (M.pAmb * 100) / (287.05 * (T + 273.15));
    const vt = Math.max(0, P.v * (1 + 0.012 * gauss()) + 0.03 * gauss());
    const dpTrue = 0.5 * rho * vt * vt;
    const disc = A.a * A.a + 4 * A.b * dpTrue;
    let s = (-A.a + Math.sqrt(Math.max(0, disc))) / (2 * A.b);
    if (!isFinite(s)) s = dpTrue / A.a;
    s += 0.0025 * gauss() + 0.003;
    const out = { setpoint: C.running && C.mode === 'airspeed' ? C.spEff : NaN, fan: C.u };
    if (pit) {
      const sc = s - WT.cal.zeroDp;
      const dp = A.a * sc + A.b * sc * sc;
      out.dp_raw = s; out.q = dp; out.tair = T; out.rho = rho;
      out.airspeed = Math.sign(dp) * Math.sqrt((2 * Math.abs(dp)) / rho);
    }
    meas.v = pit ? out.airspeed : NaN;
    // forces on the model
    const qT = 0.5 * rho * P.v * P.v, area = M.chord * M.span, a = (M.aoa * Math.PI) / 180;
    const CL = 2 * Math.PI * a * 0.85, CD = 0.014 + 0.045 * CL * CL, CM = -0.02;
    const L = qT * area * CL, D = qT * area * CD, Mo = qT * area * M.chord * CM;
    const buffet = 0.004 * P.v;
    const fF = 0.55 * L + Mo / B.d + buffet * gauss(), fR = 0.45 * L - Mo / B.d + buffet * gauss(), fD = D + 0.6 * buffet * gauss();
    if (bal) {
      out.lf_raw = 81234 + fF * B.k[0] + 35 * gauss();
      out.lr_raw = -40211 + fR * B.k[1] + 35 * gauss();
      out.dr_raw = 12650 + fD * B.k[2] + 35 * gauss();
      const lf = (out.lf_raw - B.tare[0]) / B.k[0], lr = (out.lr_raw - B.tare[1]) / B.k[1];
      out.lift = lf + lr; out.drag = (out.dr_raw - B.tare[2]) / B.k[2]; out.moment = ((lf - lr) * B.d) / 2 - 0.05 * L * B.d;
      if (pit) {
        out.ld = Math.abs(out.drag) > 0.02 ? out.lift / out.drag : NaN;
        out.cl = out.q > 3 ? out.lift / (out.q * area) : NaN;
        out.cd = out.q > 3 ? out.drag / (out.q * area) : NaN;
      }
    }
    S.push(t, out);
  }

  function control(dt) {
    const v = meas.v;
    if (!C.running) { C.u = 0; C.I = 0; C.spEff = isNaN(v) ? 0 : Math.max(0, v); C.state = 'Stopped'; C.steadyFor = 0; return; }
    if (C.mode === 'manual') { C.u = clamp(C.manual, 0, 100); C.state = 'Manual power'; return; }
    if (isNaN(v)) {
      C.u = Math.max(0, C.u - 10 * dt); C.state = 'Airspeed signal lost';
      C.alarm = 'Airspeed signal lost: fan is ramping down. Check the Pitot node.';
      if (C.u <= 0) { C.running = false; }
      return;
    }
    const tgt = clamp(C.target, 0, 30), d = tgt - C.spEff, st = C.ramp * dt;
    C.spEff += Math.abs(d) <= st ? d : Math.sign(d) * st;
    const e = C.spEff - v, ff = C.ff ? ffInv(C.spEff) : 0;
    const uRaw = ff + C.kp * e + C.I;
    if (!((uRaw >= 100 && e > 0) || (uRaw <= 0 && e < 0))) C.I = clamp(C.I + C.ki * e * dt, -40, 40);
    C.u = clamp(ff + C.kp * e + C.I, 0, 100);
    const err = Math.abs(tgt - v);
    if (tgt > C.maxV - 0.05 && P.drive > 84 && tgt - v > 0.3) { C.state = 'At fan limit'; C.steadyFor = 0; }
    else if (Math.abs(d) > 1e-3) { C.state = 'Ramping'; C.steadyFor = 0; C.settleT = null; }
    else if (err < 0.2) { C.steadyFor += dt; C.state = C.steadyFor > 3 ? 'Steady' : 'Settling'; }
    else { C.steadyFor = 0; C.state = 'Settling'; }
  }

  // ---------- sequences (optional module) ----------
  WT.sequences = [
    { name: 'Speed staircase 5 → 20 m/s', end: 'stop', steps: [{ type: 'hold', v: 5, dur: 30 }, { type: 'hold', v: 10, dur: 30 }, { type: 'hold', v: 15, dur: 30 }, { type: 'hold', v: 20, dur: 30 }] },
    { name: 'Slow ramp 0 → 15 → 0 m/s', end: 'stop', steps: [{ type: 'ramp', from: 0, to: 15, dur: 60 }, { type: 'hold', v: 15, dur: 20 }, { type: 'ramp', from: 15, to: 0, dur: 60 }] },
    { name: 'Lecture demo: Reynolds number', end: 'hold', steps: [{ type: 'hold', v: 6, dur: 40 }, { type: 'hold', v: 12, dur: 40 }, { type: 'hold', v: 18, dur: 40 }] },
  ];
  const Q = (WT.seq = { active: null, idx: 0, tIn: 0, paused: false });
  WT.seqStart = function (i) { Q.active = WT.sequences[i]; Q.idx = 0; Q.tIn = 0; Q.paused = false; C.mode = 'airspeed'; C.running = true; C.alarm = null; WT.runStart('Sequence · ' + Q.active.name); };
  WT.seqStop = function () { if (Q.active) { Q.active = null; WT.runStop(); } };
  function stepSeq(dt) {
    if (!Q.active || Q.paused) return;
    if (!C.running) { WT.seqStop(); return; }
    const s = Q.active.steps[Q.idx];
    Q.tIn += dt;
    C.target = s.type === 'ramp' ? s.from + (s.to - s.from) * Math.min(1, Q.tIn / s.dur) : s.v;
    if (s.type === 'ramp') C.spEff = C.target;
    if (Q.tIn >= s.dur) {
      Q.idx++; Q.tIn = 0;
      if (Q.idx >= Q.active.steps.length) { const end = Q.active.end; WT.seqStop(); if (end === 'stop') WT.stop('sequence'); WT.emit('toast', 'Sequence finished'); }
    }
  }

  // ---------- runs (labelled time ranges over continuous recording) ----------
  WT.runs = [];
  WT.recRun = null;
  WT.runStart = function (name) { if (WT.recRun) WT.runStop(); WT.recRun = { id: Date.now(), name, notes: '', t0: S.last(), t1: null, aoa: WT.model.aoa, model: WT.model.name }; WT.runs.unshift(WT.recRun); WT.emit('runs'); };
  WT.runStop = function () { if (WT.recRun) { WT.recRun.t1 = S.last(); WT.recRun = null; WT.emit('runs'); } };

  // ---------- commands ----------
  WT.start = function () { C.running = true; C.alarm = null; C.tStart = S.last(); if (C.mode === 'airspeed') { C.spEff = isNaN(meas.v) ? 0 : Math.max(0, meas.v); } };
  WT.stop = function (why) { C.running = false; C.u = 0; Q.active = null; if (why !== 'sequence') WT.runStop(); WT.emit('stopped', why); };
  WT.setMode = function (m) { if (C.mode === m) return; if (C.running && m === 'airspeed') { C.spEff = Math.max(0, meas.v || 0); C.I = 0; C.target = Math.round(Math.max(0, meas.v || 0) * 10) / 10; } if (C.running && m === 'manual') C.manual = Math.round(C.u); C.mode = m; };
  WT.plant = P;

  // ---------- tiny event bus ----------
  const subs = {};
  WT.on = (ev, fn) => (subs[ev] = subs[ev] || []).push(fn);
  WT.emit = (ev, ...a) => (subs[ev] || []).forEach((f) => f(...a));

  // ---------- prefill ~28 min of history ----------
  (function prefill() {
    const now = Date.now() / 1000, t0 = now - 28 * 60;
    const plan = [ // [start offset s, action]
      [40, () => { WT.model.aoa = 0; C.mode = 'airspeed'; C.target = 5; C.running = true; }],
      [130, () => (C.target = 10)], [220, () => (C.target = 15)], [310, () => (C.target = 20)],
      [400, () => { C.running = false; }],
      [520, () => { WT.model.aoa = 4; }],
      [560, () => { C.target = 8; C.running = true; }], [680, () => (C.target = 12)], [800, () => (C.target = 16)],
      [920, () => { C.running = false; }],
      [1020, () => { C.mode = 'manual'; C.manual = 40; C.running = true; }],
      [1110, () => { C.running = false; C.mode = 'airspeed'; C.target = 10; }],
    ];
    let pi = 0;
    for (let k = 0; t0 + k * DT < now; k++) {
      const ts = k * DT, t = t0 + ts;
      while (pi < plan.length && ts >= plan[pi][0]) plan[pi++][1]();
      control(DT); stepPlant(DT); sample(t);
    }
    const mk = (name, a, b, aoa, notes) => WT.runs.push({ id: a, name, notes, t0: t0 + a, t1: t0 + b, aoa, model: WT.model.name });
    mk('NACA 0012 · AoA 4° · 8 / 12 / 16 m/s', 550, 930, 4, 'Second student group. Drag cell drifted ~0.01 N during the run.');
    mk('Baseline · AoA 0° · speed steps', 30, 410, 0, 'Lift should read ~0 N at 0° (symmetric profile).');
    WT.model.aoa = 4.0; C.running = false; C.mode = 'airspeed'; C.target = 10;
  })();

  // ---------- live loop ----------
  setInterval(() => {
    const t = Date.now() / 1000;
    stepSeq(DT); control(DT); stepPlant(DT); sample(t);
    WT.emit('tick');
  }, 1000 / HZ);
})();
