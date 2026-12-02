/* Sequences screen (mockup WT.views.sequences): programs, profile preview, editor,
   run / pause / stop. Optional module (D32). */
import { useEffect, useRef, useState } from 'react';
import { api, errorMessage } from '../api/client';
import type { Sequence, SequenceStatus, SequenceStep } from '../api/models';
import { cssVar, dur, fmt, vconv, vunit } from '../lib/format';
import { useLoad } from '../lib/hooks';
import { pauseProgram, stepText, stopProgram } from '../lib/program';
import { Icon } from '../lib/icons';
import { useLive } from '../store/live';
import { confirmDialog, keypad } from '../ui/dialogs';
import { toast } from '../ui/overlay-store';

const fail = (e: unknown) => toast(errorMessage(e), 'err');
const seqDur = (s: { steps: SequenceStep[] }) => s.steps.reduce((a, b) => a + b.dur, 0);

type Draft = Omit<Sequence, 'id'> & { id: number | null };

/** An open editor outlives the screen: going to another screen (or Back) and returning
    brings the draft back, as a mail app keeps a draft. */
let kept: { selId: number | null; edit: Draft | null; base: string } = { selId: null, edit: null, base: '' };

export function SequencesView() {
  const [data, reload] = useLoad(() => api.get('/api/sequences'));
  const status = useLive((s) => s.sequence);
  const maxV = useLive((s) => s.control?.max_airspeed ?? 30);
  const [selId, setSelId] = useState<number | null>(() => kept.selId);
  const [edit, setEdit] = useState<Draft | null>(() => kept.edit);
  // the program as it was when editing started, to tell whether the draft has changes
  const [base, setBase] = useState(() => kept.base);
  useEffect(() => {
    kept = { selId, edit, base };
  }, [selId, edit, base]);
  const startEdit = (d: Draft) => {
    setEdit(d);
    setBase(JSON.stringify(d));
  };
  /** Leave the editor: asks first when the draft has changes. */
  const leaveEdit = (then: () => void) => {
    if (!edit || JSON.stringify(edit) === base) then();
    else
      confirmDialog(
        'Discard changes?',
        edit.id === null ? 'The new program has not been saved.' : `Your changes to “${edit.name}” have not been saved.`,
        'Discard',
        then,
        'danger',
      );
  };
  const seqs = data?.sequences ?? [];
  const sel = seqs.find((s) => s.id === selId) ?? seqs[0] ?? null;

  // reload the list when a program ends
  const lastActive = useRef<number | null>(null);
  useEffect(() => {
    const id = status?.id ?? null;
    if (lastActive.current !== null && id === null) reload();
    lastActive.current = id;
  }, [status?.id, reload]);

  const shown: Draft | Sequence | null = edit ?? sel;
  const act = !edit && sel && status && status.id === sel.id ? status : null;

  const save = async () => {
    if (!edit) return;
    try {
      const body = { name: edit.name, end: edit.end, steps: edit.steps as unknown as Record<string, unknown>[] };
      const r = edit.id === null ? await api.post('/api/sequences', { body }) : await api.put('/api/sequences/{seq_id}', { path: { seq_id: edit.id }, body });
      setEdit(null);
      setSelId(r.id);
      reload();
      toast('Program saved');
    } catch (e) {
      fail(e);
    }
  };

  return (
    <div className="page">
      <div className="page-h">
        <div>
          <h1>Sequences</h1>
          <p>Optional speed programs that run the airspeed controller for you and save a run. For most lab work, set the airspeed by hand on the Tunnel screen.</p>
        </div>
      </div>
      <div className="cols">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <section className="panel">
            <div className="ph">
              <h2>Programs</h2>
              <span className="sp" />
              <button className="btn sm" onClick={() => leaveEdit(() => startEdit({ id: null, name: 'New program', end: 'stop', steps: [{ type: 'hold', v: 10, dur: 30 }] }))}>
                <Icon name="plus" />
                New
              </button>
            </div>
            <div className="tw">
              <table className="t">
                <thead>
                  <tr>
                    <th>Program</th>
                    <th className="r">Steps</th>
                    <th className="r">Length</th>
                    <th className="r">At the end</th>
                  </tr>
                </thead>
                <tbody>
                  {seqs.map((s) => (
                    <tr
                      key={s.id}
                      className={!edit && sel?.id === s.id ? 'sel' : ''}
                      style={{ cursor: 'pointer' }}
                      onClick={() =>
                        leaveEdit(() => {
                          setSelId(s.id);
                          setEdit(null);
                        })
                      }
                    >
                      <td>
                        <b>{s.name}</b>
                        {status?.id === s.id ? (
                          <>
                            {' '}
                            <span className="pill acc">{status.paused ? 'paused' : 'running'}</span>
                          </>
                        ) : null}
                      </td>
                      <td className="r num">{s.steps.length}</td>
                      <td className="r num">{dur(seqDur(s))}</td>
                      <td className="r">{s.end === 'stop' ? 'Stop fan' : 'Keep last speed'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
          <section className="panel">
            <div className="ph">
              <h2>Test matrix</h2>
              <span className="sp" />
              <span className="pill">planned</span>
            </div>
            <div className="pb">
              <p style={{ margin: 0 }}>
                Airspeed × angle-of-attack grid: at each point the tunnel settles, averages for a set time and stores one result row, so a polar can be read off
                directly. Automatic AoA needs an AoA actuator node; until then the operator sets the angle by hand when prompted.
              </p>
            </div>
          </section>
        </div>
        <section className="panel">
          {shown ? (
            <>
              <div className="ph">
                <h2>{edit ? (edit.id === null ? 'New program' : 'Edit program') : shown.name}</h2>
                <span className="sp" />
                {!edit && sel ? (
                  <button className="btn sm" onClick={() => startEdit(JSON.parse(JSON.stringify(sel)) as Draft)}>
                    <Icon name="edit" />
                    Edit
                  </button>
                ) : null}
              </div>
              <div className="pb" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                {edit ? (
                  <div className="field">
                    <label className="label" htmlFor="seq-name">
                      Name
                    </label>
                    <input id="seq-name" value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} />
                  </div>
                ) : null}
                <Profile steps={shown.steps} status={act} />
                <div className="steplist">
                  {shown.steps.map((st, i) => (
                    <div key={i} className={`st ${act && act.index === i ? "cur" : ""} ${edit ? "ed" : ""}`}>
                      <span className="num muted">{i + 1}</span>
                      {edit ? (
                        <StepEditor
                          st={st}
                          maxV={maxV}
                          onChange={(n) => setEdit({ ...edit, steps: edit.steps.map((x, j) => (j === i ? n : x)) })}
                          onDelete={() => setEdit({ ...edit, steps: edit.steps.filter((_, j) => j !== i) })}
                        />
                      ) : (
                        <>
                          <span>{st.type === 'hold' ? 'Hold' : 'Ramp'}</span>
                          <span>{stepText(st)}</span>
                          <span className="num muted">
                            {act && act.index === i ? `${fmt(act.t_in, 0)} / ` : ''}
                            {st.dur} s
                          </span>
                        </>
                      )}
                    </div>
                  ))}
                </div>
                {edit ? (
                  <>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <button className="btn" onClick={() => setEdit({ ...edit, steps: [...edit.steps, { type: 'hold', v: 10, dur: 30 }] })}>
                        <Icon name="plus" />
                        Hold step
                      </button>
                      <button className="btn" onClick={() => setEdit({ ...edit, steps: [...edit.steps, { type: 'ramp', from: 0, to: 10, dur: 30 }] })}>
                        <Icon name="plus" />
                        Ramp step
                      </button>
                      <span style={{ flex: 1 }} />
                      <div className="seg sm">
                        <button className={edit.end === 'stop' ? 'on' : ''} onClick={() => setEdit({ ...edit, end: 'stop' })}>
                          Then stop fan
                        </button>
                        <button className={edit.end === 'hold' ? 'on' : ''} onClick={() => setEdit({ ...edit, end: 'hold' })}>
                          Then keep speed
                        </button>
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                      {edit.id !== null ? (
                        <button
                          className="btn danger"
                          onClick={() =>
                            confirmDialog('Delete program', `Deletes “${edit.name}”. Recorded runs stay.`, 'Delete', () =>
                              void api.delete('/api/sequences/{seq_id}', { path: { seq_id: edit.id! } }).then(() => {
                                setEdit(null);
                                setSelId(null);
                                reload();
                              }, fail),
                            'danger')
                          }
                        >
                          Delete
                        </button>
                      ) : null}
                      <span style={{ flex: 1 }} />
                      <button className="btn" onClick={() => leaveEdit(() => setEdit(null))}>
                        Cancel
                      </button>
                      <button className="btn pri" disabled={!edit.steps.length || !edit.name.trim()} onClick={() => void save()}>
                        Save program
                      </button>
                    </div>
                  </>
                ) : (
                  <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                    {act ? (
                      <>
                        <button className="btn lg" onClick={() => pauseProgram(!act.paused)}>
                          <Icon name={act.paused ? 'play' : 'pause'} />
                          {act.paused ? 'Resume' : 'Pause'}
                        </button>
                        <button className="btn lg danger" onClick={stopProgram}>
                          <Icon name="stop" />
                          Stop program
                        </button>
                      </>
                    ) : (
                      <button
                        className="btn go lg"
                        disabled={!!status || !sel}
                        onClick={() =>
                          sel && void api.post('/api/sequences/{seq_id}/start', { path: { seq_id: sel.id } }).then(() => toast('Program started'), fail)
                        }
                      >
                        <Icon name="play" />
                        Run program
                      </button>
                    )}
                    <span className="muted" style={{ alignSelf: 'center', fontSize: 14 }}>
                      {dur(seqDur(shown))} · starts airspeed control and saves a run
                    </span>
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="pb muted">No programs yet. Tap New to make one.</div>
          )}
        </section>
      </div>
    </div>
  );
}

function StepEditor({ st, maxV, onChange, onDelete }: { st: SequenceStep; maxV: number; onChange: (s: SequenceStep) => void; onDelete: () => void }) {
  const speed = (f: 'v' | 'from' | 'to', cur: number) =>
    keypad({
      title: 'Airspeed',
      speed: true,
      value: cur,
      min: 0,
      max: maxV,
      dig: 1,
      onOk: (v) => onChange({ ...st, [f]: Math.round(v * 100) / 100 } as SequenceStep),
    });
  return (
    <>
      <div className="seg sm">
        <button
          className={st.type === 'hold' ? 'on' : ''}
          onClick={() => st.type !== 'hold' && onChange({ type: 'hold', v: st.to, dur: st.dur })}
        >
          Hold
        </button>
        <button
          className={st.type === 'ramp' ? 'on' : ''}
          onClick={() => st.type !== 'ramp' && onChange({ type: 'ramp', from: st.v, to: st.v, dur: st.dur })}
        >
          Ramp
        </button>
      </div>
      <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        {st.type === 'hold' ? (
          <button className="btn sm" onClick={() => speed('v', st.v)}>
            {fmt(vconv(st.v), 1)} {vunit()}
          </button>
        ) : (
          <>
            <button className="btn sm" onClick={() => speed('from', st.from)}>
              {fmt(vconv(st.from), 1)}
            </button>
            →
            <button className="btn sm" onClick={() => speed('to', st.to)}>
              {fmt(vconv(st.to), 1)} {vunit()}
            </button>
          </>
        )}
        <button
          className="btn sm"
          onClick={() => keypad({ title: 'Step length', unit: 's', value: st.dur, min: 1, max: 3600, dig: 0, onOk: (v) => onChange({ ...st, dur: Math.round(v) }) })}
        >
          {st.dur} s
        </button>
      </span>
      <button className="iconbtn" aria-label="Remove step" onClick={onDelete}>
        <Icon name="x" />
      </button>
    </>
  );
}

function Profile({ steps, status }: { steps: SequenceStep[]; status: SequenceStatus | null }) {
  const box = useRef<HTMLDivElement>(null);
  const cv = useRef<HTMLCanvasElement>(null);
  const theme = useLive((s) => s.display.theme);
  const vu = useLive((s) => s.display.vunit);
  const maxV = useLive((s) => s.control?.max_airspeed ?? 30);
  useEffect(() => {
    const b = box.current!;
    const c = cv.current!;
    const draw = () => {
      const r = b.getBoundingClientRect();
      const d = window.devicePixelRatio || 1;
      c.width = Math.round(r.width * d);
      c.height = Math.round(r.height * d);
      const ctx = c.getContext('2d')!;
      ctx.setTransform(d, 0, 0, d, 0, 0);
      const w = r.width;
      const hh = r.height;
      ctx.clearRect(0, 0, w, hh);
      const L = 36;
      const B = 20;
      const pw = w - L - 6;
      const ph = hh - B - 6;
      const tot = seqDur({ steps }) || 1;
      const top = vconv(maxV);
      const gs = vunit() === 'km/h' ? 20 : 5;
      ctx.strokeStyle = cssVar('--line-2');
      ctx.fillStyle = cssVar('--muted');
      ctx.font = '12px Barlow, system-ui';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      const Y = (v: number) => 6 + ph - (Math.min(vconv(v), top) / top) * ph;
      for (let v = 0; v <= top + 1e-9; v += gs) {
        const y = 6 + ph - (v / top) * ph;
        ctx.beginPath();
        ctx.moveTo(L, y);
        ctx.lineTo(L + pw, y);
        ctx.stroke();
        ctx.fillText(String(v), L - 6, y);
      }
      const X = (t: number) => L + (t / tot) * pw;
      ctx.strokeStyle = cssVar('--set');
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      let t = 0;
      steps.forEach((st, i) => {
        const a = st.type === 'hold' ? st.v : st.from;
        const bb = st.type === 'hold' ? st.v : st.to;
        if (i) ctx.lineTo(X(t), Y(a));
        else ctx.moveTo(X(t), Y(a));
        t += st.dur;
        ctx.lineTo(X(t), Y(bb));
      });
      ctx.stroke();
      if (status) {
        ctx.strokeStyle = cssVar('--fg');
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(X(status.elapsed), 6);
        ctx.lineTo(X(status.elapsed), 6 + ph);
        ctx.stroke();
      }
      ctx.fillStyle = cssVar('--muted');
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText('0 s', L, 6 + ph + 4);
      ctx.fillText(`${tot} s`, L + pw - 12, 6 + ph + 4);
    };
    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(b);
    return () => ro.disconnect();
    // vu: vunit() and vconv() read the unit setting
  }, [steps, status, theme, maxV, vu]);
  return (
    <div style={{ height: 150, position: 'relative' }} ref={box}>
      <canvas ref={cv} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }} />
    </div>
  );
}
