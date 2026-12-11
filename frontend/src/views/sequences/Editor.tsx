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
import { HelpButton } from '../../ui/HelpButton';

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
  const [save, setSave] = useState<{ state: SaveState; err: string }>({ state: 'saved', err: '' });
  const [hist, setHist] = useState<{ list: string[]; pos: number }>({ list: [], pos: 0 });
  const reqN = useRef(0);
  /** the newest check's answer, handled (Run waits for it: a block edit's code is saved from it) */
  const lastCheck = useRef<Promise<void>>(Promise.resolve());
  const resRef = useRef<CheckResult | null>(null);
  resRef.current = res;
  const [starting, setStarting] = useState(false);
  const typing = useRef<number | undefined>(undefined);
  /** code typed but not yet checked (the 250 ms after a key) */
  const typed = useRef<string | null>(null);
  // The blocks show the tree of the code checked last. While newer code waits for its check (or
  // the check failed), they wait too: an edit from the old tree would undo the typing.
  const [stale, setStale] = useState(false);
  // A block edit lives in the tree until the server's check answers with its code. Meanwhile
  // (and when that check failed, until it is sent again) the code, Undo and Redo show and change
  // the older program, so they wait: nothing may replace the edit.
  const [blockWait, setBlockWait] = useState(false);
  const progRef = useRef<Program | null>(null);
  progRef.current = res?.program ?? null;

  useEffect(() => {
    lastView = view;
  }, [view]);
  const setView = (v: 'blocks' | 'code') => {
    setViewState(v);
    if (v === 'blocks' && typed.current !== null) {
      pushHist(typed.current);
      checkTyped();
    }
  };

  // ---------------------------------------------------------------- saving
  const [saver] = useState(() => new Saver(id, (state, err = '') => setSave({ state, err })));
  const flush = () => saver.flush();
  const queueSave = (c: string) => saver.queue(c);
  // leaving the editor (or the page) saves what is still waiting
  useEffect(() => {
    const out = () => void saver.flush();
    window.addEventListener('pagehide', out);
    return () => {
      window.removeEventListener('pagehide', out);
      out();
    };
  }, [saver]);

  const pushHist = (c: string) => setHist((h) => histWith(h, c));
  /** Checks code, or a changed tree. Only the newest request's answer counts: typing or another
      edit meanwhile makes an older one void. */
  const failed = useRef<{ body: { code: string } | { program: Program }; fromBlocks: boolean } | null>(null);
  const check = (body: { code: string } | { program: Program }, fromBlocks: boolean) => {
    const n = ++reqN.current;
    if (!fromBlocks) setStale(true);
    else setBlockWait(true);
    const answer = checkSequence(body).then(
      (r) => {
        if (n !== reqN.current) return;
        failed.current = null;
        setCheckErr('');
        setStale(false);
        setBlockWait(false);
        // Run reads it right after this answer, before the next render
        resRef.current = r;
        setRes(r);
        if (fromBlocks) {
          setCode(r.code);
          pushHist(r.code);
          queueSave(r.code);
        }
      },
      (e: unknown) => {
        if (n !== reqN.current) return;
        // kept to be sent again as it was: a block edit lives only in the tree sent
        failed.current = { body, fromBlocks };
        setCheckErr(errorMessage(e));
        setStale(true);
      },
    );
    lastCheck.current = answer;
  };
  /** The code typed in the last 250 ms: checked now (before Undo, a switch to Blocks). */
  const checkTyped = (): string | null => {
    window.clearTimeout(typing.current);
    const c = typed.current;
    typed.current = null;
    if (c !== null) check({ code: c }, false);
    return c;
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
      saver.init(s.name, s.code);
      setHist({ list: [s.code], pos: 0 });
      checkRef.current({ code: s.code }, false);
    }, fail);
    return () => {
      live = false;
    };
  }, [id, saver]);

  // ---------------------------------------------------------------- history
  const jump = (d: -1 | 1) =>
    guard(() => {
      // what was typed just now is a step of its own, so Undo goes back to before it
      window.clearTimeout(typing.current);
      const h = typed.current !== null ? histWith(hist, typed.current) : hist;
      typed.current = null;
      const pos = h.pos + d;
      if (pos < 0 || pos >= h.list.length) {
        setHist(h);
        return;
      }
      const c = h.list[pos];
      setHist({ ...h, pos });
      setCode(c);
      queueSave(c);
      check({ code: c }, false);
      if (d < 0) toast('Undone');
    });

  // ---------------------------------------------------------------- changing
  // While this sequence runs it is read only: the server refuses to save it, and the running
  // view must show the program that runs.
  const runningThis = running?.id === id;
  const runningRef = useRef(runningThis);
  runningRef.current = runningThis;
  // what was waiting to be saved when it started is saved once it has ended
  useEffect(() => {
    if (!runningThis) void saver.flush();
  }, [runningThis, saver]);
  const guard = (fn: () => void) => {
    if (runningRef.current) toast('This sequence is running. Stop it to change it.', 'err');
    else if (isAdmin()) fn();
    else requireAdmin(fn, WHY);
  };
  /** Run: after the newest check (and so a block edit's code) and its save. */
  const run = async () => {
    setStarting(true);
    try {
      if (typed.current !== null) checkTyped();
      await lastCheck.current;
      if (failed.current) {
        toast('The check did not answer: tap Check again first.', 'err');
        return;
      }
      if (!(await flush())) return;
      const r = resRef.current;
      if (!r || r.problems.some((p) => p.severity === 'error')) {
        toast('Fix the problems first: see Check.', 'err');
        return;
      }
      startSequence(
        id,
        r.problems.filter((p) => p.severity === 'warning'),
      );
    } finally {
      setStarting(false);
    }
  };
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
    res && !stale && !runningThis && !res.problems.some((p) => p.syntax)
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
    queueSave(c);
    // an answer still on its way, or a failed check waiting to be sent again, is for older code now
    reqN.current++;
    failed.current = null;
    setStale(true);
    typed.current = c;
    window.clearTimeout(typing.current);
    typing.current = window.setTimeout(() => {
      pushHist(c);
      checkTyped();
    }, 250);
  };
  /** The name changes only once the server has taken it (it must be unique). */
  const rename = () =>
    guard(() =>
      promptText('Rename the sequence', 'Name', name, (v) => void saver.rename(v).then((ok) => ok && setName(v))),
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
          <HelpButton topic="sequences/first-sequence#editor" about="the sequence editor" />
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
            disabled={!res || !!errs.length || busy || starting}
            title={runningThis ? 'It is running' : busy ? 'Another sequence is running' : errs.length ? 'Fix the problems first' : undefined}
            onClick={() => void run()}
          >
            <Icon name="play" />
            {starting ? 'Checking…' : 'Run'}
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
          <button className="iconbtn" aria-label="Undo" title="Undo" disabled={hist.pos <= 0 || runningThis || blockWait} onClick={() => jump(-1)}>
            <Icon name="undo" />
          </button>
          <button className="iconbtn" aria-label="Redo" title="Redo" disabled={hist.pos >= hist.list.length - 1 || runningThis || blockWait} onClick={() => jump(1)}>
            <Icon name="redo" />
          </button>
          <span className="sp" style={{ flex: 1 }} />
          <span className={`sq-saved ${save.state === 'error' ? 'err' : ''}`}>
            {runningThis ? 'Read only while it runs' : !admin ? 'Changing it needs the admin PIN' : save.state === 'saving' ? 'Saving…' : save.state === 'error' ? 'Not saved yet' : 'Changes are saved as you go'}
          </span>
        </div>
      </div>
      {runningThis ? (
        <div className="note sq-note-row" role="status">
          <span>
            <b>This sequence is running.</b> You can look at it here; stop it to change it.
          </span>
          <a className="btn sm" href={`#sequences?run=${id}`}>
            Open the running view
          </a>
        </div>
      ) : null}
      {save.state === 'error' ? (
        <div className="note crit sq-note-row" role="alert">
          <span>
            <b>Your last changes are not saved yet.</b> {save.err}
          </span>
          <button className="btn sm" onClick={() => void flush()}>
            Try again
          </button>
        </div>
      ) : null}
      {checkErr ? (
        <div className="note crit sq-note-row" role="alert">
          <span>
            <b>The check did not answer:</b> {checkErr} The blocks wait until the code has been checked.
          </span>
          <button className="btn sm" onClick={() => (failed.current ? check(failed.current.body, failed.current.fromBlocks) : check({ code }, false))}>
            Check again
          </button>
        </div>
      ) : null}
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
              {blockWait && !checkErr ? (
                <div className="sq-checking muted" role="status">
                  <span className="spin" /> Checking the change made in Blocks: the code follows in a moment.
                </div>
              ) : null}
              <CodeEdit
                code={code}
                problems={problems}
                names={names}
                onChange={onCode}
                locked={!admin || runningThis || blockWait}
                unlock={() => (blockWait ? toast(checkErr ? 'Tap Check again first: the change made in Blocks has not been checked yet.' : 'One moment: the change made in Blocks is being checked.', 'err') : guard(() => undefined))}
                goto={goto}
              />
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
                <span className="faint" style={{ fontSize: 14, display: runningThis ? 'none' : 'inline-flex', alignItems: 'center', gap: 4 }}>
                  Tap a part to change it · drag
                  <span style={{ display: 'inline-flex', width: 14, height: 14 }}>
                    <Icon name="grip" />
                  </span>
                  to move
                </span>
              </div>
              {stale && !checkErr ? (
                <div className="sq-checking muted" role="status">
                  <span className="spin" /> Checking the code…
                </div>
              ) : null}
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

/** The history with one more step (none when it is the same code). */
function histWith(h: { list: string[]; pos: number }, c: string): { list: string[]; pos: number } {
  if (h.list[h.pos] === c) return h;
  const list = [...h.list.slice(0, h.pos + 1), c].slice(-200);
  return { list, pos: list.length - 1 };
}

/** Saves the sequence a moment after the last change, and at once when asked (before Run, when
    leaving). One save at a time, in order, so an older one never overwrites newer code; flush()
    resolves once everything typed so far is stored. Asks for the PIN again when the unlock ran
    out meanwhile. */
class Saver {
  private name = '';
  private code = '';
  private dirty = false;
  private ok = true;
  private timer: number | undefined;
  private chain: Promise<boolean> = Promise.resolve(true);
  private readonly id: number;
  private readonly onState: (s: SaveState, err?: string) => void;
  constructor(id: number, onState: (s: SaveState, err?: string) => void) {
    this.id = id;
    this.onState = onState;
  }
  /** The sequence as stored. */
  init(name: string, code: string): void {
    this.name = name;
    this.code = code;
  }
  queue(code: string): void {
    this.code = code;
    this.dirty = true;
    this.onState('saving');
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.flush(), 700);
  }
  cancel(): void {
    window.clearTimeout(this.timer);
    this.dirty = false;
  }
  flush(): Promise<boolean> {
    window.clearTimeout(this.timer);
    this.chain = this.chain.then(() => this.send());
    return this.chain;
  }
  /** A new name, with the code as it is now; false (and why) when the server refuses it. */
  rename(name: string): Promise<boolean> {
    window.clearTimeout(this.timer);
    this.chain = this.chain.then(async () => {
      const code = this.code;
      try {
        await api.put('/api/sequences/{seq_id}', { path: { seq_id: this.id }, body: { name, code } });
        this.name = name;
        if (this.code === code) this.dirty = false;
        this.done();
        return true;
      } catch (e) {
        fail(e);
        return false;
      }
    });
    return this.chain;
  }
  private done(): void {
    this.ok = true;
    if (!this.dirty) this.onState('saved');
    else this.timer = window.setTimeout(() => void this.flush(), 700);
  }
  private async send(): Promise<boolean> {
    if (!this.dirty) return this.ok;
    this.dirty = false;
    const body = { name: this.name, code: this.code };
    try {
      await api.put('/api/sequences/{seq_id}', { path: { seq_id: this.id }, body });
      this.done();
      return true;
    } catch (e) {
      if (this.code === body.code) this.dirty = true;
      this.ok = false;
      if (e instanceof ApiError && e.code === 'admin_required') {
        setLive({ adminUntil: 0 });
        requireAdmin(() => void this.flush(), 'The admin unlock ran out. Unlock to save your changes.');
      }
      // also as a toast: the note at the top may be scrolled away (phones, the kiosk). Refused
      // because it runs: saved once it has ended (the note at the top says why)
      if (!(e instanceof ApiError && (e.code === 'admin_required' || e.code === 'running'))) toast(`Not saved: ${errorMessage(e)} Your changes are kept here; the editor tries again with the next change.`, 'err');
      this.onState('error', errorMessage(e));
      return false;
    }
  }
}

function tablesOf(p: Program): string[] {
  const t = new Set<string>();
  eachStmt(p.body, (s) => s.t === 'capture' && t.add(s.table));
  return [...t];
}
