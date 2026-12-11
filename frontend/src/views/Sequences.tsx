/* Sequences (D63, Sequences mockup): small programs that set the airspeed, the model's angle and
   node outputs, wait for the tunnel to settle and capture results. This screen is the list; the
   editor, the running view and the results are sub-screens of it (#sequences?edit=3,
   #sequences?run=3 (the running view, and how it ended), #sequences?results=12&table=polar). */
import { useEffect, useLayoutEffect, useState } from 'react';
import { api, errorMessage } from '../api/client';
import type { Sequence } from '../api/models';
import { dateTime } from '../lib/format';
import { useLoad } from '../lib/hooks';
import { Icon } from '../lib/icons';
import { checkSequence, durText, plural, problemText } from '../lib/sequences';
import { onEvent, useLive } from '../store/live';
import { requireAdmin } from '../ui/dialogs';
import { toast } from '../ui/overlay-store';
import { useSeqOutputs } from './sequences/data';
import { go, SeqEditor, startSequence } from './sequences/Editor';
import { ResultsView } from './sequences/Results';
import { RunView } from './sequences/RunView';
import { HelpButton } from '../ui/HelpButton';

const fail = (e: unknown) => toast(errorMessage(e), 'err');

/** The part of the hash after "?", as parameters. */
function useHashQuery(): URLSearchParams {
  const get = () => new URLSearchParams(location.hash.split('?')[1] ?? '');
  const [q, setQ] = useState(get);
  useEffect(() => {
    const f = () => setQ(get());
    window.addEventListener('hashchange', f);
    return () => window.removeEventListener('hashchange', f);
  }, []);
  return q;
}

export function SequencesView() {
  const q = useHashQuery();
  const edit = q.get('edit');
  const results = q.get('results');
  // a sub-screen opens at its top (the page may have been scrolled down in the one before)
  const where = `${edit}|${q.get('run')}|${results}|${q.get('table')}`;
  useLayoutEffect(() => {
    document.getElementById('view')?.scrollTo(0, 0);
    window.scrollTo(0, 0);
  }, [where]);
  if (edit) return <SeqEditor key={edit} id={Number(edit)} />;
  if (q.has('run')) return <RunView seqId={Number(q.get('run')) || null} />;
  if (results) return <ResultsView key={results} run={Number(results)} table={q.get('table')} />;
  return <SeqList />;
}

const NEW_CODE = `% What this sequence is for
set airspeed to 10 over 10 s
wait until steady
capture 10 s as "results"
`;

const OUTCOME: Record<string, string> = { finished: 'finished', stopped: 'stopped', failed: 'stopped by a problem' };

function SeqList() {
  const [data, reload] = useLoad(() => api.get('/api/sequences'));
  const status = useLive((s) => s.sequence);
  const outs = useSeqOutputs();
  useEffect(() => onEvent('sequence.ended', reload), [reload]);
  // the runs that captured something, newest first (a run without rows has no results to open)
  const [runs, reloadRuns] = useLoad(() => api.get('/api/sequences/results/runs'));
  useEffect(() => onEvent('results.changed', reloadRuns), [reloadRuns]);
  const withResults = (s: Sequence) => runs?.runs.find((r) => r.sequence_id === s.id) ?? null;
  const seqs = data?.sequences ?? [];
  /** The offline nodes it uses, with the outputs on them. */
  const offlineOf = (s: Sequence): [string, string[]][] =>
    s.offline.map((node) => [node, s.outputs.filter((name) => outs.find((o) => o.name === name)?.group === node)]);
  const unique = (base: string) => {
    let n = base;
    for (let i = 2; seqs.some((s) => s.name === n); i++) n = `${base} ${i}`;
    return n;
  };
  const create = (name: string, code: string) =>
    requireAdmin(
      () =>
        void api.post('/api/sequences', { body: { name, code } }).then((s) => {
          go(`sequences?edit=${s.id}`);
        }, fail),
      'Making a sequence needs the admin PIN.',
    );
  const run = (s: Sequence) =>
    void checkSequence({ code: s.code }).then((r) => {
      const errs = r.problems.filter((p) => p.severity === 'error');
      if (errs.length) {
        toast(`Fix the problems first: ${problemText(errs[0])}`, 'err');
        go(`sequences?edit=${s.id}`);
      } else
        startSequence(
          s.id,
          r.problems.filter((p) => p.severity === 'warning'),
        );
    }, fail);

  return (
    <div className="page">
      <div className="page-h">
        <div>
          <div className="ttl">
            <h1>Sequences</h1>
            <HelpButton topic="sequences/first-sequence" about="the Sequences screen" />
          </div>
          <p>
            Programs that set the airspeed, the model's angle and node outputs, wait for the tunnel to settle and capture results. Build one from blocks or write it as code:
            both are the same program.
          </p>
        </div>
        <span className="sp" />
        <button className="btn pri" onClick={() => create(unique('New sequence'), NEW_CODE)}>
          <Icon name="plus" />
          New sequence
        </button>
      </div>
      {status ? (
        <a className="note" href={`#sequences?run=${status.id}`} style={{ display: 'flex', gap: 10, alignItems: 'center', textDecoration: 'none', color: 'var(--fg)' }}>
          <span className="dot ok" />
          <span style={{ flex: 1 }}>
            <b>{status.name}</b> is running: {status.doing}
          </span>
          <Icon name="next" />
        </a>
      ) : null}
      <div className="cols" style={{ alignItems: 'start' }}>
        <section className="panel">
          <div className="ph">
            <h2>Sequences</h2>
            <span className="sp" />
            <span className="faint" style={{ fontSize: 14 }}>
              {seqs.length} {seqs.length === 1 ? 'sequence' : 'sequences'} · tap one to edit
            </span>
          </div>
          {!data ? (
            <div className="pb muted">Loading…</div>
          ) : !seqs.length ? (
            <div className="pb muted">No sequences yet. Tap New sequence to make one.</div>
          ) : (
            <div className="sq-seqs">
              {seqs.map((s) => {
                const runningThis = status?.id === s.id;
                const off = offlineOf(s);
                return (
                  <div
                    key={s.id}
                    className="sq-seq"
                    role="link"
                    tabIndex={0}
                    onClick={() => go(`sequences?edit=${s.id}`)}
                    onKeyDown={(e) => e.key === 'Enter' && e.target === e.currentTarget && go(`sequences?edit=${s.id}`)}
                  >
                    <div style={{ minWidth: 0 }}>
                      <h3>
                        {s.name}
                        {runningThis ? <span className="pill acc">running</span> : null}
                        {!s.runnable ? <span className="pill crit">has problems</span> : null}
                      </h3>
                      <div className="sq-meta">
                        {s.duration_s !== null ? `${s.estimated ? 'About ' : ''}${durText(s.duration_s)}` : 'Length unknown'} ·{' '}
                        {s.last_run ? `last run ${dateTime(s.last_run.started / 1e6)}, ${s.last_run.outcome ? (OUTCOME[s.last_run.outcome] ?? s.last_run.outcome) : 'running'}` : 'never run'}
                      </div>
                      {s.outputs.length ? (
                        <div className="sq-outs">
                          {s.outputs.map((o) => (
                            <span key={o} className={`sq-opill ${off.some(([, os]) => os.includes(o)) ? 'off' : ''}`}>
                              <i />
                              {o}
                            </span>
                          ))}
                        </div>
                      ) : null}
                      {off.map(([node, os]) => (
                        <div key={node} className="sq-warnl">
                          <Icon name="warn" />
                          {node} is offline: {os.length ? os.join(', ') : 'its outputs'} can't be set until it is back.
                        </div>
                      ))}
                    </div>
                    <div className="sq-acts" onClick={(e) => e.stopPropagation()}>
                      {withResults(s) ? (
                        <button className="btn sm" onClick={() => go(`sequences?results=${withResults(s)!.run_id}`)}>
                          Results
                        </button>
                      ) : null}
                      <button className="btn sm" onClick={() => create(unique(`${s.name} (copy)`), s.code)}>
                        <Icon name="copy" />
                        Duplicate
                      </button>
                      {runningThis ? (
                        <button className="btn sm pri" onClick={() => go(`sequences?run=${s.id}`)}>
                          Open run
                        </button>
                      ) : (
                        <button className="btn sm go" disabled={!s.runnable || !!status} title={!s.runnable ? 'Fix the problems first' : status ? 'Another sequence is running' : undefined} onClick={() => run(s)}>
                          <Icon name="play" />
                          Run
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
        <div className="sq-side-col">
          <section className="panel">
            <div className="ph">
              <h2>Latest results</h2>
            </div>
            <div className="sq-reslist">
              {runs?.runs.length ? (
                runs.runs.slice(0, 4).map((r) => (
                  <button key={r.run_id} onClick={() => go(`sequences?results=${r.run_id}`)}>
                    <b>
                      {r.tables.map((t) => t.name).join(', ')} <span className="muted" style={{ fontWeight: 500 }}>· {r.sequence}</span>
                    </b>
                    <Icon name="next" />
                    <small>
                      {dateTime(r.t0 / 1e6)} · {plural(r.tables.reduce((a, t) => a + t.rows, 0), 'row')}
                      {r.t1 === null ? ' · running' : ''}
                    </small>
                  </button>
                ))
              ) : (
                <div className="pb muted">No results yet.</div>
              )}
            </div>
          </section>
          <section className="panel">
            <div className="ph">
              <h2>Good to know</h2>
            </div>
            <div className="pb">
              <ul className="sq-know">
                <li>
                  <b>Blocks and Code</b> are two views of one program. Switching keeps everything.
                </li>
                <li>
                  <b>At the end, and after STOP,</b> the fan always turns off. Other outputs stay as they are, unless the sequence sets them under “At the end”.
                </li>
                <li>
                  <b>Every wait and loop has a limit.</b> A sequence can only run when every name, unit and limit checks out.
                </li>
                <li>
                  <b>capture</b> averages every channel and adds one row to a results table, ready for MATLAB.
                </li>
              </ul>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
