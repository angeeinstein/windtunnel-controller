/* The editor's side panel (Sequences mockup): Check (the server's problems, what was checked,
   how long it takes), Timeline (the plan) and At the end (what each output does when the
   sequence is over). */
import type { Plan, Problem, Program } from '../../api/models';
import { Icon } from '../../lib/icons';
import { durText, eachStmt, findOutput, num, plural, problemText, withUnit, type SeqOutput } from '../../lib/sequences';
import { alsoAtEnd, trailingSets } from './Blocks';
import type { EdCtx } from './pickers';
import { Timeline, TimelineLegend } from './Timeline';

export type SideTab = 'check' | 'time' | 'end';

interface Props {
  tab: SideTab;
  setTab: (t: SideTab) => void;
  problems: Problem[];
  plan: Plan | null;
  program: Program | null;
  outs: SeqOutput[];
  ctx: EdCtx | null;
  onShow: (p: Problem) => void;
}

export function SidePanel(props: Props) {
  const { tab, setTab, problems } = props;
  const e = problems.filter((p) => p.severity === 'error').length;
  const w = problems.length - e;
  return (
    <aside className="panel sq-sidep">
      <div className="ph" style={{ padding: '10px 12px' }}>
        <div className="seg sm ic" role="tablist" aria-label="Side panel">
          <button role="tab" aria-selected={tab === 'check'} className={tab === 'check' ? 'on' : ''} onClick={() => setTab('check')}>
            Check
            {e ? (
              <span className="pill crit" style={{ padding: '0 7px' }}>
                {e}
              </span>
            ) : w ? (
              <span className="pill warn" style={{ padding: '0 7px' }}>
                {w}
              </span>
            ) : null}
          </button>
          <button role="tab" aria-selected={tab === 'time'} className={tab === 'time' ? 'on' : ''} onClick={() => setTab('time')}>
            Timeline
          </button>
          <button role="tab" aria-selected={tab === 'end'} className={tab === 'end' ? 'on' : ''} onClick={() => setTab('end')}>
            At the end
          </button>
        </div>
      </div>
      <div className="sq-sb pb">{tab === 'check' ? <Check {...props} /> : tab === 'time' ? <TimeTab {...props} /> : <EndTab {...props} />}</div>
    </aside>
  );
}

/** The summary tiles: length, captures, results tables. */
export function PlanSummary({ plan }: { plan: Plan }) {
  const tables = Object.keys(plan.captures);
  const caps = Object.values(plan.captures).reduce((a, b) => a + b, 0);
  return (
    <div className="sq-summary">
      <div>
        <small>Takes about</small>
        <b>{durText(plan.duration_s)}</b>
      </div>
      <div>
        <small>Captures</small>
        <b>{caps}</b>
      </div>
      <div>
        <small>Results</small>
        <b style={{ fontSize: 18 }}>{tables.length ? tables.join(', ') : '–'}</b>
      </div>
    </div>
  );
}

function Check({ problems, plan, program, outs, onShow }: Props) {
  const errs = problems.filter((p) => p.severity === 'error');
  const ok = (t: string, sub?: string) => (
    <div className="it ok" key={t}>
      <Icon name="check" />
      <div>
        {t}
        {sub ? <small>{sub}</small> : null}
      </div>
      <span />
    </div>
  );
  const used = plan?.outputs ?? [];
  const limits = used
    .map((k) => {
      const vs = (plan?.spans[k] ?? []).flatMap((s) => [s.from, s.to]).filter((v): v is number => v !== null && Number.isFinite(v));
      const o = findOutput(outs, k);
      if (!vs.length || !o || o.kind === 'switch' || o.kind === 'light') return null;
      const allowed = o.min !== null && o.max !== null ? ` (allowed ${num(o.min)} to ${num(o.max)})` : '';
      return `${k} ${num(Math.min(...vs))} to ${withUnit(num(Math.max(...vs)), o.unit)}${allowed}`;
    })
    .filter(Boolean)
    .join(' · ');
  const nodes = [...new Map(used.map((k) => findOutput(outs, k)).filter((o): o is SeqOutput => !!o?.nodeName).map((o) => [o.nodeName, o.online])).entries()];
  let steady = false;
  if (program) eachStmt(program.body, (s) => (steady ||= s.t === 'wait' && s.kind === 'steady' && s.max == null));
  return (
    <div className="sq-chk">
      {problems.map((p, i) => (
        <div key={i} className={`it ${p.severity === 'error' ? 'e' : 'w'}`}>
          <Icon name={p.severity === 'error' ? 'err' : 'warn'} />
          <div>
            {problemText(p)}
            <small>
              {p.line ? `Line ${p.line}` : ''}
              {p.syntax ? " · the blocks can't show this line" : ''}
            </small>
          </div>
          {p.line || p.id ? (
            <button className="btn sm" onClick={() => onShow(p)}>
              Show
            </button>
          ) : (
            <span />
          )}
        </div>
      ))}
      {!errs.length && program ? (
        <>
          {ok('Names', used.length ? `${used.join(', ')} ${used.length === 1 ? 'is' : 'are'} known` : undefined)}
          {ok('Units match')}
          {ok('Limits', limits || undefined)}
          {ok('Every wait and loop has a limit', steady ? '“wait until steady” stops after 2 min unless it says otherwise' : undefined)}
          {nodes.length ? ok('Nodes', nodes.map(([n, on]) => `${n} ${on ? 'online' : 'offline'}`).join(' · ')) : null}
        </>
      ) : errs.length ? (
        <div className="muted" style={{ fontSize: 14 }}>
          Names, units, limits, waits and loops are checked as you change the program. {plural(errs.length, 'problem')} to fix before it can run.
        </div>
      ) : null}
      {plan ? (
        <div style={{ marginTop: 6 }}>
          <PlanSummary plan={plan} />
        </div>
      ) : null}
      {!program ? (
        <div className="note warn" style={{ fontSize: 14 }}>
          The code cannot be read as a program yet, so there are no blocks or timeline for it. Fix the lines marked in Code.
        </div>
      ) : null}
    </div>
  );
}

function TimeTab({ plan, outs }: Props) {
  if (!plan) return <p className="muted">No timeline yet: the code cannot be read as a program.</p>;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
        <b style={{ fontSize: 20 }}>About {durText(plan.duration_s)}</b>
        {plan.estimated ? (
          <span className="muted" style={{ fontSize: 14 }}>
            if every wait goes as estimated
          </span>
        ) : null}
      </div>
      <Timeline plan={plan} outs={outs} />
      <TimelineLegend plan={plan} />
      <p className="muted" style={{ margin: 0, fontSize: 14 }}>
        Estimated with a model of the tunnel. A ramp finishes before the next block starts.
      </p>
    </div>
  );
}

function EndTab({ plan, program, outs, ctx }: Props) {
  if (!program) return <p className="muted">Fix the code first: it cannot be read as a program yet.</p>;
  const endSets = new Map(program.at_end.flatMap((s) => (s.t === 'set' ? [[s.out, s] as const] : [])));
  const tail = new Map(trailingSets(program).map((s) => [s.out, s]));
  const motors = (plan?.outputs ?? []).filter((k) => findOutput(outs, k)?.kind === 'motor');
  const used = (plan?.outputs ?? []).filter((k) => k !== 'airspeed' && k !== 'fan' && !motors.includes(k));
  const last = (k: string) => {
    const ss = plan?.spans[k] ?? [];
    const v = ss.length ? (ss[ss.length - 1].to ?? ss[ss.length - 1].from) : null;
    const o = findOutput(outs, k);
    if (v === null) return '…';
    if (o?.kind === 'switch') return v >= 0.5 ? 'on' : 'off';
    return withUnit(num(v), o?.unit);
  };
  return (
    <>
      <p style={{ margin: '0 0 10px' }}>
        What the outputs do when the sequence is over. The fan always turns off and a motor goes to 0 %; everything else stays as it is, unless the
        sequence sets it under <b>At the end</b>.
      </p>
      <div className="tw">
        <table className="t sq-endt">
          <thead>
            <tr>
              <th>Output</th>
              <th>When it finishes</th>
              <th>After STOP or a problem</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>
                Fan
                <br />
                <small className="muted" style={{ fontWeight: 500 }}>
                  always
                </small>
              </td>
              <td>off</td>
              <td>off</td>
            </tr>
            {motors.map((k) => (
              <tr key={k}>
                <td>
                  {k}
                  <br />
                  <small className="muted" style={{ fontWeight: 500 }}>
                    always (motor)
                  </small>
                </td>
                <td>0 %</td>
                <td>0 %</td>
              </tr>
            ))}
            {used.map((k) => {
              const e = endSets.get(k);
              const t = tail.get(k);
              return (
                <tr key={k}>
                  <td>{k}</td>
                  {e ? (
                    <>
                      <td>{e.value} (At the end)</td>
                      <td>{e.value}</td>
                    </>
                  ) : (
                    <>
                      <td>{t ? `${t.value}${t.line ? ` (line ${t.line})` : ''}` : `stays at ${last(k)}`}</td>
                      <td>
                        {t && ctx ? (
                          <>
                            <span style={{ color: 'var(--warn)' }}>stays as it is</span>{' '}
                            <button className="btn sm" onClick={() => alsoAtEnd(ctx, t.id)}>
                              Also after STOP
                            </button>
                          </>
                        ) : (
                          'stays as it is'
                        )}
                      </td>
                    </>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
