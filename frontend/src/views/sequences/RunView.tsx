/* The running sequence (Sequences mockup): what it does now, the loop counters, progress and
   time left, Pause, Skip wait and STOP; the program with the current block or line marked, the
   live values, the planned timeline with a playhead, and the results filling in. After it ends:
   how it ended, and the way on (results, run again, edit). */
import { useEffect, useMemo, useState } from 'react';
import { api, errorMessage } from '../../api/client';
import type { CheckResult, ResultsResponse, Sequence, SequenceEnded, SequenceStatus } from '../../api/models';
import { dateTime } from '../../lib/format';
import { useNow } from '../../lib/hooks';
import { Icon } from '../../lib/icons';
import {
  checkSequence,
  clock,
  durText,
  loopsAround,
  num,
  pauseSequence,
  progressOf,
  skipWait,
  stopSequence,
  useLastEnd,
} from '../../lib/sequences';
import { useLive } from '../../store/live';
import { HelpButton } from '../../ui/HelpButton';
import { toast } from '../../ui/overlay-store';
import { ValueCards, type Card } from '../../ui/ValueCards';
import { Blocks } from './Blocks';
import { CodeRead } from './CodeView';
import { useChanNames, useSeqOutputs } from './data';
import { go, startSequence } from './Editor';
import { ResultsTable, flatTable, useResults } from './Results';
import { Timeline, TimelineLegend } from './Timeline';

let lastView: 'blocks' | 'code' = 'blocks';

const OUTCOME: Record<string, [string, string]> = {
  finished: ['Finished', 'ok'],
  stopped: ['Stopped', 'warn'],
  failed: ['Failed', 'crit'],
};

/** seqId: the sequence the view was opened for (it may have ended meanwhile). */
export function RunView({ seqId }: { seqId: number | null }) {
  const status = useLive((s) => s.sequence);
  const ev = useLastEnd((s) => s.ended);
  const id = status?.id ?? seqId ?? ev?.id ?? null;
  // how it ended: from the event when it ended while the page was open
  const ended = ev && ev.id === id ? ev : null;
  const [seq, setSeq] = useState<Sequence | null>(null);
  const [res, setRes] = useState<CheckResult | null>(null);
  const [view, setViewState] = useState(lastView);
  const [lastRun, setLastRun] = useState<number | null>(null);
  const runId = (status && status.id === id ? status.run_id : null) ?? ended?.run_id ?? lastRun;
  const outs = useSeqOutputs();
  const chans = useChanNames();
  const [results] = useResults(runId);
  // the sequence's code, read by the server, for the blocks and the timeline
  useEffect(() => {
    if (id === null) return;
    let live = true;
    api.get('/api/sequences').then(
      (r) => {
        const s = r.sequences.find((x) => x.id === id) ?? null;
        if (!live || !s) return;
        setSeq(s);
        if (s.last_run) setLastRun(s.last_run.run_id);
        void checkSequence({ code: s.code }).then((c) => live && setRes(c));
      },
      (e: unknown) => toast(errorMessage(e), 'err'),
    );
    return () => {
      live = false;
    };
  }, [id]);
  const setView = (v: 'blocks' | 'code') => {
    lastView = v;
    setViewState(v);
  };
  const names = useMemo(() => ({ outputs: new Set(outs.map((o) => o.name)), channels: new Set(chans.map((c) => c.name)) }), [outs, chans]);

  if (id === null)
    return (
      <div className="page">
        <a className="backlink" href="#sequences">
          <Icon name="back" />
          Sequences
        </a>
        <p className="muted">No sequence is running. Start one from the list.</p>
      </div>
    );

  const name = status?.name ?? seq?.name ?? '…';
  const program = res?.program ?? null;
  // the loops around the current block, with their counters
  const iters: Record<string, string> = {};
  if (status && program && status.stmt_id) {
    const around = loopsAround(program, status.stmt_id);
    status.loops.forEach((l, i) => {
      const s = around[i];
      if (s) iters[s.id] = l.var ? `${l.var} = ${num(l.value)} · ${l.index}${l.count ? ` of ${l.count}` : ''}` : `${l.index}${l.count ? ` of ${l.count}` : ''}`;
    });
  }
  return (
    <div className="page">
      <a className="backlink" href="#sequences">
        <Icon name="back" />
        Sequences
      </a>
      {status && status.id === id ? <Head s={status} /> : <Ended name={name} seq={seq} ev={ended} runId={runId} captured={!!results?.tables.length} motors={(res?.plan.outputs ?? []).some((k) => outs.find((o) => o.name === k)?.kind === 'motor')} warnings={res?.problems.filter((p) => p.severity === 'warning') ?? []} />}
      <div className="sq-runcols">
        <section className="panel">
          <div className="ph">
            <h2>Program</h2>
            <span className="sp" />
            <div className="seg sm">
              <button className={view === 'blocks' ? 'on' : ''} onClick={() => setView('blocks')}>
                Blocks
              </button>
              <button className={view === 'code' ? 'on' : ''} onClick={() => setView('code')}>
                Code
              </button>
            </div>
          </div>
          <CurrentProgram view={view} status={status} res={res} outs={outs} chans={chans} names={names} iters={iters} />
        </section>
        <div className="sq-side-col">
          <section className="panel">
            <div className="ph">
              <h2>Live values</h2>
            </div>
            <div className="sq-vals">
              <LiveValues outputs={res?.plan?.outputs ?? []} outs={outs} />
            </div>
          </section>
          {res?.plan ? (
            <section className="panel">
              <div className="ph">
                <h2>Timeline</h2>
              </div>
              <div className="pb">
                <Timeline plan={res.plan} outs={outs} at={status ? status.elapsed_s : null} />
                <TimelineLegend plan={res.plan} />
              </div>
            </section>
          ) : null}
        </div>
      </div>
      <RunResults runId={runId} data={results} running={!!status && status.id === id} planned={res?.plan ? Object.values(res.plan.captures).reduce((a, b) => a + b, 0) : null} />
    </div>
  );
}

function Head({ s }: { s: SequenceStatus }) {
  useNow(1000);
  const p = progressOf(s);
  const paused = s.state === 'paused';
  const waiting = /^waiting/i.test(s.doing);
  return (
    <section className="panel sq-runhead">
      <div className="sq-rh1">
        <h1>{s.name}</h1>
        {paused ? <span className="pill warn">Paused</span> : <span className="pill acc">Running</span>}
        <HelpButton topic="sequences/first-sequence#controls" about="a running sequence" />
      </div>
      <div className="sq-rnow" role="status">
        {paused ? 'Paused: outputs hold their values; waits and captures are on hold' : s.doing || 'Running'}
      </div>
      {s.loops.length ? (
        <div className="sq-rloops">
          {s.loops.map((l, i) => (
            <span key={i}>
              {l.var ? (
                <>
                  {l.var} = {num(l.value)}{' '}
                </>
              ) : (
                'round '
              )}
              <em>
                ({l.index}
                {l.count ? ` of ${l.count}` : ''})
              </em>
            </span>
          ))}
        </div>
      ) : null}
      <div className="bar" aria-hidden="true">
        <i style={{ width: `${(p * 100).toFixed(1)}%` }} />
      </div>
      <div className="sq-rtime">
        <span>
          <b>{clock(s.elapsed_s)}</b> of {s.estimated ? 'about ' : ''}
          {clock(s.elapsed_s + s.left_s)}
        </span>
        <span>
          {s.estimated ? 'about ' : ''}
          <b>{durText(s.left_s)}</b> left
        </span>
        <span>started {dateTime(s.started / 1e6)}</span>
      </div>
      <div className="sq-rbtns">
        <button className="btn lg" onClick={() => pauseSequence(!paused)}>
          <Icon name={paused ? 'play' : 'pause'} />
          {paused ? 'Resume' : 'Pause'}
        </button>
        <button className="btn lg" disabled={!waiting || paused} title={paused ? 'Resume first' : undefined} onClick={skipWait}>
          <Icon name="skip" />
          Skip wait
        </button>
        <button className="btn lg stopbig" onClick={stopSequence}>
          <Icon name="stop" />
          STOP sequence
        </button>
      </div>
    </section>
  );
}

function Ended({ name, seq, ev, runId, captured, motors, warnings }: {
  /** it sets a motor: that is at 0 % now */
  motors: boolean;
  name: string;
  seq: Sequence | null;
  ev: SequenceEnded | null;
  runId: number | null;
  /** the run has results rows */
  captured: boolean;
  warnings: CheckResult['problems'];
}) {
  // how it ended: from the event, or (after a reload) from the sequence's last run
  const ended = ev ?? (seq?.last_run?.outcome ? { outcome: seq.last_run.outcome, message: seq.last_run.message, line: seq.last_run.line } : null);
  const seqId = seq?.id ?? ev?.id ?? 0;
  const [o, cls] = OUTCOME[ended?.outcome ?? ''] ?? ['Ended', ''];
  // The fan stops at the end, except after a takeover by hand: then it runs as the person set it.
  const fanOn = useLive((s) => !!s.control && s.control.mode !== 'stopped');
  return (
    <section className="panel sq-runhead">
      <div className="sq-rh1">
        <h1>{name}</h1>
        <span className={`pill ${cls}`}>{o}</span>
        <HelpButton topic="sequences/first-sequence#at-end" about="how a sequence ends" />
      </div>
      {ended ? (
        <div className={`note ${cls === 'ok' ? 'ok' : cls === 'crit' ? 'crit' : 'warn'} sq-endbox`}>
          <b>
            {ended.outcome === 'failed' ? `Stopped by a problem: ${ended.message || 'see the recording'}` : ended.message || (ended.outcome === 'finished' ? 'Finished.' : 'Stopped.')}
            {ended.line ? ` (line ${ended.line})` : ''}
          </b>
          <span>
            {fanOn ? 'The fan runs as it was set by hand.' : 'The fan is off.'}
            {motors ? ' Motors are at 0 %.' : ''} Other outputs keep their last value unless the sequence sets them under At
            the end.
          </span>
        </div>
      ) : null}
      <div className="sq-rbtns">
        {captured ? (
          <button className="btn lg pri" onClick={() => go(`sequences?results=${runId}`)}>
            Open results
          </button>
        ) : null}
        <button className="btn lg" onClick={() => startSequence(seqId, warnings)}>
          <Icon name="play" />
          Run again
        </button>
        <button className="btn lg" onClick={() => go(`sequences?edit=${seqId}`)}>
          <Icon name="edit" />
          Edit sequence
        </button>
      </div>
    </section>
  );
}

function CurrentProgram(props: {
  view: 'blocks' | 'code';
  status: SequenceStatus | null;
  res: CheckResult | null;
  outs: ReturnType<typeof useSeqOutputs>;
  chans: ReturnType<typeof useChanNames>;
  names: { outputs: Set<string>; channels: Set<string> };
  iters: Record<string, string>;
}) {
  const { view, status, res } = props;
  // keeps the current block or line in sight
  useEffect(() => {
    const box = document.querySelector('.sq-runprog');
    const el = box?.querySelector(view === 'blocks' ? '.sq-b.cur' : '.ln.cur');
    if (!box || !el) return;
    const br = box.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    if (er.top < br.top + 20 || er.bottom > br.bottom - 20) box.scrollTop += er.top - br.top - box.clientHeight / 3;
  }, [view, status?.stmt_id, status?.line]);
  if (!res) return <div className="pb muted">Loading…</div>;
  return (
    <div className="sq-runprog">
      {view === 'blocks' && res.program ? (
        <Blocks program={res.program} outs={props.outs} chans={props.chans} used={res.plan?.outputs ?? []} ctx={null} cur={status?.stmt_id ?? null} iters={props.iters} />
      ) : (
        <CodeRead code={res.code} curLine={status?.line ?? null} names={props.names} />
      )}
    </div>
  );
}

/** The values to watch: the airspeed, the angle and the forces, then what the sequence sets. */
function LiveValues({ outputs, outs }: { outputs: string[]; outs: ReturnType<typeof useSeqOutputs> }) {
  const channels = useLive((s) => s.channels);
  const roles = useLive((s) => s.setup?.roles);
  const cards: Card[] = [];
  const add = (k: string | null | undefined, small = false) => k && channels[k] && !cards.some(([c]) => c === k) && cards.push([k, small]);
  add(roles?.airspeed ?? 'airspeed');
  add(roles?.aoa);
  // the node outputs the sequence sets, as the nodes report them (`<key>_cmd`)
  for (const name of outputs) add(`${outs.find((o) => o.name === name)?.key}_cmd`);
  for (const k of ['lift', 'drag', 'side', 'cl', 'CL', 'cd', 'CD', 't_air', 'tair']) add(k);
  return <ValueCards cards={cards.slice(0, 9)} />;
}

function RunResults({ runId, planned, data, running }: { runId: number | null; planned: number | null; data: ResultsResponse | null; running: boolean }) {
  const t = data?.tables[0] ?? null;
  const flat = useMemo(() => (t ? flatTable(t) : null), [t]);
  if (runId === null) return null;
  return (
    <section className="panel">
      <div className="ph">
        <h2>Results{t ? `: ${t.name}` : ''}</h2>
        <span className="faint" style={{ fontSize: 14 }}>
          {flat?.rows.length ?? 0}
          {planned ? ` of ${planned}` : ''} rows
        </span>
        <span className="sp" />
        {t ? (
          <button className="btn sm" onClick={() => go(`sequences?results=${runId}&table=${encodeURIComponent(t.name)}`)}>
            Open results
          </button>
        ) : null}
      </div>
      {flat && flat.rows.length ? (
        <div className="tw sq-restable" style={{ maxHeight: 300 }}>
          <ResultsTable cols={flat.cols} rows={flat.rows} last={6} fresh />
        </div>
      ) : (
        <div className="pb muted">{running ? 'Rows appear here as each capture finishes.' : 'This run captured nothing.'}</div>
      )}
    </section>
  );
}
