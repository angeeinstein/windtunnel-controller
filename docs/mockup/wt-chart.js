/* Time-series chart for the mockup: live follow, pan (drag), zoom (pinch / wheel / buttons),
   tap or hover readout, min/max decimation per pixel, up to two y-axes grouped by unit. */
(function () {
  const STEPS = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
  const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim() || '#888';
  const pad2 = (n) => String(n).padStart(2, '0');
  function tlabel(t, step) { const d = new Date(t * 1000); return step >= 60 ? `${pad2(d.getHours())}:${pad2(d.getMinutes())}` : `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`; }
  function niceStep(range, n) { const raw = range / n, p = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / p; return (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * p; }
  function fmtY(v, step) { const d = Math.max(0, -Math.floor(Math.log10(step) + 1e-9)); return v.toFixed(Math.min(d, 4)); }

  class Chart {
    constructor(canvas, opts) {
      this.cv = canvas; this.ctx = canvas.getContext('2d');
      this.keys = opts.keys; this.span = opts.span || 120; this.live = true; this.t1 = null;
      this.fixed = opts.fixed || { '%': [0, 100] }; this.minSpan = opts.minSpan || { 'm/s': 1, 'N': 0.05, 'N·m': 0.005, '°C': 1, 'Pa': 5 };
      this.L = 52; this.R = 14;
      this.onView = opts.onView || (() => {}); this.cursor = null; this.ptr = new Map(); this.dirty = true; this.bands = opts.bands || null;
      this.ro = new ResizeObserver(() => this.resize()); this.ro.observe(canvas.parentElement);
      this.bind(); this.resize();
      this.raf = () => { if (this.dead) return; if (this.dirty || this.live) this.draw(); requestAnimationFrame(this.raf); };
      this.lastDraw = 0; requestAnimationFrame(this.raf);
    }
    destroy() { this.dead = true; this.ro.disconnect(); }
    setKeys(k) { this.keys = k; this.dirty = true; }
    setSpan(s) { const c = this.center(); this.span = s; if (!this.live) this.t1 = c + s / 2; this.clampView(); this.dirty = true; this.onView(this); }
    goLive() { this.live = true; this.t1 = null; this.dirty = true; this.onView(this); }
    setRange(a, b) { this.live = false; this.span = Math.max(2, b - a); this.t1 = b; this.clampView(); this.dirty = true; this.onView(this); }
    end() { return this.live ? WT.store.last() : this.t1; }
    center() { return this.end() - this.span / 2; }
    clampView() {
      const S = WT.store, lo = S.first(), hi = S.last();
      this.span = WT.clamp(this.span, 2, Math.max(10, hi - lo));
      if (!this.live) { this.t1 = WT.clamp(this.t1, lo + this.span * 0.2, hi); if (this.t1 >= hi - 0.05) { this.live = true; this.t1 = null; } }
    }
    zoom(f, atT) {
      const e = this.end(), a = atT ?? e - this.span / 2, ns = this.span * f, frac = (e - a) / this.span;
      if (this.live && atT == null) { this.span = ns; } else { this.live = false; this.t1 = a + frac * ns; this.span = ns; }
      this.clampView(); this.dirty = true; this.onView(this);
    }
    resize() {
      const r = this.cv.parentElement.getBoundingClientRect(), d = window.devicePixelRatio || 1;
      this.w = Math.max(50, r.width); this.h = Math.max(50, r.height); this.cv.width = this.w * d; this.cv.height = this.h * d;
      this.ctx.setTransform(d, 0, 0, d, 0, 0); this.dirty = true;
    }
    xOf(t) { return this.L + ((t - (this.end() - this.span)) / this.span) * (this.w - this.L - this.R); }
    tOf(x) { return this.end() - this.span + ((x - this.L) / (this.w - this.L - this.R)) * this.span; }
    bind() {
      const cv = this.cv;
      cv.addEventListener('pointerdown', (e) => { cv.setPointerCapture(e.pointerId); this.ptr.set(e.pointerId, { x: e.offsetX, x0: e.offsetX, t: performance.now() }); this.panT1 = this.end(); this.pinch0 = null; });
      cv.addEventListener('pointermove', (e) => {
        const p = this.ptr.get(e.pointerId);
        if (!p) { if (e.pointerType === 'mouse') { this.cursor = this.tOf(e.offsetX); this.dirty = true; } return; }
        p.x = e.offsetX;
        if (this.ptr.size === 1) {
          const dx = p.x - p.x0; if (Math.abs(dx) < 4 && !this.panning) return;
          this.panning = true; this.live = false; this.cursor = null;
          this.t1 = this.panT1 - (dx / (this.w - this.L - this.R)) * this.span; this.clampView(); this.dirty = true; this.onView(this);
        } else if (this.ptr.size === 2) {
          const [a, b] = [...this.ptr.values()], dist = Math.abs(a.x - b.x) + 1, mid = (a.x + b.x) / 2;
          if (!this.pinch0) { this.pinch0 = { dist, span: this.span, tMid: this.tOf(mid) }; return; }
          const ns = WT.clamp(this.pinch0.span * (this.pinch0.dist / dist), 2, 7200);
          this.live = false; const frac = (mid - this.L) / (this.w - this.L - this.R);
          this.span = ns; this.t1 = this.pinch0.tMid + (1 - frac) * ns; this.clampView(); this.dirty = true; this.onView(this);
        }
      });
      const up = (e) => {
        const p = this.ptr.get(e.pointerId); this.ptr.delete(e.pointerId);
        if (p && !this.panning && this.ptr.size === 0 && performance.now() - p.t < 300 && e.pointerType !== 'mouse') { this.cursor = this.tOf(p.x); this.dirty = true; }
        if (this.ptr.size === 0) { this.panning = false; this.pinch0 = null; }
      };
      cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
      cv.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') { this.cursor = null; this.dirty = true; } });
      cv.addEventListener('wheel', (e) => { e.preventDefault(); this.zoom(e.deltaY > 0 ? 1.2 : 1 / 1.2, this.tOf(e.offsetX)); }, { passive: false });
      cv.addEventListener('dblclick', () => this.goLive());
    }
    draw() {
      const now = performance.now(); if (this.live && !this.dirty && now - this.lastDraw < 90) return; this.lastDraw = now; this.dirty = false;
      const S = WT.store, ctx = this.ctx, w = this.w, h = this.h, fg = css('--fg'), muted = css('--muted'), grid = css('--line-2'), line = css('--line');
      const ser = this.keys.map((k) => ({ k, c: WT.ch[k], col: css(WT.ch[k].color) }));
      const units = [...new Set(ser.map((s) => s.c.unit))];
      this.L = 52; this.R = units.length > 1 ? 52 : 14; const T = 10, B = 26, pw = w - this.L - this.R, ph = h - T - B;
      ctx.clearRect(0, 0, w, h);
      const t1 = this.end(), t0 = t1 - this.span, j0 = Math.max(0, S.lower(t0) - 1), j1 = Math.min(S.len, S.lower(t1) + 1);
      // y ranges per unit
      const ax = {};
      units.forEach((u, i) => {
        let mn = Infinity, mx = -Infinity;
        if (this.fixed[u]) [mn, mx] = this.fixed[u];
        else {
          const stride = Math.max(1, Math.floor((j1 - j0) / 2000));
          for (const s of ser) if (s.c.unit === u) for (let j = j0; j < j1; j += stride) { const v = S.V(s.k, j); if (!isNaN(v)) { if (v < mn) mn = v; if (v > mx) mx = v; } }
          if (!isFinite(mn)) { mn = 0; mx = 1; }
          const ms = this.minSpan[u] || 0.01, c = (mn + mx) / 2; if (mx - mn < ms) { mn = c - ms / 2; mx = c + ms / 2; }
          const p = (mx - mn) * 0.08; mn -= p; mx += p;
          if (u === 'm/s' && mn > -0.5 && mn < 0.5) mn = Math.min(mn, 0);
        }
        const step = niceStep(mx - mn, Math.max(2, Math.floor(ph / 48)));
        ax[u] = { mn, mx, step, side: i === 0 ? 'l' : 'r', y: (v) => T + ph - ((v - mn) / (mx - mn)) * ph };
      });
      // run bands
      if (this.bands) for (const r of this.bands()) { const a = this.xOf(r.t0), b = this.xOf(r.t1 ?? S.last()); if (b < this.L || a > w - this.R) continue; ctx.fillStyle = css('--accent-soft'); ctx.fillRect(Math.max(this.L, a), T, Math.min(w - this.R, b) - Math.max(this.L, a), ph); }
      // grid + y labels
      ctx.font = '12px Barlow, system-ui, sans-serif'; ctx.textBaseline = 'middle';
      units.forEach((u) => {
        const A = ax[u];
        for (let v = Math.ceil(A.mn / A.step) * A.step; v <= A.mx + 1e-9; v += A.step) {
          const y = A.y(v);
          if (A.side === 'l') { ctx.strokeStyle = grid; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(this.L, y); ctx.lineTo(w - this.R, y); ctx.stroke(); }
          ctx.fillStyle = muted; ctx.textAlign = A.side === 'l' ? 'right' : 'left';
          ctx.fillText(fmtY(v, A.step), A.side === 'l' ? this.L - 6 : w - this.R + 6, y);
        }
        ctx.save(); ctx.fillStyle = muted; ctx.textAlign = 'center'; ctx.font = '600 11px Barlow, system-ui';
        const x = A.side === 'l' ? 10 : w - 8; ctx.translate(x, T + ph / 2); ctx.rotate(-Math.PI / 2); ctx.fillText(u || '–', 0, 0); ctx.restore();
      });
      // x ticks
      const tstep = STEPS.find((s) => (pw / (this.span / s)) >= 90) || 3600;
      ctx.textAlign = 'center'; ctx.textBaseline = 'top';
      for (let t = Math.ceil(t0 / tstep) * tstep; t <= t1; t += tstep) {
        const x = this.xOf(t); ctx.strokeStyle = grid; ctx.beginPath(); ctx.moveTo(x, T); ctx.lineTo(x, T + ph); ctx.stroke();
        ctx.fillStyle = muted; ctx.fillText(tlabel(t, tstep), x, T + ph + 6);
      }
      ctx.strokeStyle = line; ctx.strokeRect(this.L + 0.5, T + 0.5, pw - 1, ph - 1);
      // series (min/max per pixel column)
      ctx.save(); ctx.beginPath(); ctx.rect(this.L, T, pw, ph); ctx.clip();
      for (const s of ser) {
        const A = ax[s.c.unit]; ctx.strokeStyle = s.col; ctx.lineWidth = s.k === 'setpoint' ? 2 : 1.6; ctx.setLineDash(s.k === 'setpoint' ? [7, 5] : []);
        ctx.beginPath(); let pen = false, col = -1, cmin = 0, cmax = 0, last = 0;
        const flush = () => { if (col < 0) return; const x = col + 0.5; if (!pen) { ctx.moveTo(x, A.y(cmin)); pen = true; } ctx.lineTo(x, A.y(cmin)); if (cmax !== cmin) ctx.lineTo(x, A.y(cmax)); ctx.lineTo(x, A.y(last)); };
        for (let j = j0; j < j1; j++) {
          const v = S.V(s.k, j); if (isNaN(v)) { flush(); col = -1; pen = false; continue; }
          const x = Math.floor(this.xOf(S.T(j)));
          if (x !== col) { flush(); col = x; cmin = cmax = v; } else { if (v < cmin) cmin = v; if (v > cmax) cmax = v; }
          last = v;
        }
        flush(); ctx.stroke();
      }
      ctx.restore(); ctx.setLineDash([]);
      // readout
      if (this.cursor != null && this.cursor > t0 && this.cursor < t1) {
        const x = this.xOf(this.cursor), j = Math.min(S.len - 1, S.lower(this.cursor));
        ctx.strokeStyle = fg; ctx.globalAlpha = 0.5; ctx.beginPath(); ctx.moveTo(x, T); ctx.lineTo(x, T + ph); ctx.stroke(); ctx.globalAlpha = 1;
        const rows = [tlabel(S.T(j), 1)].concat(ser.map((s) => { const v = S.V(s.k, j); return `${s.c.label}: ${isNaN(v) ? '—' : v.toFixed(s.c.dig)} ${s.c.unit}`; }));
        ctx.font = '13px Barlow, system-ui'; const bw = Math.max(...rows.map((r) => ctx.measureText(r).width)) + 20, bh = rows.length * 18 + 10;
        let bx = x + 10; if (bx + bw > w - this.R) bx = x - bw - 10;
        ctx.fillStyle = css('--panel'); ctx.strokeStyle = line; ctx.fillRect(bx, T + 8, bw, bh); ctx.strokeRect(bx + 0.5, T + 8.5, bw - 1, bh - 1);
        ctx.textAlign = 'left'; ctx.textBaseline = 'top';
        rows.forEach((r, i) => { ctx.fillStyle = i === 0 ? muted : (ser[i - 1] ? ser[i - 1].col : fg); ctx.fillText(r, bx + 10, T + 14 + i * 18); });
      }
    }
  }
  window.WTChart = Chart;
})();
