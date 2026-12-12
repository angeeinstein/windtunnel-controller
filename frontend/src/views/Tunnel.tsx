/* Tunnel screen (mockup WT.views.tunnel): fan control column, two live plots, value cards. */
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { api, errorMessage } from '../api/client';
import type { ControllerStateName, SequenceStatus } from '../api/models';
import { ChartPanel } from '../chart/ChartPanel';
import { openPlot } from '../chart/PlotDialog';
import { dur, fmt, time, vback, vconv, vunit } from '../lib/format';
import { useNow } from '../lib/hooks';
import { Icon } from '../lib/icons';
import { durText, isSequenceRun, pauseSequence, progressOf, stopSequence } from '../lib/sequences';
import { connection } from '../store/connection';
import { newestJob, noteStop, serverNow, setLive, stopsSoFar, useLive } from '../store/live';
import { confirmDialog, keypad, requireAdmin } from '../ui/dialogs';
import { toast } from '../ui/overlay-store';
import { ValueCards, type Card } from '../ui/ValueCards';
import { OutputCards } from '../ui/OutputControl';
import { useMeasuredAoa } from '../lib/measured';
import { aoaRange, useOutputs } from '../lib/outputs';
import { modelTitle } from '../lib/model';
import { HelpButton } from '../ui/HelpButton';

const STATE: Record<ControllerStateName, [string, string]> = {
  stopped: ['Stopped', ''],
  manual: ['Manual power', 'acc'],
  ramping: ['Ramping', 'acc'],
  settling: ['Settling', 'acc'],
  steady: ['Steady', 'ok'],
  at_fan_limit: ['At fan limit', 'warn'],
  signal_lost: ['Airspeed signal lost', 'crit'],
};

type UiMode = 'airspeed' | 'manual';
const MODE_KEY = 'wt-mode';
function savedMode(): UiMode {
  try {
    return localStorage.getItem(MODE_KEY) === 'manual' ? 'manual' : 'airspeed';
  } catch {
    return 'airspeed';
  }
}

const fail = (e: unknown) => toast(errorMessage(e), 'err');

export function TunnelView() {
  // the airspeed the fan controller holds (D60): the built-in one unless another is chosen
  const ctlKey = useLive((s) => s.setup?.roles.airspeed ?? 'airspeed');
  return (
    <div className="tun">
      <div className="ctrl">
        <FanControl />
        <NowPanel />
        <Measurement />
      </div>
      <div className="plots">
        <ChartPanel title="Airspeed" keys={[ctlKey, 'control.setpoint', 'fan.output']} span={120} onExpand={openPlot} />
        <ChartPanel title="Forces" keys={['lift', 'drag']} span={120} onExpand={openPlot} />
      </div>
      <ValueCards cards={CARDS} extra={<OutputCards />} />
    </div>
  );
}

// ---------------------------------------------------------------- fan control
function FanControl() {
  const control = useLive((s) => s.control)!;
  // Without the live link the shown state may be old: nothing starts or changes the fan then
  // (the header STOP and "Stop fan" still try).
  const online = useLive((s) => s.conn === 'open');
  // a running sequence sets the target itself: the setpoint controls are locked meanwhile
  const sequence = useLive((s) => s.sequence);
  const locked = !!sequence;
  const [localMode, setLocalMode] = useState<UiMode>(savedMode);
  const mode: UiMode = control.mode === 'stopped' ? localMode : control.mode;
  const air = mode === 'airspeed';
  const kmh = vunit() === 'km/h';
  // value the operator is setting (m/s or %), shown until the server has taken it over
  const [pending, setPending] = useState<{ si: number; at: number } | null>(null);
  const lastSend = useRef(0);
  const sendTimer = useRef<number | undefined>(undefined);
  const saveTimer = useRef<number | undefined>(undefined);

  const server = air ? control.target : control.manual;
  const now = Date.now();
  const curSi = pending && (now - pending.at < 1500 || (Math.abs(pending.si - server) > 1e-6 && now - pending.at < 3000)) ? pending.si : server;
  // shown in the selected unit; everything kept is in m/s, so a unit change shows at once
  const cur = air ? vconv(curSi) : curSi;

  const vmax = air ? vconv(control.max_airspeed) : 100;
  const step = air ? (kmh ? 0.5 : 0.1) : 1;

  useEffect(() => {
    if (!pending) return;
    const tm = window.setTimeout(() => setPending(null), 3100);
    return () => window.clearTimeout(tm);
  }, [pending]);

  /** Live target while dragging: over the WebSocket, at most 20 per second (spec §10). */
  const sendLive = (si: number) => {
    const go = () => {
      lastSend.current = Date.now();
      connection.send({ t: 'target', axis: air ? 'airspeed' : 'fan', value: si });
    };
    window.clearTimeout(sendTimer.current);
    const wait = 50 - (Date.now() - lastSend.current);
    if (wait <= 0) go();
    else sendTimer.current = window.setTimeout(go, wait);
  };
  /** Stored target (REST also saves it as the last value). */
  // A value dragged on the slider is stored 0.4 s later: Start sends one still waiting first, so
  // the fan always goes to the value shown.
  const pendingSave = useRef<(() => Promise<unknown>) | null>(null);
  const save = (si: number, delay = 0) => {
    window.clearTimeout(saveTimer.current);
    const put = () => {
      pendingSave.current = null;
      return api.put('/api/control/target', { body: air ? { airspeed: si } : { fan: si } }).then((c) => setLive({ control: c }), fail);
    };
    if (delay) {
      pendingSave.current = put;
      saveTimer.current = window.setTimeout(() => void put(), delay);
    } else void put();
  };
  const flushSave = async () => {
    const put = pendingSave.current;
    if (!put) return;
    window.clearTimeout(saveTimer.current);
    await put();
  };
  /** m/s (or %) within the limits, from m/s (or %). */
  const clampSi = (si: number) => (air ? Math.round(Math.min(control.max_airspeed, Math.max(0, si)) * 100) / 100 : Math.round(Math.min(100, Math.max(0, si))));
  /** From a value shown on screen (the selected unit, or %). */
  const toSi = (v: number) => clampSi(air ? vback(v) : v);
  // A keypad opened (or a drag begun) before a sequence started must not change its target.
  const sequenceRuns = () => {
    if (!useLive.getState().sequence) return false;
    toast('A sequence is running: it sets the airspeed. Stop the sequence first.', 'err');
    return true;
  };
  const setSi = (si: number) => {
    if (sequenceRuns()) return;
    si = clampSi(si);
    setPending({ si, at: Date.now() });
    save(si);
  };
  const drag = (v: number) => {
    if (useLive.getState().sequence) return;
    const si = toSi(v);
    setPending({ si, at: Date.now() });
    sendLive(si);
    save(si, 400);
  };

  const switchMode = (m: UiMode) => {
    setLocalMode(m);
    try {
      localStorage.setItem(MODE_KEY, m);
    } catch {
      /* private mode */
    }
    if (m === mode && control.mode === 'stopped') return;
    void api.put('/api/control/mode', { body: { mode: m } }).then((c) => setLive({ control: c }), fail);
  };

  const ticks: [number, string][] = [];
  if (air) {
    const st = kmh ? 20 : 5;
    for (let v = 0; v <= vmax + 1e-9; v += st) ticks.push([v, fmt(v, 0)]);
  } else [0, 25, 50, 75, 100].forEach((x) => ticks.push([x, `${x} %`]));
  const steps = air ? (kmh ? [-5, -0.5, 0.5, 5] : [-1, -0.1, 0.1, 1]) : [-5, -1, 1, 5];
  const running = control.mode !== 'stopped';
  const [label, cls] = STATE[control.state] ?? [control.state, ''];
  const p = Math.max(0, Math.min(100, (cur / vmax) * 100));

  return (
    <section className="panel">
      <div className="ph">
        <h2>Fan control</h2>
        <HelpButton topic="tunnel/fan-control" about="the Tunnel screen" />
        <span className="sp" />
        <span className={`pill ${cls}`} data-testid="ctl-state">
          {label}
        </span>
      </div>
      <div className="pb">
        {sequence ? <SequenceStrip s={sequence} /> : null}
        <div className="seg" role="group" aria-label="Control mode">
          <button className={air ? 'on' : ''} disabled={locked || !online} onClick={() => switchMode('airspeed')}>
            Airspeed
          </button>
          <button className={!air ? 'on' : ''} disabled={locked || !online} onClick={() => switchMode('manual')}>
            Fan power
          </button>
        </div>
        <div>
          <div className="label">{air ? 'Target airspeed' : 'Fan power (open loop)'}</div>
          <div
            className={`target ${locked ? 'locked' : ''}`}
            tabIndex={locked ? -1 : 0}
            role="button"
            aria-label="Enter value"
            aria-disabled={locked || !online}
            data-testid="target"
            onClick={() =>
              online &&
              !locked &&
              keypad(
                air
                  ? { title: 'Target airspeed', speed: true, value: curSi, min: 0, max: control.max_airspeed, dig: 1, onOk: setSi }
                  : { title: 'Fan power', unit: '%', value: curSi, min: 0, max: 100, dig: 0, onOk: setSi },
              )
            }
            onKeyDown={(e) => e.key === 'Enter' && (e.currentTarget as HTMLElement).click()}
          >
            <span className="v" style={{ color: air ? 'var(--set)' : 'var(--fan)' }} data-testid="target-value">
              {fmt(cur, air ? 1 : 0)}
            </span>
            <span className="u">{air ? vunit() : '%'}</span>
            {locked ? null : (
              <span className="e">
                <Icon name="edit" />
              </span>
            )}
          </div>
        </div>
        <div>
          <input
            type="range"
            className={`big ${air ? '' : 'fan'}`}
            id="tgt-slider"
            aria-label={air ? 'Target airspeed' : 'Fan power'}
            min={0}
            max={vmax}
            step={step}
            value={cur}
            disabled={locked || !online}
            style={{ '--p': `${p}%` } as CSSProperties}
            onChange={(e) => drag(Number(e.target.value))}
          />
          <div className="scale">
            {ticks.map(([v, l]) => (
              <span key={v} style={{ left: `calc(20px + (100% - 40px) * ${v / vmax})` }}>
                {l}
              </span>
            ))}
          </div>
        </div>
        <div className="steps">
          {steps.map((d) => (
            <button key={d} className="btn" disabled={locked || !online} onClick={() => setSi(toSi(cur + d))}>
              {d > 0 ? '+' : '−'}
              {fmt(Math.abs(d), Math.abs(d) < 1 ? 1 : 0)}
            </button>
          ))}
        </div>
        <div className="runrow">
          <button
            className="btn go lg"
            disabled={running || !!control.hold || !!control.fan_problem || !online}
            title={control.hold ? `${control.hold}…` : (control.fan_problem ?? undefined)}
            onClick={() => {
              const stopsBefore = stopsSoFar();
              void flushSave()
                .then(() => {
                  // STOP pressed while the target was being stored wins: no start after it
                  if (stopsSoFar() !== stopsBefore) throw new Error('Not started: STOP was pressed.');
                  return api.post('/api/control/start', { body: { mode } });
                })
                .then((c) => {
                  setLive({ control: c });
                  toast(air ? 'Airspeed control started' : 'Fan started (manual power)');
                }, fail);
            }}
          >
            <Icon name="play" />
            Start
          </button>
          <button
            className="btn lg"
            disabled={!running}
            onClick={() => {
              noteStop();
              void api.post('/api/control/stop').then((c) => {
                setLive({ control: c });
                toast('Fan stopped');
              }, fail);
            }}
          >
            <Icon name="stop" />
            Stop fan
          </button>
        </div>
        <div className="muted" style={{ fontSize: 14 }}>
          {control.hold
            ? `${control.hold}: the fan can start when it is done.`
            : control.fan_problem && !running
            ? <span style={{ color: 'var(--warn)' }}>The fan can't start. {control.fan_problem}</span>
            : air
            ? `The setpoint is ramped at ${fmt(vconv(control.ramp), 1)} ${vunit()}/s. So far the tunnel has not gone faster than about ${fmt(vconv(20), 0)} ${vunit()}: above ~85 % fan power the speed stopped increasing (0–10 V module or drive current limit, still to be checked).`
            : 'Fan power drives the cabinet input directly, without the airspeed controller. Use it to explore the fan; for measurements prefer airspeed control.'}
        </div>
      </div>
    </section>
  );
}

/** The running sequence on the fan control panel: what it does now, progress, pause and stop. */
function SequenceStrip({ s }: { s: SequenceStatus }) {
  const paused = s.state === 'paused';
  return (
    <div className="progstrip" data-testid="sequence-strip">
      <div role="status">
        Sequence <a href={`#sequences?run=${s.id}`}>{s.name}</a> · {s.doing}
        {paused ? (
          <>
            {' '}
            <span className="pill warn">paused</span>
          </>
        ) : null}
      </div>
      <div className="bar" aria-hidden="true">
        <i style={{ width: `${progressOf(s) * 100}%` }} />
      </div>
      <div className="muted num" style={{ fontSize: 14 }}>
        {s.estimated ? 'About ' : ''}
        {durText(s.left_s)} left. The sequence sets the airspeed, so the controls below are locked until it ends or you stop it.
      </div>
      <div className="runrow">
        <button className="btn" onClick={() => pauseSequence(!paused)}>
          <Icon name={paused ? 'play' : 'pause'} />
          {paused ? 'Resume' : 'Pause'}
        </button>
        <button className="btn danger" onClick={stopSequence}>
          <Icon name="stop" />
          Stop sequence
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- now
function NowPanel() {
  const control = useLive((s) => s.control)!;
  const tol = useLive((s) => s.controller?.tolerance ?? 0.2);
  // the channel the fan controller holds (D60), the built-in airspeed unless another is chosen
  const v = useLive((s) => {
    const a = s.values[s.setup?.roles.airspeed ?? 'airspeed'];
    return a?.fresh ? a.v : null;
  });
  const constants = useLive((s) => s.constants);
  // The servo that moves the model (D57), chosen here; without one the AoA is set by hand.
  const { outputs, roles } = useOutputs();
  const servos = (outputs ?? []).filter((o) => o.kind === 'angle');
  const aoaOut = servos.find((o) => o.key === roles.aoa) ?? null;
  const aoaNow = useMeasuredAoa();
  const chooseServo = (key: string) =>
    requireAdmin(
      () =>
        void api
          .put('/api/output-roles/{role}', { path: { role: 'aoa' }, body: { key: key || null } })
          .then(() => toast(key ? 'The AoA now moves that servo' : 'The AoA is set by hand again'), fail),
      'Choosing what moves the model needs the admin PIN.',
    );
  const air = control.mode === 'airspeed';
  const running = control.mode !== 'stopped';
  return (
    <section className="panel">
      <div className="ph">
        <h2>Now</h2>
      </div>
      <div className="pb">
        <div className="state">
          <div>
            <small>Airspeed</small>
            <b data-testid="now-airspeed">{v === null ? '—' : fmt(vconv(v), 2)}</b>
          </div>
          <div>
            <small>Error</small>
            <b>{air && v !== null ? fmt(vconv(control.target - v), 2) : '—'}</b>
          </div>
          <div>
            <small>Fan</small>
            <b>{fmt(control.output, 0)} %</b>
          </div>
        </div>
        <dl className="kv" style={{ fontSize: 14, margin: 0 }}>
          <dt>Steady</dt>
          <dd>{control.state === 'steady' ? `${fmt(control.steady_for, 0)} s within ±${fmt(vconv(tol), 1)} ${vunit()}` : running ? 'not yet' : '—'}</dd>
          <dt>Model</dt>
          <dd>
            <button className="btn sm" title="The model in the tunnel: open the Model screen" onClick={() => (location.hash = 'model')}>
              {constants ? modelTitle(constants) : '—'}
            </button>{' '}
            <button
              className="btn sm"
              onClick={() =>
                keypad({
                  title: aoaOut ? 'Angle of attack' : 'Angle of attack (set by hand)',
                  unit: '°',
                  value: constants?.aoa ?? 0,
                  ...aoaRange(aoaOut),
                  dig: 1,
                  hint: aoaOut
                    ? `The servo ${aoaOut.component} on ${aoaOut.node_name} moves the model to this angle. It is stored with the data and used for the coefficients.`
                    : 'Enter the angle you set on the model. It is stored with the data and used for the coefficients.',
                  onOk: (a) =>
                    void api.patch('/api/constants', { body: { aoa: a } }).then((c) => {
                      setLive({ constants: c });
                      toast(`AoA set to ${fmt(a, 1)}°`);
                    }, fail),
                })
              }
            >
              AoA <span className="num">{fmt(constants?.aoa, 1)}</span>°
            </button>
            {aoaNow !== null ? (
              <span
                className="muted"
                style={Math.abs(aoaNow - (constants?.aoa ?? 0)) > 1 ? { color: 'var(--warn)' } : undefined}
                title="What the angle sensor on the model measures"
              >
                {' '}
                measured <span className="num">{fmt(aoaNow, 1)}</span>°
              </span>
            ) : null}
          </dd>
          <dt>AoA moved by</dt>
          <dd>
            {servos.length || aoaOut ? (
              <select aria-label="What moves the angle of attack" value={aoaOut?.key ?? ''} onChange={(e) => chooseServo(e.target.value)} style={{ minHeight: 32 }}>
                <option value="">Set by hand</option>
                {servos.map((o) => (
                  <option key={o.key} value={o.key}>
                    Servo {o.component} on {o.node_name}
                    {o.online ? '' : ' (offline)'}
                  </option>
                ))}
              </select>
            ) : (
              <span className="muted">Set by hand (no servo on a node)</span>
            )}
          </dd>
        </dl>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- measurement
function Measurement() {
  const run = useLive((s) => s.run);
  const sequence = useLive((s) => s.sequence);
  const control = useLive((s) => s.control)!;
  const aoa = useLive((s) => s.constants?.aoa);
  // the controller tuning records into a run of its own and ends it itself, like a sequence
  const tuning = useLive((s) => newestJob(s.jobs, ['tuning'])?.state === 'running');
  const now = useNow(1000);
  const [busy, setBusy] = useState<'' | 'zero' | 'tare'>('');
  // The Pi checks the still air itself (its limit is higher before the very first zero, when the
  // sensor's offset alone can read about 2 m/s) and says why it refuses.
  const still = (what: 'zero' | 'tare') => {
    if (control.mode !== 'stopped') {
      toast('Stop the fan and wait for still air first');
      return;
    }
    const zero = what === 'zero';
    confirmDialog(
      zero ? 'Zero airspeed' : 'Tare balance',
      zero
        ? 'Stores the current pitot reading as zero flow. Make sure the fan is off and the air is still.'
        : 'Averages 2 s of each load cell and stores the result as zero. Do not touch the model or the balance.',
      zero ? 'Zero now' : 'Tare now',
      () => {
        setBusy(what);
        const req = zero ? api.post('/api/calibration/zero-airspeed') : api.post('/api/calibration/tare-balance');
        req.then(() => toast(zero ? 'Airspeed zeroed' : 'Balance tared'), fail).finally(() => setBusy(''));
      },
    );
  };
  return (
    <section className="panel">
      <div className="ph">
        <h2>Measurement</h2>
      </div>
      <div className="pb">
        <div>
          {run ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span className="dot rec" />
              <div style={{ flex: 1, minWidth: 0 }}>
                <b>{run.name}</b>
                <div className="muted num" style={{ fontSize: 14 }}>
                  since {time(run.t0 / 1e6)} · {dur((now + useLive.getState().clockOffset) / 1000 - run.t0 / 1e6)}
                </div>
              </div>
              {isSequenceRun(run, sequence) || (tuning && run.meta?.tuning !== undefined) ? (
                // a program's own run: it ends with the sequence (Stop sequence above) or the tuning
                <span className="muted" style={{ fontSize: 14, textAlign: 'right' }}>
                  Ends with
                  <br />
                  {isSequenceRun(run, sequence) ? 'the sequence' : 'the tuning'}
                </span>
              ) : (
                <button
                  className="btn"
                  onClick={() =>
                    void api.post('/api/runs/end').then(() => {
                      setLive({ run: null });
                      toast('Run saved');
                    }, fail)
                  }
                >
                  <Icon name="stop" />
                  End run
                </button>
              )}
            </div>
          ) : (
            <button
              className="btn pri"
              style={{ width: '100%' }}
              onClick={() =>
                void api.post('/api/runs', { body: { name: `Run ${time(serverNow(), false)} · AoA ${fmt(aoa, 1)}°` } }).then((r) => {
                  setLive({ run: r });
                  toast('Run started: rename it later under Data');
                }, fail)
              }
            >
              <Icon name="flag" />
              Start run
            </button>
          )}
        </div>
        <div className="runrow">
          <button className="btn" title="Pitot node: zero Δp" disabled={busy !== ''} onClick={() => still('zero')}>
            {busy === 'zero' ? 'Zeroing…' : 'Zero airspeed'}
          </button>
          <button className="btn" title="Force balance: tare all cells" disabled={busy !== ''} onClick={() => still('tare')}>
            {busy === 'tare' ? 'Taring…' : 'Tare balance'}
          </button>
        </div>
        <div className="muted" style={{ fontSize: 13 }}>
          Zero and tare only with the fan stopped and no flow. Everything is recorded continuously; a run just names a time range.
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- value cards
const CARDS: Card[] = [
  ['airspeed', false],
  ['q', true],
  ['lift', false],
  ['drag', false],
  ['moment', true],
  // with a balance that measures them (D65)
  ['side', true],
  ['roll', true],
  ['yaw', true],
  ['ld', true],
  ['cl', true],
  ['cd', true],
  ['tair', true],
  ['rho', true],
];

