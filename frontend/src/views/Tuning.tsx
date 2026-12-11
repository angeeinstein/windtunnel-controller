/* Automatic controller tuning (D62, docs/spec/tuning.md): the start dialog, the running view
   (it follows the job, also after the dialog was closed or the page reloaded), the report and
   the list of past reports on the Calibration screen. */
import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../api/client';
import type {
  ControllerSettings,
  Job,
  TuningCandidate,
  TuningLength,
  TuningListItem,
  TuningReport,
  TuningResponse,
  TuningStructure,
} from '../api/models';
import { stopAll } from '../App';
import { ChartPanel } from '../chart/ChartPanel';
import { XYPlot, type XYSeries } from '../chart/XYPlot';
import { dateTime, dur, fmt, vconv, vunit } from '../lib/format';
import { useLoad, useNow } from '../lib/hooks';
import { Icon } from '../lib/icons';
import { newestJob, onEvent, serverNow, setLive, useLive } from '../store/live';
import { adminAction, confirmDialog, keypad, requireAdmin } from '../ui/dialogs';
import { LogBox } from '../ui/LogBox';
import { HelpButton } from '../ui/HelpButton';
import { Modal } from '../ui/Modal';
import { openOverlay, toast, useDismiss, type Close } from '../ui/overlay-store';

const PIN_WHY = 'Controller tuning needs the admin PIN.';

/** An airspeed in the selected unit, e.g. "10.8 km/h". */
const speed = (v: number | null | undefined, dig = 1) => (v === null || v === undefined ? '—' : `${fmt(vconv(v), dig)} ${vunit()}`);
const speeds = (a: ArrayLike<number | null>) => Array.from(a, (v) => (v === null ? null : vconv(v)));
const range = (r: [number, number] | null | undefined, dig: number, unit: string) => {
  if (!r) return '—';
  const [a, b] = [fmt(Math.min(r[0], r[1]), dig), fmt(Math.max(r[0], r[1]), dig)];
  return a === b ? `${a} ${unit}` : `${a}–${b} ${unit}`;
};
/** Seconds from the first sample, so each plot starts at 0. */
const rel = (t: number[]) => t.map((x) => x - (t[0] ?? 0));

// ---------------------------------------------------------------- words
const LENGTHS: Record<TuningLength, { name: string; about: string; minutes: number; what: string }> = {
  quick: { name: 'Quick', about: 'about 20 min', minutes: 20, what: 'for a first look, less precise' },
  standard: { name: 'Standard', about: 'about 40 min', minutes: 40, what: 'good for normal use' },
  thorough: { name: 'Thorough', about: 'about 1 h 40 min', minutes: 100, what: 'best result, with a check of the model' },
};

type PhaseKey = 'warmup' | 'fan_curve' | 'steady' | 'steps' | 'large_steps' | 'prbs' | 'analysis' | 'verify';
const PHASES: { key: PhaseKey; name: string; what: string; plan: Record<TuningLength, string | null> }[] = [
  {
    key: 'warmup',
    name: 'Warming up',
    what: 'The fan runs at half power while the drive and the air settle.',
    plan: { quick: '1 min', standard: '5 min', thorough: '10 min' },
  },
  {
    key: 'fan_curve',
    name: 'Fan curve',
    what: 'Fan power in steps up from 5 %, then down: which power gives which airspeed.',
    plan: { quick: '10 % steps', standard: '5 % steps', thorough: '5 % steps, twice' },
  },
  {
    key: 'steady',
    name: 'Steadiness',
    what: 'A few powers held: how much the airspeed wanders by itself.',
    plan: { quick: '3 levels × 30 s', standard: '4 levels × 90 s', thorough: '6 levels × 3 min' },
  },
  {
    key: 'steps',
    name: 'Small steps',
    what: '±5 % steps at each level: how strongly and how quickly the airspeed follows.',
    plan: { quick: '3 levels', standard: '4 levels, twice', thorough: '6 levels, 4 times' },
  },
  {
    key: 'large_steps',
    name: 'Large steps',
    what: 'For example 20 % to 60 % and back: how fast the drive lets the fan speed up and slow down.',
    plan: { quick: '1 pair', standard: '2 pairs', thorough: '2 pairs, twice' },
  },
  {
    key: 'prbs',
    name: 'Model check',
    what: 'Quick random switching around two powers: checks the model on data it was not made from.',
    plan: { quick: null, standard: null, thorough: '2 × 4 min' },
  },
  {
    key: 'analysis',
    name: 'Analysis',
    what: 'The tunnel computer works out a model of the tunnel and the best settings for it.',
    plan: { quick: 'about 20 s', standard: 'about 20 s', thorough: 'about 20 s' },
  },
  {
    key: 'verify',
    name: 'Trying the settings',
    what: 'Target steps with the airspeed controller: first the current settings, then the proposed ones.',
    plan: { quick: '1 sequence', standard: '1 sequence', thorough: '2 sequences' },
  },
];

/** The recommendation's structure, in words. */
export const STRUCTURE: Record<TuningStructure, [name: string, what: string]> = {
  pi: ['PI', 'One Kp and Ki for all speeds, with the feedforward from the fan curve.'],
  pi_scheduled: ['PI with settings per speed', 'Kp and Ki change with the target airspeed, because the tunnel reacts differently at low and high speed.'],
  smith: [
    'Smith predictor',
    'PI with settings per speed, plus a model of the tunnel: the controller sees the effect of a change before it reaches the pitot tube, so the dead time does not make it overshoot.',
  ],
};

/** The structure of controller settings as the recommendation names it. */
export const structureOf = (s: Pick<ControllerSettings, 'structure' | 'gain_table'>): TuningStructure =>
  s.structure === 'smith' ? 'smith' : s.gain_table.length ? 'pi_scheduled' : 'pi';

// ---------------------------------------------------------------- the job
/** The run's length, as the job says it. */
const lengthOf = (job: Job): TuningLength | null => (typeof job.meta?.length === 'string' ? (job.meta.length as TuningLength) : null);
/** Runs whose view was opened already (by Start, or by itself once per job and page). */
const shownRuns = new Set<string>();
/** Runs seen running on this page: only their end brings the "finished" note. */
const seenRunning = new Set<string>();
/** Reports opened from this page: their "finished" note is not shown again. */
const openedReports = new Set<number>();
/** The run views and reports open now: each opens once, however often it is asked for (Start and
    the job's first update both ask for the run view). */
const openRunViews = new Set<string>();
const openReportViews = new Set<number>();

const reportOf = (job: Job | null | undefined): number | null => {
  const r = (job?.result as { report?: unknown } | null | undefined)?.report;
  return typeof r === 'number' ? r : null;
};

/** The running tuning job, or the one that finished last, as the live store knows it. */
const useTuningJob = (): Job | null => useLive((s) => newestJob(s.jobs, ['tuning']));

/** Which phase the run is in, as the job says it. */
function phaseOf(job: Job): PhaseKey | null {
  const p = job.meta?.phase;
  return typeof p === 'string' && PHASES.some((x) => x.key === p) ? (p as PhaseKey) : null;
}

/** "about 23 min", from the share done and the time since the start. */
function timeLeft(job: Job, length: TuningLength | null): string | null {
  const elapsed = Math.max(0, serverNow() - job.started / 1e6);
  const p = job.progress ?? 0;
  let left: number | null = null;
  if (p >= 0.03) left = (elapsed * (1 - p)) / p;
  else if (length) left = LENGTHS[length].minutes * 60 - elapsed;
  if (left === null) return null;
  if (left < 60) return 'less than a minute left';
  const m = Math.round(left / 60);
  return m < 60 ? `about ${m} min left` : `about ${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min left`;
}

// ---------------------------------------------------------------- start
export function openTuningStart(): void {
  openOverlay((close) => <TuningStart close={close} />);
}

function TuningStart({ close }: { close: Close }) {
  const [length, setLength] = useState<TuningLength>('standard');
  const [maxFan, setMaxFan] = useState(100);
  const [empty, setEmpty] = useState(false);
  const control = useLive((s) => s.control);
  const ctlKey = useLive((s) => s.setup?.roles.airspeed ?? 'airspeed');
  const reading = useLive((s) => !!s.values[ctlKey]?.fresh);
  const running = !!control && control.mode !== 'stopped';
  const held = control?.hold ?? null;
  const dismiss = useDismiss(close);
  const start = () =>
    adminAction(async () => {
      const j = await api.post('/api/control/tuning', { body: { length, max_fan: maxFan, confirm_empty: true } });
      shownRuns.add(j.id);
      useLive.setState((s) => ({ jobs: { ...s.jobs, [j.id]: s.jobs[j.id] ?? j } }));
      close();
      openTuningRun(j.id);
    }, PIN_WHY);
  const ok = empty && !running && reading && !held;
  const why = running ? 'Stop the fan first.' : held ? 'Wait until it is done.' : !reading ? 'There is no airspeed reading.' : !empty ? 'Tick “The test section is empty” to start.' : '';
  return (
    <Modal
      title="Tune the airspeed controller automatically"
      help="calibration/controller-tuning#start"
      close={close}
      form
      footer={
        <>
          <button className="btn" onClick={dismiss}>
            Cancel
          </button>
          <span className="muted" style={{ flex: 1, fontSize: 13, textAlign: 'right', alignSelf: 'center' }}>
            {why}
          </span>
          <button className="btn pri" disabled={!ok} onClick={start}>
            <Icon name="play" />
            Start
          </button>
        </>
      }
    >
      <p style={{ margin: 0 }}>
        The tunnel computer finds out how the tunnel responds to the fan, and from that the best controller settings. Nothing changes until you apply
        the result.
      </p>
      <ul className="tlist-plain">
        <li>The fan runs through many power steps, up to the highest power below.</li>
        <li>The test section must be empty.</li>
        <li>The drive must be on external setpoint, so that it follows the tunnel computer.</li>
        <li>STOP ends it at any time. What was measured until then is kept and analysed.</li>
      </ul>
      <div className="field">
        <span className="label">How long</span>
        <div className="topts" role="radiogroup" aria-label="How long">
          {(Object.keys(LENGTHS) as TuningLength[]).map((k) => (
            <label key={k} className={length === k ? 'on' : ''}>
              <input type="radio" name="tune-length" checked={length === k} onChange={() => setLength(k)} />
              <span>
                <b>{LENGTHS[k].name}</b>
                <span className="num topt-len">{LENGTHS[k].about}</span>
                <small>{LENGTHS[k].what}</small>
              </span>
            </label>
          ))}
        </div>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <span style={{ flex: 1 }}>
          Highest fan power
          <small className="hint faint" style={{ display: 'block' }}>
            At least 30 %. The run also stays 1.5 {vunit() === 'm/s' ? 'm/s' : `m/s (${fmt(1.5 * 3.6, 1)} km/h)`} below the maximum airspeed.
          </small>
        </span>
        <button
          className="btn num"
          aria-label="Highest fan power"
          onClick={() => keypad({ title: 'Highest fan power', unit: '%', value: maxFan, min: 30, max: 100, dig: 0, onOk: (v) => setMaxFan(Math.round(v)) })}
        >
          {fmt(maxFan, 0)} %
        </button>
      </div>
      <label style={{ display: 'flex', gap: 10, alignItems: 'center', fontWeight: 600 }}>
        <input type="checkbox" checked={empty} onChange={(e) => setEmpty(e.target.checked)} />
        The test section is empty
      </label>
      {running ? <div className="note warn">The fan is running. Stop it first: the tuning starts with the fan stopped.</div> : null}
      {held ? <div className="note warn">Wait: {held}.</div> : null}
      {!reading ? <div className="note warn">There is no airspeed reading. The tuning needs one: check the pitot sensor's node.</div> : null}
    </Modal>
  );
}

// ---------------------------------------------------------------- running
export function openTuningRun(jobId: string): void {
  if (openRunViews.has(jobId)) return;
  openRunViews.add(jobId);
  openOverlay((close) => <TuningRun close={close} jobId={jobId} />, () => openRunViews.delete(jobId));
}

function TuningRun({ close, jobId }: { close: Close; jobId: string }) {
  const job = useLive((s) => s.jobs[jobId]) ?? null;
  const ctlKey = useLive((s) => s.setup?.roles.airspeed ?? 'airspeed');
  useNow(1000);
  const report = reportOf(job);
  const done = job?.state === 'done';
  // When it ends, the report takes the place of this view.
  useEffect(() => {
    if (done && report !== null) {
      close();
      openTuningReport(report);
    }
  }, [done, report, close]);
  if (!job) {
    return (
      <Modal title="Controller tuning" close={close} footer={<button className="btn pri" onClick={close}>Close</button>}>
        <p style={{ margin: 0 }}>This tuning is no longer known to the tunnel computer (it was restarted). Its report, if any, is in the list.</p>
      </Modal>
    );
  }
  const running = job.state === 'running';
  const length = lengthOf(job);
  const phase = phaseOf(job);
  const phases = PHASES.filter((p) => !length || p.plan[length]);
  const cur = phase ? phases.findIndex((p) => p.key === phase) : -1;
  const left = running ? timeLeft(job, length) : null;
  return (
    <Modal
      title="Controller tuning"
      help="calibration/controller-tuning#running"
      close={close}
      wide
      footer={
        <>
          <button className="btn" onClick={close}>
            Close
          </button>
          {running ? (
            <button className="btn danger" onClick={stopAll}>
              <Icon name="stop" />
              Stop
            </button>
          ) : null}
        </>
      }
    >
      <div>
        <div className={`bar ${running && !job.progress ? 'ind' : ''}`}>
          <i style={{ width: `${Math.round((job.progress ?? 0) * 100)}%` }} />
        </div>
        <div className="trow" role="status" style={{ marginTop: 6 }}>
          <b>
            {job.state === 'failed'
              ? 'The tuning failed'
              : done
                ? 'Finished'
                : cur >= 0
                  ? `Step ${cur + 1} of ${phases.length}: ${phases[cur].name}`
                  : 'Running'}
          </b>
          <span className="muted num">
            {fmt((job.progress ?? 0) * 100, 0)} %{left ? ` · ${left}` : ''}
          </span>
        </div>
        {running ? (
          <small className="muted" style={{ display: 'block', marginTop: 2 }}>
            Closing this view does not stop the tuning: it goes on, and the Calibration screen shows it. STOP ends it.
          </small>
        ) : null}
        {job.state === 'failed' ? <div className="note crit" style={{ marginTop: 8 }}>{job.error}</div> : null}
        {done && report === null ? <div className="note warn" style={{ marginTop: 8 }}>The tuning ended without a report.</div> : null}
      </div>
      <div className="trun">
        <ol className="tphases">
          {phases.map((p, i) => (
            <li key={p.key} className={i === cur ? 'cur' : cur >= 0 && i < cur ? 'done' : ''}>
              <b>{cur >= 0 && i < cur ? <Icon name="check" /> : i + 1}</b>
              <span>
                <span className="tph-name">
                  {p.name}
                  {length ? <span className="muted"> · {p.plan[length]}</span> : p.key === 'prbs' ? <span className="muted"> · Thorough only</span> : null}
                </span>
                {i === cur || cur < 0 ? <small>{p.what}</small> : null}
              </span>
            </li>
          ))}
        </ol>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }}>
          <ChartPanel title="Fan power and airspeed" keys={[ctlKey, 'fan.output']} span={120} noExpand style={{ boxShadow: 'none' }} />
          <LogBox text={job.log.slice(-8).join('\n')} height={132} />
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- the list on the Calibration screen
/** The Calibration screen's panel: start, a running or finished job, the past reports. */
export function TuningPanel({ ctl }: { ctl: ControllerSettings | null }) {
  const [list, reload] = useLoad(() => api.get('/api/control/tuning'));
  const job = useTuningJob();
  const state = job?.state;
  const running = state === 'running';
  // A report was added or applied (tuning.changed); a change by hand ends "in use" (controller.changed).
  useEffect(() => onEvent('tuning.changed', reload), [reload]);
  useEffect(() => onEvent('controller.changed', reload), [reload]);
  // The running view opens by itself once per job when this screen is opened while it runs.
  useEffect(() => {
    if (running && job) seenRunning.add(job.id);
    if (running && job && !shownRuns.has(job.id)) {
      shownRuns.add(job.id);
      openTuningRun(job.id);
    }
  }, [running, job]);
  // The note is for a run that ended while this page was open, not for every visit afterwards.
  const finished = state === 'done' && job && seenRunning.has(job.id) ? reportOf(job) : null;
  const [, rerender] = useState(0);
  const open = (id: number) => {
    openedReports.add(id);
    rerender((x) => x + 1);
    openTuningReport(id);
  };
  const reports = list?.reports ?? [];
  return (
    <section className="panel">
      <div className="ph">
        <h2>Automatic tuning</h2>
        <HelpButton topic="calibration/controller-tuning" about="the automatic tuning" />
        <span className="sp" />
        <button className="btn sm pri" disabled={running} onClick={() => requireAdmin(openTuningStart, PIN_WHY)}>
          <Icon name="lock" />
          Tune automatically
        </button>
      </div>
      <div className="pb" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <p className="muted" style={{ margin: 0, fontSize: 14 }}>
        Measures how the tunnel responds to the fan (20 minutes to about 1 h 40 min, test section empty) and recommends controller settings, which you can
        apply. It also measures the fan curve.
      </p>
      {running && job ? (
        <div className="note trow">
          <span className="spin" />
          <span style={{ flex: 1 }}>
            <b>The automatic tuning is running</b> ({fmt((job.progress ?? 0) * 100, 0)} %{(() => {
              const l = timeLeft(job, lengthOf(job));
              return l ? `, ${l}` : '';
            })()}
            ).
          </span>
          <button className="btn sm" onClick={() => openTuningRun(job.id)}>
            Show
          </button>
        </div>
      ) : null}
      {state === 'failed' && job ? <div className="note crit">The last automatic tuning failed: {job.error}</div> : null}
      {finished !== null && !openedReports.has(finished) ? (
        <div className="note ok trow">
          <span style={{ flex: 1 }}>
            {reports.find((r) => r.id === finished)?.completed === false ? 'The automatic tuning stopped early.' : 'The automatic tuning has finished.'}
          </span>
          <button className="btn sm pri" onClick={() => open(finished)}>
            Open the report
          </button>
        </div>
      ) : null}
      <div>
        <h3 className="tsub">Reports</h3>
        {!list ? (
          <span className="muted">Loading…</span>
        ) : reports.length ? (
          <ul className="treports">
            {reports.map((r) => (
              <li key={r.id}>
                <button onClick={() => open(r.id)}>
                  <span className="trow">
                    <b className="num">{dateTime(r.created / 1e6)}</b>
                    <span className="muted">
                      {LENGTHS[r.length]?.name ?? r.length}, {dur(r.summary.duration_s)}
                    </span>
                    {r.completed ? <span className="pill ok">completed</span> : <span className="pill warn">stopped early</span>}
                    {ctl?.tuned === r.created ? <span className="pill acc">in use</span> : r.applied ? <span className="pill">applied</span> : null}
                  </span>
                  <small className="muted">{summaryText(r)}</small>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted" style={{ margin: 0, fontSize: 14 }}>
            None yet: each tuning leaves a report here.
          </p>
        )}
      </div>
      </div>
    </section>
  );
}

function summaryText(r: TuningListItem): string {
  const s = r.summary;
  const parts: string[] = [];
  if (s.structure) parts.push(`${STRUCTURE[s.structure][0]}${s.kp !== null && s.ki !== null ? `, Kp ${fmt(s.kp, 2)} · Ki ${fmt(s.ki, 2)}` : ''}`);
  else parts.push('no recommendation');
  if (s.dead_time_s) parts.push(`dead time ${range(s.dead_time_s, 1, 's')}`);
  if (s.time_constant_s) parts.push(`time constant ${range(s.time_constant_s, 1, 's')}`);
  if (s.v_range) parts.push(`usable ${fmt(vconv(s.v_range[0]), 1)}–${speed(s.v_range[1])}`);
  return parts.join(' · ');
}

// ---------------------------------------------------------------- report
export function openTuningReport(id: number): void {
  openedReports.add(id);
  if (openReportViews.has(id)) return;
  openReportViews.add(id);
  openOverlay((close) => <ReportDialog close={close} id={id} />, () => openReportViews.delete(id));
}

const SECTIONS: [id: string, title: string][] = [
  ['summary', 'Summary'],
  ['rec', 'Recommendation'],
  ['compare', 'Before and after'],
  ['response', 'How the tunnel responds'],
  ['steps', 'Step responses'],
  ['steady', 'Steadiness'],
  ['fan', 'Fan curve'],
  ['model', 'Model check'],
  ['large', 'Large steps'],
];

function ReportDialog({ close, id }: { close: Close; id: number }) {
  const [r, , err] = useLoad(() => api.get('/api/control/tuning/{report_id}', { path: { report_id: id } }), [id]);
  const ctl = useLive((s) => s.controller);
  const inUse = !!r && !!ctl && ctl.tuned === r.created;
  const apply = () => {
    if (!r?.recommendation) return;
    const [name] = STRUCTURE[r.recommendation.structure];
    confirmDialog(
      'Apply the recommended settings?',
      <>
        The airspeed controller uses them from now on: {name}, the gains, the tolerance, the ramp and the measured fan curve as its feedforward. The
        settings it has now are replaced; this report keeps them for comparison.
      </>,
      'Apply',
      () =>
        adminAction(async () => {
          const c = await api.post('/api/control/tuning/{report_id}/apply', { path: { report_id: id } });
          setLive({ controller: c });
          toast('The airspeed controller now uses the tuned settings');
        }, PIN_WHY),
    );
  };
  // the footer's is short, so it stays on one line with Close on a phone
  const applyButton = (label: string) =>
    r?.recommendation ? (
      inUse ? (
        <span className="pill ok">
          <Icon name="check" /> In use
        </span>
      ) : (
        <button className="btn pri" onClick={apply}>
          <Icon name="lock" />
          {label}
        </button>
      )
    ) : null;
  const shown = r ? SECTIONS.filter(([k]) => k !== 'model' || r.model_check) : [];
  return (
    <Modal
      title="Tuning report"
      help="calibration/controller-tuning#report"
      close={close}
      wide
      footer={
        <>
          <button className="btn" onClick={close}>
            Close
          </button>
          {applyButton('Apply')}
        </>
      }
    >
      {!r ? (
        err ? <div className="note crit">{err}</div> : <span className="muted">Loading the report…</span>
      ) : (
        <div className="treport">
          <nav className="tjump" aria-label="Sections">
            {shown.map(([k, t]) => (
              <button key={k} className="btn sm" onClick={() => document.getElementById(`tr-${k}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}>
                {t}
              </button>
            ))}
          </nav>
          <SummarySection r={r} />
          <RecommendationSection r={r} ctl={ctl} applyButton={applyButton('Apply the recommendation')} />
          <CompareSection r={r} />
          <ResponseSection r={r} />
          <StepsSection r={r} />
          <SteadySection r={r} />
          <FanSection r={r} />
          {r.model_check ? <ModelSection m={r.model_check} /> : null}
          <LargeSection r={r} />
        </div>
      )}
    </Modal>
  );
}

function Section({ id, title, children, explain }: { id: string; title: string; children: ReactNode; explain?: ReactNode }) {
  return (
    <section className="tsec" id={`tr-${id}`}>
      <h3>{title}</h3>
      {explain ? <p className="texplain">{explain}</p> : null}
      {children}
    </section>
  );
}

/** A plain explanation beside a number, as a definition list. */
function Terms({ items }: { items: [term: string, text: string][] }) {
  return (
    <dl className="tterms">
      {items.map(([t, x]) => (
        <div key={t}>
          <dt>{t}</dt>
          <dd>{x}</dd>
        </div>
      ))}
    </dl>
  );
}

const nothing = (what: string) => <p className="muted" style={{ margin: 0 }}>{what}</p>;

// ---- summary
const usableRange = (r: TuningReport): [number, number] | null => r.conditions.v_range;

function SummarySection({ r }: { r: TuningReport }) {
  const usable = usableRange(r);
  const tiles: [string, ReactNode, ReactNode?][] = [
    [
      'Result',
      r.completed ? <span className="pill ok">Completed</span> : <span className="pill warn">Stopped early</span>,
      r.completed ? 'every step was measured' : (r.stopped_reason ?? 'the reason was not recorded'),
    ],
    ['Duration', dur(r.duration_s), `${LENGTHS[r.length]?.name ?? r.length}, started ${dateTime(r.created / 1e6)}`],
    ['Air temperature', range(r.conditions.tair, 1, '°C'), 'during the run'],
    ['Air density', range(r.conditions.rho, 3, 'kg/m³'), 'during the run'],
    [
      'Usable airspeed',
      usable ? `${fmt(vconv(usable[0]), 1)}–${speed(usable[1])}` : '—',
      `up to ${fmt(r.conditions.max_fan, 0)} % fan power${r.conditions.v_limit ? `, at most ${speed(r.conditions.v_limit)}` : ''}`,
    ],
  ];
  return (
    <Section id="summary" title="Summary">
      <div className="ttiles">
        {tiles.map(([k, v, sub]) => (
          <div key={k} className="ttile">
            <span className="muted">{k}</span>
            <b className="num">{v}</b>
            {sub ? <small className="muted">{sub}</small> : null}
          </div>
        ))}
      </div>
      {r.run_id !== null ? (
        <p className="texplain" style={{ margin: 0 }}>
          Everything measured is also kept as a run on the <a href="#data">Data screen</a>, for export.
        </p>
      ) : null}
    </Section>
  );
}

// ---- recommendation
function RecommendationSection({ r, ctl, applyButton }: { r: TuningReport; ctl: ControllerSettings | null; applyButton: ReactNode }) {
  const rec = r.recommendation;
  if (!rec) {
    return (
      <Section id="rec" title="Recommendation">
        <div className="note warn">Not enough was measured for a recommendation. Run the tuning again and let it finish.</div>
      </Section>
    );
  }
  const [name, what] = STRUCTURE[rec.structure];
  const now = ctl ? structureOf(ctl) : null;
  const rows: [string, ReactNode, ReactNode][] = [
    ['Structure', now ? STRUCTURE[now][0] : '—', name],
    [
      'Kp, Ki',
      ctl ? (ctl.gain_table.length ? 'per speed' : `${fmt(ctl.kp, 2)}, ${fmt(ctl.ki, 2)}`) : '—',
      rec.gain_table.length ? 'per speed, below' : `${fmt(rec.kp, 2)}, ${fmt(rec.ki, 2)}`,
    ],
    ['Steady within ±', ctl ? speed(ctl.tolerance, 2) : '—', speed(rec.tolerance, 2)],
    ['Setpoint ramp', ctl ? `${speed(ctl.ramp, 1)} per s` : '—', `${speed(rec.ramp, 1)} per s`],
  ];
  return (
    <Section id="rec" title="Recommendation">
      <div className="tgrid">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div>
            <b style={{ fontSize: 18 }}>{name}</b>
            <p style={{ margin: '2px 0 0' }}>{what}</p>
          </div>
          <div className="tw">
            <table className="t trec">
              <thead>
                <tr>
                  <th />
                  <th className="r">Now</th>
                  <th className="r">Recommended</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(([k, a, b]) => (
                  <tr key={k}>
                    <td>{k}</td>
                    <td className="r num muted">{a}</td>
                    <td className="r num">
                      <b>{b}</b>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {rec.notes.length ? (
            <ul className="tnotes">
              {rec.notes.map((n, i) => (
                <li key={i}>{n}</li>
              ))}
            </ul>
          ) : null}
          <div>{applyButton}</div>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {rec.gain_table.length ? <GainTable table={rec.gain_table} /> : null}
          <Terms
            items={[
              ['Kp', 'How much the fan power changes at once per m/s of difference from the target.'],
              ['Ki', 'How quickly the remaining difference is worked off, per second.'],
              ['Steady within', 'Twice the airspeed’s normal fluctuation: within this the airspeed counts as steady.'],
              ['Setpoint ramp', 'How fast a new target is approached: a little slower than the drive can speed the air up and slow it down, so the airspeed keeps up with the target.'],
            ]}
          />
        </div>
      </div>
    </Section>
  );
}

export function GainTable({ table }: { table: [number, number, number][] }) {
  return (
    <div className="tw">
      <table className="t">
        <thead>
          <tr>
            <th className="r">At airspeed</th>
            <th className="r">Kp</th>
            <th className="r">Ki</th>
          </tr>
        </thead>
        <tbody>
          {table.map(([v, kp, ki]) => (
            <tr key={v}>
              <td className="r num">{speed(v)}</td>
              <td className="r num">{fmt(kp, 2)}</td>
              <td className="r num">{fmt(ki, 2)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <small className="muted">Between the rows Kp and Ki are interpolated; below the first and above the last they stay as there.</small>
    </div>
  );
}

// ---- before and after
const pct = (v: number | null) => (v === null ? '—' : `${fmt(v, 1)} %`);
const secs = (v: number | null) => (v === null ? 'did not settle' : `${fmt(v, 0)} s`);

/** The target and two responses to it, in one plot. */
function responsePlot(a: TuningResponse, aName: string, b: TuningResponse | null, bName: string, label: string) {
  const s: XYSeries[] = [
    { label: 'Target', x: rel(a.t), y: speeds(a.target), color: '--set', dashed: true, steps: true },
    { label: aName, x: rel(a.t), y: speeds(a.v), color: '--faint' },
  ];
  if (b) s.push({ label: bName, x: rel(b.t), y: speeds(b.v), color: '--accent' });
  return <XYPlot series={s} x="Time [s]" y={`Airspeed [${vunit()}]`} label={label} height={260} />;
}

function CompareSection({ r }: { r: TuningReport }) {
  const cur = r.comparison[0] ?? null;
  const best = r.comparison.find((c) => c.chosen) ?? null;
  const v = r.verification;
  return (
    <Section
      id="compare"
      title="Before and after"
      explain="The same target steps through the usable range, up and down: with the settings the controller had during the run (before) and with the recommended ones."
    >
      <div className="tgrid">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
          <h4>Simulated on the model of the tunnel</h4>
          {cur ? responsePlot(cur, 'Before', best, 'Recommended', 'Simulated target steps: current and recommended settings') : nothing('Not simulated.')}
          {r.comparison.length ? <CandidateTable list={r.comparison} best={best} /> : null}
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
          <h4>Measured on the tunnel</h4>
          {v ? (
            <>
              {responsePlot(v.current, 'Before', v.proposed, 'Recommended', 'Measured target steps: current and recommended settings')}
              <div className="tw">
                <table className="t">
                  <thead>
                    <tr>
                      <th>Settings</th>
                      <th className="r">Overshoot</th>
                      <th className="r">Settling time</th>
                      <th className="r">IAE</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(
                      [
                        ['Before', v.current],
                        ['Recommended', v.proposed],
                      ] as const
                    ).map(([k, x]) => (
                      <tr key={k} className={k === 'Recommended' ? 'sel' : ''}>
                        <td>{k}</td>
                        {x.stopped === 'overshoot' ? (
                          <td className="r" colSpan={3}>
                            Stopped early: the airspeed overshot to {speed(x.v_peak ?? null, 1)}, past the tuning's limit of {speed(r.conditions.v_limit, 1)}
                          </td>
                        ) : (
                          <>
                            <td className="r num">{pct(x.overshoot_pct)}</td>
                            <td className="r num">{secs(x.settle_s)}</td>
                            <td className="r num">{fmt(x.iae, 1)}</td>
                          </>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          ) : (
            nothing('Not measured: the run stopped before this check.')
          )}
          <Terms
            items={[
              ['Overshoot', 'How far the airspeed goes past a new target, in % of the step.'],
              ['Settling time', 'How long until the airspeed stays within the tolerance of the target.'],
              ['IAE', 'The difference from the target, added up over the whole sequence (m/s · s): smaller is better.'],
              ['Robust', 'Still good with the dead time and the gain 30 % off: the tunnel will not behave exactly like its model.'],
            ]}
          />
        </div>
      </div>
    </Section>
  );
}

function CandidateTable({ list, best }: { list: TuningCandidate[]; best: TuningCandidate | null }) {
  return (
    <div className="tw">
      <table className="t">
        <thead>
          <tr>
            <th>Settings</th>
            <th className="r">Overshoot</th>
            <th className="r">Settling time</th>
            <th className="r">IAE</th>
            <th>Robust</th>
          </tr>
        </thead>
        <tbody>
          {list.map((c, i) => (
            <tr key={i} className={c === best ? 'sel' : ''}>
              <td>
                {c.name}
                <small className="muted" style={{ display: 'block' }}>
                  {STRUCTURE[c.structure]?.[0] ?? c.structure}
                  {typeof c.settings.kp === 'number' && typeof c.settings.ki === 'number' ? `, Kp ${fmt(c.settings.kp, 2)} · Ki ${fmt(c.settings.ki, 2)}` : ''}
                  {c === best ? ' · recommended' : ''}
                </small>
              </td>
              <td className="r num">{pct(c.overshoot_pct)}</td>
              <td className="r num">{secs(c.settle_s)}</td>
              <td className="r num">{fmt(c.iae, 1)}</td>
              <td>{c.robust ? 'yes' : <span className="err-text">no</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---- how the tunnel responds
function ResponseSection({ r }: { r: TuningReport }) {
  const ops = r.operating_points;
  const cell = (p: { gain: number; dead_time_s: number; time_constant_s: number; n: number; spread: Record<string, number> } | null, k: 'gain' | 'dead_time_s' | 'time_constant_s') => {
    if (!p) return <td className="r muted">—</td>;
    const conv = k === 'gain' ? vconv : (x: number) => x;
    const dig = k === 'gain' ? 3 : 1;
    return (
      <td className="r num">
        {fmt(conv(p[k]), dig)}
        <small className="muted"> ±{fmt(conv(p.spread[k] ?? 0), dig)}</small>
      </td>
    );
  };
  const xs = ops.map((o) => vconv(o.v));
  const pick = (dir: 'up' | 'down', k: 'dead_time_s' | 'time_constant_s') => ops.map((o) => o[dir]?.[k] ?? null);
  const spread = (dir: 'up' | 'down', k: 'dead_time_s' | 'time_constant_s') => ops.map((o) => o[dir]?.spread[k] ?? null);
  return (
    <Section id="response" title="How the tunnel responds" explain="From the small steps: per airspeed, for steps up and down. ± is the spread of the repeats.">
      <Terms
        items={[
          ['Gain', `How much the airspeed changes per % of fan power, in ${vunit()} per %.`],
          ['Dead time', 'How long until the airspeed at the pitot tube starts to change after the fan power changes.'],
          ['Time constant', 'How long it then takes to get about two thirds (63 %) of the way to the new airspeed.'],
        ]}
      />
      {ops.length ? (
        <div className="tgrid">
          <div className="tw">
            <table className="t">
              <thead>
                <tr>
                  <th className="r">Airspeed</th>
                  <th className="r">Fan</th>
                  <th className="r">Gain up</th>
                  <th className="r">Dead time up</th>
                  <th className="r">Time const. up</th>
                  <th className="r">Gain down</th>
                  <th className="r">Dead time down</th>
                  <th className="r">Time const. down</th>
                </tr>
              </thead>
              <tbody>
                {ops.map((o) => (
                  <tr key={o.v}>
                    <td className="r num">{speed(o.v)}</td>
                    <td className="r num">{fmt(o.fan, 0)} %</td>
                    {cell(o.up, 'gain')}
                    {cell(o.up, 'dead_time_s')}
                    {cell(o.up, 'time_constant_s')}
                    {cell(o.down, 'gain')}
                    {cell(o.down, 'dead_time_s')}
                    {cell(o.down, 'time_constant_s')}
                  </tr>
                ))}
              </tbody>
            </table>
            <small className="muted">Times in s.</small>
          </div>
          <XYPlot
            label="Dead time and time constant against airspeed"
            x={`Airspeed [${vunit()}]`}
            y="Time [s]"
            height={250}
            series={[
              { label: 'Dead time, up', x: xs, y: pick('up', 'dead_time_s'), err: spread('up', 'dead_time_s'), color: '--accent', dots: true },
              { label: 'Dead time, down', x: xs, y: pick('down', 'dead_time_s'), err: spread('down', 'dead_time_s'), color: '--accent', dots: true, dashed: true },
              { label: 'Time constant, up', x: xs, y: pick('up', 'time_constant_s'), err: spread('up', 'time_constant_s'), color: '--set', dots: true },
              {
                label: 'Time constant, down',
                x: xs,
                y: pick('down', 'time_constant_s'),
                err: spread('down', 'time_constant_s'),
                color: '--set',
                dots: true,
                dashed: true,
              },
            ]}
          />
        </div>
      ) : (
        nothing('No small steps were measured.')
      )}
    </Section>
  );
}

// ---- step responses
const stepTitle = (s: TuningReport['steps'][number]) => `${fmt(s.fan_from, 0)} → ${fmt(s.fan_to, 0)} %, ${s.direction}`;

function StepPlot({ s, small }: { s: TuningReport['steps'][number]; small?: boolean }) {
  const t = rel(s.t);
  return (
    <XYPlot
      small={small}
      label={`Step ${stepTitle(s)}: measured and fitted airspeed`}
      x="Time [s]"
      y={vunit()}
      height={small ? 150 : 240}
      series={[
        { label: 'Measured', x: t, y: speeds(s.v), color: '--accent', width: small ? 1.2 : 1.5 },
        { label: 'Fitted model', x: t, y: speeds(s.v_fit), color: '--set', dashed: true, width: small ? 1.8 : 2.2 },
      ]}
    />
  );
}

const stepNumbers = (s: TuningReport['steps'][number]) =>
  s.gain === null
    ? 'could not be fitted: the airspeed did not follow the step clearly'
    : `gain ${fmt(vconv(s.gain), 3)} ${vunit()} per % · dead time ${fmt(s.dead_time_s, 1)} s · time constant ${fmt(s.time_constant_s, 1)} s`;

function StepsSection({ r }: { r: TuningReport }) {
  const steps = r.steps;
  // a few of the fitted ones, spread over the range, up and down
  const fitted = steps.flatMap((s, i) => (s.gain !== null ? [i] : []));
  const n = fitted.length;
  const few = n <= 4 ? fitted : [0, Math.floor(n / 3), Math.floor((2 * n) / 3), n - 1].map((k) => fitted[k]);
  const [sel, setSel] = useState<number | null>(null);
  const one = sel !== null ? steps[sel] : null;
  return (
    <Section
      id="steps"
      title="Step responses"
      explain="Each small step of the fan power with the airspeed it caused (measured) and the model fitted to it: a delay (the dead time), then a smooth approach to the new airspeed (the time constant)."
    >
      {steps.length ? (
        <>
          <div className="legend" style={{ padding: 0 }}>
            <span>
              <i style={{ background: 'var(--accent)' }} />
              Measured
            </span>
            <span>
              <i style={{ background: 'repeating-linear-gradient(90deg,var(--set) 0 5px,transparent 5px 8px)' }} />
              Fitted model
            </span>
          </div>
          <div className="tmulti">
            {few.map((i) => (
              <div key={i} className="tcard">
                <b>{stepTitle(steps[i])}</b>
                <small className="muted">{stepNumbers(steps[i])}</small>
                <StepPlot s={steps[i]} small />
              </div>
            ))}
          </div>
          <div className="field" style={{ maxWidth: 480 }}>
            <label htmlFor="tr-step">Show another step ({steps.length} in all)</label>
            <select id="tr-step" value={sel ?? ''} onChange={(e) => setSel(e.target.value === '' ? null : Number(e.target.value))}>
              <option value="">Choose a step…</option>
              {steps.map((s, i) => (
                <option key={i} value={i}>
                  {stepTitle(s)} ({speed(s.v_from)} → {speed(s.v_to)})
                </option>
              ))}
            </select>
          </div>
          {one ? (
            <div className="tcard">
              <b>
                {stepTitle(one)}: {speed(one.v_from)} → {speed(one.v_to)}
              </b>
              <small className="muted">
                {stepNumbers(one)} · fit off by {speed(one.fit_rmse, 2)} on average (RMS)
              </small>
              <StepPlot s={one} />
            </div>
          ) : null}
        </>
      ) : (
        nothing('No small steps were measured.')
      )}
    </Section>
  );
}

// ---- steadiness
function SteadySection({ r }: { r: TuningReport }) {
  const [sel, setSel] = useState(0);
  const lv = r.steady[Math.min(sel, r.steady.length - 1)];
  return (
    <Section id="steady" title="Steadiness" explain="The fan held at a few powers: how much the airspeed moves by itself. This sets the tolerance and is the noise the controller must live with.">
      {r.steady.length ? (
        <div className="tgrid">
          <div style={{ minWidth: 0 }}>
            <div className="tw">
              <table className="t">
                <thead>
                  <tr>
                    <th className="r">Fan</th>
                    <th className="r">Mean</th>
                    <th className="r">± std</th>
                    <th className="r">Peak to peak</th>
                    <th className="r">Drift</th>
                    <th className="r">Main frequency</th>
                  </tr>
                </thead>
                <tbody>
                  {r.steady.map((s, i) => (
                    <tr key={i} className={`tclick ${i === sel ? 'sel' : ''}`} onClick={() => setSel(i)} tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && setSel(i)}>
                      <td className="r num">{fmt(s.fan, 0)} %</td>
                      <td className="r num">{speed(s.v_mean, 2)}</td>
                      <td className="r num">{fmt(vconv(s.v_std), 3)}</td>
                      <td className="r num">{fmt(vconv(s.v_p2p), 2)}</td>
                      <td className="r num">{fmt(vconv(s.drift_per_min), 3)} /min</td>
                      <td className="r num">{s.peak_hz === null ? 'none' : `${fmt(s.peak_hz, 2)} Hz`}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Terms
              items={[
                ['± std', `The standard deviation, in ${vunit()}: about two thirds of the time the airspeed is within this of its mean.`],
                ['Peak to peak', 'From the lowest to the highest airspeed, leaving out the most extreme 1 % on each side.'],
                ['Drift', 'How much the mean moves per minute (the air warming up, for example).'],
                ['Main frequency', 'If the airspeed swings with a clear rhythm, how often per second; “none” when there is no clear one.'],
              ]}
            />
          </div>
          {lv ? (
            <div style={{ minWidth: 0 }}>
              <b>At {fmt(lv.fan, 0)} % fan power</b> <small className="muted">(tap a row for another)</small>
              <XYPlot
                label={`Airspeed held at ${fmt(lv.fan, 0)} % fan power`}
                x="Time [s]"
                y={`Airspeed [${vunit()}]`}
                height={230}
                series={[
                  { label: 'Airspeed', x: rel(lv.t), y: speeds(lv.v), color: '--accent', width: 1.2 },
                  { label: 'Mean', x: [0, (lv.t[lv.t.length - 1] ?? 0) - (lv.t[0] ?? 0)], y: [vconv(lv.v_mean), vconv(lv.v_mean)], color: '--set', dashed: true },
                ]}
              />
            </div>
          ) : null}
        </div>
      ) : (
        nothing('Not measured.')
      )}
    </Section>
  );
}

// ---- fan curve
function FanSection({ r }: { r: TuningReport }) {
  const { up, down } = r.fan_curve;
  return (
    <Section
      id="fan"
      title="Fan curve"
      explain="The settled airspeed at each fan power, stepping up and then down. Applied, the average of the two becomes the controller’s feedforward: the power it starts from for a target. A gap between up and down means the tunnel lags behind (hysteresis)."
    >
      {up.length || down.length ? (
        <XYPlot
          label="Fan curve, up and down"
          x="Fan power [%]"
          y={`Airspeed [${vunit()}]`}
          height={260}
          series={[
            { label: 'Stepping up', x: up.map((p) => p[0]), y: up.map((p) => vconv(p[1])), color: '--accent', dots: true },
            { label: 'Stepping down', x: down.map((p) => p[0]), y: down.map((p) => vconv(p[1])), color: '--set', dots: true, dashed: true },
          ]}
        />
      ) : (
        nothing('Not measured.')
      )}
    </Section>
  );
}

// ---- model check
function ModelSection({ m }: { m: NonNullable<TuningReport['model_check']> }) {
  return (
    <Section
      id="model"
      title="Model check"
      explain="Quick random switching of the fan power, which the model was not made from: the model’s airspeed against the measured one. The closer they are, the more the simulated before-and-after can be trusted."
    >
      <div className="ttiles">
        <div className="ttile">
          <span className="muted">Off by (RMS)</span>
          <b className="num">{speed(m.rmse, 2)}</b>
          <small className="muted">the typical difference</small>
        </div>
        <div className="ttile">
          <span className="muted">R²</span>
          <b className="num">{fmt(m.r2, 3)}</b>
          <small className="muted">1 means the model explains every change</small>
        </div>
      </div>
      <XYPlot
        label="Measured airspeed and the model's"
        x="Time [s]"
        y={`Airspeed [${vunit()}]`}
        height={250}
        series={[
          { label: 'Measured', x: rel(m.t), y: speeds(m.v), color: '--accent', width: 1.2 },
          { label: 'Model', x: rel(m.t), y: speeds(m.v_model), color: '--set', dashed: true },
        ]}
      />
    </Section>
  );
}

// ---- large steps
function LargeSection({ r }: { r: TuningReport }) {
  const [sel, setSel] = useState(0);
  const ls = r.large_steps[Math.min(sel, r.large_steps.length - 1)];
  const accel = (a: number | null) => (a === null ? '—' : `${fmt(vconv(a), 2)} ${vunit()}/s`);
  return (
    <Section id="large" title="Large steps" explain="Large jumps of the fan power: how fast the drive lets the fan speed up and slow down. The recommended setpoint ramp stays below this.">
      {r.large_steps.length ? (
        <div className="tgrid">
          <div className="tw">
            <table className="t">
              <thead>
                <tr>
                  <th>Fan power</th>
                  <th className="r">Speeding up</th>
                  <th className="r">Slowing down</th>
                  <th className="r">Rise time</th>
                </tr>
              </thead>
              <tbody>
                {r.large_steps.map((s, i) => (
                  <tr key={i} className={`tclick ${i === sel ? 'sel' : ''}`} onClick={() => setSel(i)} tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && setSel(i)}>
                    <td className="num">
                      {fmt(s.fan_from, 0)} → {fmt(s.fan_to, 0)} %
                    </td>
                    <td className="r num">{accel(s.max_accel)}</td>
                    <td className="r num">{accel(s.max_decel)}</td>
                    <td className="r num">{s.rise_s === null ? '—' : `${fmt(s.rise_s, 1)} s`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Terms
              items={[
                ['Speeding up, slowing down', 'The fastest change of the airspeed, per second.'],
                ['Rise time', 'From 10 % to 90 % of the way to the new airspeed.'],
              ]}
            />
          </div>
          {ls ? (
            <XYPlot
              label={`Large step ${fmt(ls.fan_from, 0)} to ${fmt(ls.fan_to, 0)} %`}
              x="Time [s]"
              y={`Airspeed [${vunit()}]`}
              y2="Fan power [%]"
              y2Range={[0, 100]}
              height={250}
              series={[
                { label: 'Airspeed', x: rel(ls.t), y: speeds(ls.v), color: '--accent' },
                { label: 'Fan power', x: rel(ls.t), y: ls.fan, color: '--fan', right: true, steps: true },
              ]}
            />
          ) : null}
        </div>
      ) : (
        nothing('Not measured.')
      )}
    </Section>
  );
}
