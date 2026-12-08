/* The sequence editor (Sequences mockup): Blocks | Code, undo and redo, the side panel; changes
   are saved as you go. The server reads and checks the program (POST /api/sequences/check): the
   Code view sends the text, the Blocks view the changed program tree and gets the code back. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, errorMessage } from '../../api/client';
import type { CheckResult, Problem, Program, Sequence, Stmt } from '../../api/models';
import { useAdmin } from '../../lib/hooks';
import { Icon } from '../../lib/icons';
import { checkSequence, eachStmt, findStmt, newId, plural, problemsById, problemText } from '../../lib/sequences';
import { isAdmin, setLive, useLive } from '../../store/live';
import { confirmDialog, promptText, requireAdmin } from '../../ui/dialogs';
import { toast } from '../../ui/overlay-store';
import { Blocks } from './Blocks';
import { CodeEdit } from './CodeView';
import { useChanNames, useSeqOutputs } from './data';
import { popMenu, type EdCtx } from './pickers';
import { SidePanel, type SideTab } from './SidePanel';

const fail = (e: unknown) => toast(errorMessage(e), 'err');
const WHY = 'Changing a sequence needs the admin PIN.';

/** Blocks or Code, as last chosen (on this device). */
let lastView: 'blocks' | 'code' = 'blocks';

type SaveState = 'saved' | 'saving' | 'error';

export const go = (hash: string) => (location.hash = hash);

/** Starts a sequence: asks first when the check has warnings (a node offline …). */
export function startSequence(id: number, warnings: Problem[], then?: () => void): void {
  const start = () =>
    void api.post('/api/sequences/{seq_id}/start', { path: { seq_id: id } }).then(() => {
      toast('Sequence started');
      go(`sequences?run=${id}`);
      then?.();
    }, fail);
  if (!warnings.length) start();
  else
    confirmDialog(
      warnings.length === 1 ? 'Run with a warning?' : `Run with ${warnings.length} warnings?`,
      <>
        {warnings.map((w, i) => (
          <span key={i} style={{ display: 'block' }}>
            {problemText(w)}
          </span>
        ))}
        <span style={{ display: 'block', marginTop: 8 }}>The rest of the sequence runs as planned.</span>
      </>,
      'Run anyway',
      start,
    );
}

export function SeqEditor({ id }: { id: number }) {
  const admin = useAdmin();
  const running = useLive((s) => s.sequence);
  const outs = useSeqOutputs();
  const chans = useChanNames();
  const [seq, setSeq] = useState<Sequence | null>(null);
  const [missing, setMissing] = useState(false);
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [res, setRes] = useState<CheckResult | null>(null);
  const [checkErr, setCheckErr] = useState('');
  const [view, setViewState] = useState(lastView);
  const [tab, setTab] = useState<SideTab>('check');
  const [flash, setFlash] = useState<{ id: string; n: number } | null>(null);
  const [goto, setGoto] = useState<{ line: number; n: number } | null>(null);
  const [saveState, setSaveState] = useState<SaveState>('saved');
  const [hist, setHist] = useState<{ list: string[]; pos: number }>({ list: [], pos: 0 });
  const reqN = useRef(0);
  const typing = useRef<number | undefined>(undefined);
  const progRef = useRef<Program | null>(null);
  progRef.current = res?.program ?? null;

  const setView = (v: 'blocks' | 'code') => {
    lastView = v;
    setViewState(v);
  };

  // ---------------------------------------------------------------- saving
  const nameRef = useRef(name);
  nameRef.current = name;
  const codeRef = useRef(code);
  codeRef.current = code;
  const [saver] = useState(() => new Saver(id, setSaveState));
  const flush = () => saver.flush();
  const queueSave = (p: Partial<{ name: string; code: string }>) => saver.queue({ name: nameRef.current, code: codeRef.current, ...p });
  // leaving the editor (or the page) saves what is still waiting
  useEffect(() => {
    const out = () => void saver.flush();
    window.addEventListener('pagehide', out);
    return () => {
      window.removeEventListener('pagehide', out);
      out();
    };
  }, [saver]);

  const pushHist = (c: string) =>
    setHist((h) => (h.list[h.pos] === c ? h : { list: [...h.list.slice(0, h.pos + 1), c].slice(-200), pos: Math.min(h.pos + 1, 199) }));
  const check = (body: { code: string } | { program: Program }, fromBlocks: boolean) => {
    const n = ++reqN.current;
    checkSequence(body).then(
      (r) => {
        if (n !== reqN.current) return;
        setCheckErr('');
        setRes(r);
        if (fromBlocks) {
          setCode(r.code);
          pushHist(r.code);
          queueSave({ code: r.code });
        }
      },
      (e: unknown) => n === reqN.current && setCheckErr(errorMessage(e)),
    );
  };
  const checkRef = useRef(check);
  checkRef.current = check;


  // ---------------------------------------------------------------- loading
  useEffect(() => {
    let live = true;
    api.get('/api/sequences').then((r) => {
      if (!live) return;
      const s = r.sequences.find((x) => x.id === id);
      if (!s) {
        setMissing(true);
        return;
      }
      setSeq(s);
      setName(s.name);
      setCode(s.code);
      setHist({ list: [s.code], pos: 0 });
      checkRef.current({ code: s.code }, false);
    }, fail);
    return () => {
      live = false;
    };
  }, [id]);

  // ---------------------------------------------------------------- history
  const jump = (d: -1 | 1) => {
    const pos = hist.pos + d;
    if (pos < 0 || pos >= hist.list.length) return;
    guard(() => {
      const c = hist.list[pos];
      setHist({ ...hist, pos });
      setCode(c);
      queueSave({ code: c });
      check({ code: c }, false);
      if (d < 0) toast('Undone');
    });
  };

  // ---------------------------------------------------------------- changing
  const guard = (fn: () => void) => (isAdmin() ? fn() : requireAdmin(fn, WHY));
  const edit = (fn: (p: Program) => string | void | false) =>
    guard(() => {
      const cur = progRef.current;
      if (!cur) return;
      const p = structuredClone(cur);
      const f = fn(p);
      if (f === false) return;
      setRes((r) => (r ? { ...r, program: p } : r));
      if (typeof f === 'string') setFlash({ id: f, n: Date.now() });
      check({ program: p }, true);
    });
  const ctx: EdCtx | null =
    res && !res.problems.some((p) => p.syntax)
    ? {
        program: res.program,
        outs,
        chans,
        tables: tablesOf(res.program),
        edit,
        change: (sid: string, fn: (s: Stmt, p: Program) => void) =>
          edit((p) => {
            const f = findStmt(p, sid);
            if (!f) return false;
            fn(f.s, p);
            return sid;
          }),
      }
    : null;
  const onCode = (c: string) => {
    setCode(c);
    queueSave({ code: c });
    window.clearTimeout(typing.current);
    typing.current = window.setTimeout(() => {
      pushHist(c);
      check({ code: c }, false);
    }, 250);
  };
  const rename = () =>
    guard(() =>
      promptText('Rename the sequence', 'Name', name, (v) => {
        setName(v);
        nameRef.current = v;
        queueSave({ name: v });
        void flush();
      }),
    );
  const remove = () =>
    guard(() =>
      confirmDialog('Delete this sequence?', `Deletes “${name}”. Its results stay, under the sequence's name.`, 'Delete', () => {
        saver.cancel();
        void api.delete('/api/sequences/{seq_id}', { path: { seq_id: id } }).then(() => {
          toast('Sequence deleted');
          go('sequences');
        }, fail);
      }, 'danger'),
    );
  const show = (p: Problem) => {
    if (view === 'blocks' && p.id && res?.program && findStmt(res.program, p.id)) setFlash({ id: p.id, n: Date.now() });
    else if (p.line) {
      setView('code');
      setGoto({ line: p.line, n: Date.now() });
    }
  };

  const problems = useMemo(() => res?.problems ?? [], [res]);
  const errs = problems.filter((p) => p.severity === 'error');
  // lines the server could not read: the tree is incomplete, so the blocks wait for the code
  const unreadable = problems.filter((p) => p.syntax);
  const warns = problems.filter((p) => p.severity === 'warning');
  const names = useMemo(() => ({ outputs: new Set(outs.map((o) => o.name)), channels: new Set(chans.map((c) => c.name)) }), [outs, chans]);

  if (missing)
    return (
      <div className="page">
        <a className="backlink" href="#sequences">
          <Icon name="back" />
          Sequences
        </a>
        <p className="muted">This sequence does not exist (any more).</p>
      </div>
    );
  if (!seq) return <div className="page muted">Loading the sequence…</div>;

  const busy = !!running;
  return (
    <div className="page">
      <div className="sq-edtop">
        <a className="backlink" href="#sequences" aria-label="Back to Sequences">
          <Icon name="back" />
          <span>Sequences</span>
        </a>
        <div className="sq-edh">
          <h1>
            <span>{name}</span>
            <button aria-label="Rename" title="Rename" onClick={rename}>
              <Icon name="edit" />
            </button>
          </h1>
          <span className="sp" />
          {!res ? null : errs.length ? (
            <button className="pill crit sq-stat" title={plural(errs.length, 'problem')} onClick={() => setTab('check')}>
              <Icon name="err" />
              <span className="sq-stat-n">{errs.length}</span>
              <span className="sq-stat-t">{plural(errs.length, 'problem')}</span>
            </button>
          ) : warns.length ? (
            <button className="pill warn sq-stat" title={`Can run · ${plural(warns.length, 'warning')}`} onClick={() => setTab('check')}>
              <Icon name="warn" />
              <span className="sq-stat-n">{warns.length}</span>
              <span className="sq-stat-t">Can run · {plural(warns.length, 'warning')}</span>
            </button>
          ) : (
            <span className="pill ok sq-stat" title="Ready to run">
              <Icon name="check" />
              <span className="sq-stat-t">Ready to run</span>
            </span>
          )}
          <button
            className="btn go"
            disabled={!res || !!errs.length || busy}
            title={busy ? 'Another sequence is running' : errs.length ? 'Fix the problems first' : undefined}
            onClick={() => void flush().then((ok) => ok && startSequence(id, warns))}
          >
            <Icon name="play" />
            Run
          </button>
          <button
            className="iconbtn"
            aria-label="More"
            onClick={(e) =>
              popMenu(e.currentTarget, [
                { icon: 'edit', label: 'Rename', fn: rename },
                { icon: 'trash', label: 'Delete this sequence', crit: true, fn: remove },
              ])
            }
          >
            <Icon name="more" />
          </button>
        </div>
        <div className="sq-edbar">
          <div className="seg ic" role="tablist" aria-label="Editor">
            <button role="tab" aria-selected={view === 'blocks'} className={view === 'blocks' ? 'on' : ''} onClick={() => setView('blocks')}>
              <Icon name="blocks" />
              Blocks
            </button>
            <button role="tab" aria-selected={view === 'code'} className={view === 'code' ? 'on' : ''} onClick={() => setView('code')}>
              <Icon name="code" />
              Code
            </button>
          </div>
          <button className="iconbtn" aria-label="Undo" title="Undo" disabled={hist.pos <= 0} onClick={() => jump(-1)}>
            <Icon name="undo" />
          </button>
          <button className="iconbtn" aria-label="Redo" title="Redo" disabled={hist.pos >= hist.list.length - 1} onClick={() => jump(1)}>
            <Icon name="redo" />
          </button>
          <span className="sp" style={{ flex: 1 }} />
          <span className={`sq-saved ${saveState === 'error' ? 'err' : ''}`}>
            {!admin ? 'Changing it needs the admin PIN' : saveState === 'saving' ? 'Saving…' : saveState === 'error' ? 'Not saved yet' : 'Changes are saved as you go'}
          </span>
        </div>
      </div>
      {checkErr ? <div className="note crit">The check did not answer: {checkErr}</div> : null}
      <div className="sq-cols">
        <section className="panel">
          {view === 'code' ? (
            <>
              <div className="ph">
                <h2>Code</h2>
                <span className="sp" />
                <span className="faint" style={{ fontSize: 14 }}>
                  MATLAB-like · checked as you type
                </span>
              </div>
              <CodeEdit code={code} problems={problems} names={names} onChange={onCode} locked={!admin} unlock={() => requireAdmin(() => undefined, WHY)} goto={goto} />
            </>
          ) : !res ? (
            <div className="pb muted">Checking…</div>
          ) : unreadable.length ? (
            <div className="sq-nolock">
              <div className="note crit">
                <b>The code has {unreadable.length === 1 ? 'a line' : `${unreadable.length} lines`} the blocks can't show yet.</b> Fix {unreadable.length === 1 ? 'it' : 'them'} in Code, then come
                back: the blocks show the changed program.
              </div>
              <ul>
                {unreadable.map((p, i) => (
                  <li key={i}>
                    {p.line ? `Line ${p.line}: ` : ''}
                    {problemText(p)}
                  </li>
                ))}
              </ul>
              <button className="btn pri" onClick={() => setView('code')}>
                <Icon name="code" />
                Back to Code
              </button>
            </div>
          ) : (
            <>
              <div className="ph">
                <h2>Program</h2>
                <span className="sp" />
                <span className="faint" style={{ fontSize: 14, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  Tap a part to change it · drag
                  <span style={{ display: 'inline-flex', width: 14, height: 14 }}>
                    <Icon name="grip" />
                  </span>
                  to move
                </span>
              </div>
              <Blocks
                program={res.program}
                outs={outs}
                chans={chans}
                used={res.plan?.outputs ?? []}
                problems={problemsById(problems)}
                ctx={ctx}
                newId={newId}
                flash={flash}
              />
            </>
          )}
        </section>
        <SidePanel tab={tab} setTab={setTab} problems={problems} plan={res?.plan ?? null} program={res && !unreadable.length ? res.program : null} outs={outs} ctx={ctx} onShow={show} />
      </div>
    </div>
  );
}

/** Saves the sequence a moment after the last change, and at once when asked (before Run, when
    leaving). Asks for the PIN again when the unlock ran out meanwhile. */
class Saver {
  private pending: { name: string; code: string } | null = null;
  private timer: number | undefined;
  private readonly id: number;
  private readonly onState: (s: SaveState) => void;
  constructor(id: number, onState: (s: SaveState) => void) {
    this.id = id;
    this.onState = onState;
  }
  queue(p: { name: string; code: string }): void {
    this.pending = p;
    this.onState('saving');
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.flush(), 700);
  }
  cancel(): void {
    window.clearTimeout(this.timer);
    this.pending = null;
  }
  async flush(): Promise<boolean> {
    window.clearTimeout(this.timer);
    const p = this.pending;
    if (!p) return true;
    this.pending = null;
    this.onState('saving');
    try {
      await api.put('/api/sequences/{seq_id}', { path: { seq_id: this.id }, body: p });
      if (!this.pending) this.onState('saved');
      return true;
    } catch (e) {
      this.pending = this.pending ?? p;
      if (e instanceof ApiError && e.code === 'admin_required') {
        setLive({ adminUntil: 0 });
        requireAdmin(() => void this.flush(), 'The admin unlock ran out. Unlock to save your changes.');
      } else fail(e);
      this.onState('error');
      return false;
    }
  }
}

function tablesOf(p: Program): string[] {
  const t = new Set<string>();
  eachStmt(p.body, (s) => s.t === 'capture' && t.add(s.table));
  return [...t];
}
