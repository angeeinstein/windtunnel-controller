/* The program as blocks (Sequences mockup): each statement a sentence of tappable parts, loops and
   conditions as C-shaped blocks around theirs, coloured by kind (outputs, waiting, control, data).
   "+" between blocks adds one, ⋯ (or a tap on the grip) opens the block's menu, dragging the grip
   moves it. Read-only (no editor) for the running view, with the current block marked. */
import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import type { ForStmt, IfStmt, Problem, Program, SetStmt, Stmt } from '../../api/models';
import { Icon } from '../../lib/icons';
import {
  canRamp,
  COLOURS,
  findOutput,
  findStmt,
  getList,
  lightOf,
  loopUnit,
  num,
  plural,
  problemText,
  rangeValues,
  withNewIds,
  withUnit,
  type ListRef,
  type SeqOutput,
} from '../../lib/sequences';
import { toast } from '../../ui/overlay-store';
import {
  condShown,
  openAdd,
  pickCond,
  pickDuration,
  pickMax,
  pickMode,
  pickOutput,
  pickRange,
  pickRepeat,
  pickTable,
  pickText,
  pickValue,
  popMenu,
  renameVar,
  textBox,
  type ChanName,
  type EdCtx,
  type MenuItem,
} from './pickers';

const CAT: Record<Stmt['t'], string> = {
  set: 'out',
  wait: 'wait',
  for: 'ctl',
  if: 'ctl',
  while: 'ctl',
  repeat: 'ctl',
  stop: 'stop',
  capture: 'data',
  mark: 'data',
  note: 'note',
};

export interface BlocksProps {
  program: Program;
  outs: SeqOutput[];
  chans: ChanName[];
  /** the outputs the program sets (the plan's), for "At the end" */
  used: string[];
  problems?: Map<string, Problem[]>;
  /** null: read only */
  ctx: EdCtx | null;
  newId?: () => string;
  /** the block running now, and the loop counters to show on the loops */
  cur?: string | null;
  iters?: Record<string, string>;
  flash?: { id: string; n: number } | null;
}

/** Which part of a block a problem is about, from the word it names. */
function badPart(s: Stmt, p: Problem): string {
  const t = (p.token ?? '').replace(/^"|"$/g, '');
  const m = p.message;
  switch (s.t) {
    case 'set':
      if (t === s.out) return 'out';
      if (['over', 'at', 'per', s.rate_unit, s.dur_unit].includes(t)) return 'mode';
      return 'val';
    case 'wait':
      if (t === 'max' || /limit|at most/i.test(m)) return 'max';
      return s.kind === 'time' ? 'dur' : 'cond';
    case 'capture':
      return t && t === s.table ? 'table' : 'dur';
    case 'for':
      return t === s.var ? 'var' : 'range';
    case 'if': {
      const k = s.branches.findIndex((b) => t && b.cond.includes(t));
      return `cond${Math.max(0, k)}`;
    }
    case 'while':
      return t === 'max' || /limit|at most/i.test(m) ? 'max' : 'cond';
    case 'repeat':
      return 'n';
    default:
      return 'text';
  }
}

export function Blocks(props: BlocksProps) {
  const { program, ctx, used } = props;
  const box = useRef<HTMLDivElement>(null);
  useDrag(box, ctx);
  useEffect(() => {
    if (!props.flash) return;
    const el = box.current?.querySelector<HTMLElement>(`.sq-b[data-id="${CSS.escape(props.flash.id)}"]`);
    if (!el) return;
    el.classList.remove('flash');
    void el.offsetWidth; // restart the animation
    el.classList.add('flash');
    el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [props.flash]);
  return (
    <div className="sq-prog" ref={box}>
      <div className="sq-list">
        <List list={program.body} where="root" p={props} />
      </div>
      {ctx ? (
        <div className="sq-addrow">
          <button className="btn" onClick={() => openAdd(ctx, 'root', program.body.length, props.newId!)}>
            <Icon name="plus" />
            Add block
          </button>
        </div>
      ) : null}
      <AtEnd p={props} used={used} />
    </div>
  );
}

function Ins({ where, index, p }: { where: ListRef; index: number; p: BlocksProps }) {
  return (
    <div className="sq-ins" data-drop="ins" data-ref={where} data-i={index}>
      <button aria-label="Add a block here" onClick={() => openAdd(p.ctx!, where, index, p.newId!)}>
        <i>+</i>
      </button>
    </div>
  );
}

function List({ list, where, p }: { list: Stmt[]; where: ListRef; p: BlocksProps }) {
  if (!list.length)
    return p.ctx ? (
      <div className="sq-empty" data-drop="slot" data-ref={where}>
        <button onClick={() => openAdd(p.ctx!, where, 0, p.newId!)}>+ Add a block here</button>
      </div>
    ) : (
      <div className="sq-empty faint" style={{ paddingLeft: 10, fontSize: 14 }}>
        Nothing inside
      </div>
    );
  return (
    <>
      {list.map((s, i) => (
        <BlockAt key={s.id} s={s} i={i} where={where} p={p} />
      ))}
      {p.ctx ? <Ins where={where} index={list.length} p={p} /> : null}
    </>
  );
}

function BlockAt({ s, i, where, p }: { s: Stmt; i: number; where: ListRef; p: BlocksProps }) {
  return (
    <>
      {p.ctx ? <Ins where={where} index={i} p={p} /> : null}
      <Block s={s} p={p} inEnd={where === 'atend'} />
    </>
  );
}

function Block({ s, p, inEnd }: { s: Stmt; p: BlocksProps; inEnd: boolean }) {
  const ro = !p.ctx;
  const probs = p.problems?.get(s.id) ?? [];
  const err = probs.some((x) => x.severity === 'error');
  const isC = s.t === 'for' || s.t === 'while' || s.t === 'repeat' || s.t === 'if';
  const cls = ['sq-b', `k-${CAT[s.t]}`, isC ? 'sq-c' : '', err && !ro ? 'err' : '', p.cur === s.id ? 'cur' : ''].filter(Boolean).join(' ');
  const bad = new Set(probs.filter((x) => x.severity === 'error').map((x) => badPart(s, x)));
  const iter = p.iters?.[s.id];
  return (
    <div className={cls} data-id={s.id}>
      <div className="sq-bh" data-drop={isC ? 'chead' : 'row'} data-id={s.id}>
        {ro ? (
          <span style={{ width: 12, flex: 'none' }} />
        ) : (
          <button
            className="sq-grip"
            data-grip={s.id}
            aria-label="Drag to move, or tap for options"
            onKeyDown={(e) => {
              if (e.key !== 'Enter' && e.key !== ' ') return;
              e.preventDefault();
              openMenu(p, s.id, e.currentTarget);
            }}
          >
            <Icon name="grip" />
          </button>
        )}
        <div className="sq-sent">
          <Sentence s={s} p={p} bad={bad} inEnd={inEnd} />
        </div>
        {iter ? <span className="sq-iter">{iter}</span> : null}
        {ro ? null : (
          <button className="iconbtn sq-bm" aria-label="Block options" onClick={(e) => openMenu(p, s.id, e.currentTarget)}>
            <Icon name="more" />
          </button>
        )}
      </div>
      {s.note && s.t !== 'note' ? <div className="sq-bnote">{s.note}</div> : null}
      {probs.length && !ro ? (
        <div className="sq-bprob">
          {probs.map((x, k) => (
            <span key={k} className={x.severity === 'error' ? '' : 'w'}>
              {problemText(x)}
            </span>
          ))}
        </div>
      ) : null}
      {s.t === 'if' ? <IfInner s={s} p={p} bad={bad} /> : null}
      {s.t === 'for' || s.t === 'while' || s.t === 'repeat' ? (
        <>
          <div className="sq-slot">
            <List list={s.body} where={`${s.id}#0`} p={p} />
          </div>
          <div className="sq-bf" data-drop="cfoot" data-id={s.id}>
            end
          </div>
        </>
      ) : null}
    </div>
  );
}

function IfInner({ s, p, bad }: { s: IfStmt; p: BlocksProps; bad: Set<string> }) {
  return (
    <>
      {s.branches.map((b, i) => (
        <div key={i}>
          {i ? (
            <div className="sq-br" data-drop="branch" data-ref={`${s.id}#${i}`}>
              <div className="sq-sent">
                <span className="sq-kw">else if</span>
                <Tok p={p} on={() => pickCond(p.ctx!, s, i)} cls={`var ${bad.has(`cond${i}`) ? 'bad' : ''}`}>
                  {condShown(b.cond, p.chans)}
                </Tok>
              </div>
            </div>
          ) : null}
          <div className="sq-slot">
            <List list={b.body} where={`${s.id}#${i}`} p={p} />
          </div>
        </div>
      ))}
      {s.else ? (
        <>
          <div className="sq-br" data-drop="branch" data-ref={`${s.id}#e`}>
            <div className="sq-sent">
              <span className="sq-kw">else</span>
            </div>
          </div>
          <div className="sq-slot">
            <List list={s.else} where={`${s.id}#e`} p={p} />
          </div>
        </>
      ) : null}
      <div className="sq-bf" data-drop="cfoot" data-id={s.id}>
        end
      </div>
    </>
  );
}

/** A tappable part of a block (a plain label when read only). */
function Tok({ p, on, cls = '', children, title }: { p: BlocksProps; on: () => void; cls?: string; children: ReactNode; title?: string }) {
  if (!p.ctx) return <span className={`sq-tok ro ${cls}`}>{children}</span>;
  return (
    <button className={`sq-tok ${cls}`} onClick={on} title={title}>
      {children}
      <i className="car" />
    </button>
  );
}

const K = ({ children, sub }: { children: ReactNode; sub?: boolean }) => <span className={`sq-kw ${sub ? 'sub' : ''}`}>{children}</span>;

function setValueShown(s: SetStmt, o: SeqOutput | undefined): { node: ReactNode; cls: string } {
  const v = s.value.trim();
  if (o?.kind === 'switch') return { node: v === '1' ? 'on' : v === '0' ? 'off' : v, cls: '' };
  if (o?.kind === 'light') {
    const l = lightOf(v);
    if (!l) return { node: v, cls: 'var' };
    if (!l.on) return { node: 'off', cls: '' };
    return {
      node: (
        <>
          {l.colour ? <i className="sw" style={{ background: COLOURS[l.colour] }} /> : null}
          {[l.colour, l.level !== null ? `${num(l.level)} %` : null].filter(Boolean).join(', ') || 'on'}
        </>
      ),
      cls: '',
    };
  }
  if (/^-?\d+(\.\d+)?$/.test(v)) return { node: withUnit(num(Number(v)), o?.unit), cls: 'n' };
  return { node: v, cls: 'var' };
}

function Sentence({ s, p, bad, inEnd }: { s: Stmt; p: BlocksProps; bad: Set<string>; inEnd: boolean }) {
  const ctx = p.ctx!;
  const b = (f: string) => (bad.has(f) ? 'bad' : '');
  const dur = (n: number | null | undefined, u: string | null | undefined) => `${num(n)} ${u ?? 's'}`;
  switch (s.t) {
    case 'set': {
      const o = findOutput(p.outs, s.out);
      const v = setValueShown(s, o);
      const mode =
        s.mode === 'over' ? `over ${dur(s.dur, s.dur_unit)}` : s.mode === 'rate' ? `at ${num(s.rate)} ${o?.unit ?? s.rate_unit ?? ''} per s` : 'at once';
      return (
        <>
          <K>set</K>
          <Tok p={p} on={() => pickOutput(ctx, s, inEnd)} cls={b('out')}>
            {s.out}
          </Tok>
          <K>to</K>
          <Tok p={p} on={() => pickValue(ctx, s)} cls={`${v.cls} ${b('val')}`}>
            {v.node}
          </Tok>
          {(canRamp(o) && !inEnd) || s.mode !== 'step' ? (
            <Tok p={p} on={() => pickMode(ctx, s)} cls={`${s.mode === 'step' ? 'def' : ''} ${b('mode')}`}>
              {mode}
            </Tok>
          ) : null}
        </>
      );
    }
    case 'wait':
      if (s.kind === 'time')
        return (
          <>
            <K>wait</K>
            <Tok p={p} on={() => pickDuration(ctx, s)} cls={`n ${b('dur')}`}>
              {dur(s.n, s.unit)}
            </Tok>
          </>
        );
      return (
        <>
          <K>wait until</K>
          <Tok p={p} on={() => pickCond(ctx, s)} cls={`${s.kind === 'steady' ? '' : 'var'} ${b('cond')}`}>
            {s.kind === 'steady' ? 'steady' : condShown(s.cond, p.chans)}
          </Tok>
          <K sub>at most</K>
          <Tok p={p} on={() => pickMax(ctx, s)} cls={`${s.max == null ? (s.kind === 'steady' ? 'def' : 'bad') : 'n'} ${b('max')}`}>
            {s.max != null ? dur(s.max, s.max_unit) : s.kind === 'steady' ? '2 min' : 'no limit'}
          </Tok>
        </>
      );
    case 'capture':
      return (
        <>
          <K>capture</K>
          <Tok p={p} on={() => pickDuration(ctx, s)} cls={`n ${b('dur')}`}>
            {dur(s.n, s.unit)}
          </Tok>
          <K>as</K>
          <Tok p={p} on={() => pickTable(ctx, s)} cls={`txt ${b('table')}`}>
            {s.table}
          </Tok>
        </>
      );
    case 'mark':
    case 'stop':
      return (
        <>
          <K>{s.t === 'mark' ? 'mark' : 'stop with'}</K>
          <Tok p={p} on={() => pickText(ctx, s)} cls={`txt ${b('text')}`}>
            {s.text ? `“${s.text}”` : 'no message'}
          </Tok>
        </>
      );
    case 'note':
      return (
        <>
          <span className="muted" style={{ display: 'inline-flex' }}>
            <Icon name="note" />
          </span>
          <Tok p={p} on={() => pickText(ctx, s)} cls="txt">
            {s.text}
          </Tok>
        </>
      );
    case 'for': {
      const vals = rangeValues(s.range);
      const u = loopUnit(s, p.outs);
      const rt =
        s.range.kind === 'list'
          ? withUnit(s.range.values.map(num).join(', '), u)
          : `${num(s.range.from)} to ${withUnit(num(s.range.to), u)}, step ${num(s.range.step)}`;
      return (
        <>
          <K>for</K>
          <Tok p={p} on={() => renameVar(ctx, s)} cls={`var ${b('var')}`}>
            {s.var}
          </Tok>
          <K>{s.range.kind === 'list' ? 'in' : 'from'}</K>
          <Tok p={p} on={() => pickRange(ctx, s as ForStmt)} cls={`n ${b('range')}`}>
            {rt}
          </Tok>
          <K sub>{plural(vals.length, 'value')}</K>
        </>
      );
    }
    case 'if':
      return (
        <>
          <K>if</K>
          <Tok p={p} on={() => pickCond(ctx, s, 0)} cls={`var ${b('cond0')}`}>
            {condShown(s.branches[0].cond, p.chans)}
          </Tok>
        </>
      );
    case 'while':
      return (
        <>
          <K>while</K>
          <Tok p={p} on={() => pickCond(ctx, s)} cls={`var ${b('cond')}`}>
            {condShown(s.cond, p.chans)}
          </Tok>
          <K sub>at most</K>
          <Tok p={p} on={() => pickMax(ctx, s)} cls={`${s.max == null ? 'bad' : 'n'} ${b('max')}`}>
            {s.max != null ? `${num(s.max)} ${s.max_unit}` : 'no limit'}
          </Tok>
        </>
      );
    case 'repeat':
      return (
        <>
          <K>repeat</K>
          <Tok p={p} on={() => pickRepeat(ctx, s)} cls={`n ${b('n')}`}>
            {String(s.n)}
          </Tok>
          <K>times</K>
        </>
      );
  }
}

// ---------------------------------------------------------------- at the end
/** The "set" blocks the program ends with: they do not run after STOP unless also under At the end. */
export function trailingSets(p: Program): SetStmt[] {
  const out: SetStmt[] = [];
  for (let i = p.body.length - 1; i >= 0; i--) {
    const s = p.body[i];
    if (s.t === 'note') continue;
    if (s.t !== 'set') break;
    out.unshift(s);
  }
  return out;
}

const FAN = ['airspeed', 'fan'];

/** Puts a copy of a "set" block under At the end (replacing one for the same output). */
export function alsoAtEnd(ctx: EdCtx, id: string): void {
  ctx.edit((p) => {
    const f = findStmt(p, id);
    if (!f || f.s.t !== 'set') return false;
    const c = withNewIds(f.s);
    c.mode = 'step';
    c.dur = c.dur_unit = c.rate = c.rate_unit = null;
    c.note = null;
    const i = p.at_end.findIndex((x) => x.t === 'set' && x.out === c.out);
    if (i >= 0) p.at_end.splice(i, 1, c);
    else p.at_end.push(c);
    return c.id;
  });
  toast('Added under At the end: it now also happens after STOP.');
}

function AtEnd({ p, used }: { p: BlocksProps; used: string[] }) {
  const prog = p.program;
  const endOuts = new Set(prog.at_end.flatMap((s) => (s.t === 'set' ? [s.out] : [])));
  // motors go to 0 % at every end, as the fan stops
  const isMotor = (name: string) => findOutput(p.outs, name)?.kind === 'motor';
  const motors = used.filter(isMotor);
  const keep = used.filter((o) => !FAN.includes(o) && !endOuts.has(o) && !isMotor(o));
  const tail = p.ctx ? trailingSets(prog).filter((s) => !endOuts.has(s.out) && !FAN.includes(s.out) && !isMotor(s.out)) : [];
  return (
    <section className="sq-atend">
      <div className="sq-ae-h">
        <b>At the end</b>
        <span>when the sequence finishes, and also after STOP or a problem</span>
      </div>
      <div className="sq-fixed">
        <Icon name="lock" />
        Fan turns off
        <span className="pill">always</span>
      </div>
      {motors.map((m) => (
        <div key={m} className="sq-fixed">
          <Icon name="lock" />
          {m} goes to 0 % (motor)
          <span className="pill">always</span>
        </div>
      ))}
      {prog.at_end.length ? (
        <div className="sq-slot">
          <List list={prog.at_end} where="atend" p={p} />
        </div>
      ) : p.ctx ? (
        <div className="sq-empty sq-ae-add" data-drop="slot" data-ref="atend">
          <button onClick={() => openAdd(p.ctx!, 'atend', 0, p.newId!)}>+ Set an output at the end</button>
        </div>
      ) : null}
      <div className="sq-keep">{keep.length ? `${keep.join(', ')} ${keep.length === 1 ? 'stays as it is' : 'stay as they are'}.` : 'Nothing else changes.'}</div>
      {tail.map((s) => (
        <div key={s.id} className="sq-keep warn">
          “set {s.out} to {s.value}”{s.line ? ` on line ${s.line}` : ''} only runs when the sequence gets there, not after STOP.
          <button className="btn sm" onClick={() => alsoAtEnd(p.ctx!, s.id)}>
            Also do it after STOP
          </button>
        </div>
      ))}
    </section>
  );
}

// ---------------------------------------------------------------- the block menu
function openMenu(p: BlocksProps, id: string, anchor: HTMLElement): void {
  const ctx = p.ctx;
  if (!ctx) return;
  const f = findStmt(p.program, id);
  if (!f) return;
  const { s, list, index, ref } = f;
  const parentId = ref === 'root' || ref === 'atend' ? null : ref.split('#')[0];
  // Moving steps into a loop or condition next to the block, and out of the one it is in at
  // its ends, as Scratch and Shortcuts do: every place is reachable without dragging.
  const move = (d: -1 | 1) =>
    ctx.edit((prog) => {
      const g = findStmt(prog, id)!;
      const j = g.index + d;
      if (j >= 0 && j < g.list.length) {
        const into = stepInto(g.list[j], d);
        g.list.splice(g.index, 1);
        if (into) {
          if (d < 0) into.push(g.s);
          else into.unshift(g.s);
        } else g.list.splice(j, 0, g.s);
        return id;
      }
      if (!parentId) return false;
      // out of the loop or condition it is in, before or after it
      const par = findStmt(prog, parentId)!;
      g.list.splice(g.index, 1);
      par.list.splice(par.index + (d > 0 ? 1 : 0), 0, g.s);
      return id;
    });
  const where = (d: -1 | 1): string => {
    const nb = list[index + d];
    const kind = (x: Stmt) => (x.t === 'if' ? 'condition' : 'loop');
    if (nb) return stepInto(nb, d) ? ` (into the ${kind(nb)} ${d < 0 ? 'above' : 'below'})` : '';
    const par = parentId ? findStmt(p.program, parentId) : null;
    return par ? ` (out of this ${kind(par.s)})` : '';
  };
  const items: (MenuItem | '-')[] = [
    { icon: 'up', label: `Move up${where(-1)}`, disabled: index === 0 && !parentId, fn: () => move(-1) },
    { icon: 'down', label: `Move down${where(1)}`, disabled: index === list.length - 1 && !parentId, fn: () => move(1) },
    {
      icon: 'copy',
      label: 'Duplicate',
      fn: () =>
        ctx.edit((prog) => {
          const g = findStmt(prog, id)!;
          const c = withNewIds(g.s);
          g.list.splice(g.index + 1, 0, c);
          return c.id;
        }),
    },
  ];
  if (s.t !== 'note')
    items.push({
      icon: 'note',
      label: s.note ? 'Edit note' : 'Add a note',
      fn: () =>
        textBox({
          title: 'Note',
          sub: 'Shown under the block; a % comment in code',
          value: s.note ?? '',
          allowEmpty: true,
          onOk: (v) => ctx.change(id, (x) => (x.note = v || null)),
        }),
    });
  if (s.t === 'if') {
    items.push({ icon: 'plus', label: 'Add “else if”', fn: () => ctx.change(id, (x) => (x as IfStmt).branches.push({ cond: 'tair > 30', body: [] })) });
    if (s.else) items.push({ icon: 'x', label: 'Remove “else”', fn: () => ctx.change(id, (x) => ((x as IfStmt).else = null)) });
    else items.push({ icon: 'plus', label: 'Add “else”', fn: () => ctx.change(id, (x) => ((x as IfStmt).else = [])) });
    if (s.branches.length > 1) items.push({ icon: 'x', label: 'Remove the last “else if”', fn: () => ctx.change(id, (x) => void (x as IfStmt).branches.pop()) });
  }
  if (s.t === 'set' && ref === 'root' && !FAN.includes(s.out) && findOutput(p.outs, s.out)?.kind !== 'motor') items.push({ icon: 'flag', label: 'Also do it at the end', fn: () => alsoAtEnd(ctx, id) });
  items.push('-', {
    icon: 'trash',
    label: s.t === 'for' || s.t === 'while' || s.t === 'repeat' || s.t === 'if' ? 'Delete, with the blocks inside' : 'Delete',
    crit: true,
    fn: () => {
      ctx.edit((prog) => {
        const g = findStmt(prog, id)!;
        g.list.splice(g.index, 1);
      });
      toast('Deleted. Undo brings it back.');
    },
  });
  popMenu(anchor, items);
}

/** The list a block moving past `nb` steps into: the end of a loop's or condition's last part
    (moving up), the start of its first part (moving down); null when `nb` holds no blocks. */
function stepInto(nb: Stmt, d: -1 | 1): Stmt[] | null {
  if (nb.t === 'for' || nb.t === 'while' || nb.t === 'repeat') return nb.body;
  if (nb.t === 'if') return d < 0 ? (nb.else ?? nb.branches[nb.branches.length - 1].body) : nb.branches[0].body;
  return null;
}

// ---------------------------------------------------------------- dragging
interface Drag {
  id: string;
  grip: HTMLElement;
  blk: HTMLElement;
  x0: number;
  y0: number;
  x: number;
  y: number;
  on: boolean;
  dx: number;
  dy: number;
  ghost?: HTMLElement;
  line?: HTMLElement;
  raf?: number;
  target?: { ref: ListRef; index: number; y: number; box: DOMRect; bad?: boolean } | null;
}

/** Drag a block by its grip to another place (also into or out of loops); a tap on the grip
    opens its menu. The drop line shows where it goes. */
function useDrag(box: RefObject<HTMLDivElement | null>, ctx: EdCtx | null): void {
  const ctxRef = useRef(ctx);
  useEffect(() => {
    ctxRef.current = ctx;
  });
  useEffect(() => {
    if (!ctx) return;
    let d: Drag | null = null;
    const scroller = (): HTMLElement | null => {
      const m = document.getElementById('view');
      return m && getComputedStyle(m).overflowY === 'auto' && m.scrollHeight > m.clientHeight ? m : null;
    };
    const target = (): Drag['target'] => {
      if (!d) return null;
      const el = document.elementFromPoint(d.x, d.y);
      const z = el?.closest<HTMLElement>('[data-drop]');
      if (!z || d.blk.contains(z) || !box.current?.contains(z)) return null;
      const prog = ctxRef.current!.program;
      const r = z.getBoundingClientRect();
      const mid = r.top + r.height / 2;
      const kind = z.dataset.drop;
      let ref: ListRef | undefined;
      let index = 0;
      let y = mid;
      let rect = r;
      const at = (id: string) => findStmt(prog, id);
      if (kind === 'ins' || kind === 'slot') {
        ref = z.dataset.ref!;
        index = Number(z.dataset.i ?? 0);
      } else if (kind === 'row' || kind === 'chead') {
        const b = z.closest('.sq-b')!;
        rect = b.getBoundingClientRect();
        const f = at(z.dataset.id!);
        if (!f) return null;
        if (d.y < mid) {
          ref = f.ref;
          index = f.index;
          y = rect.top - 3;
        } else if (kind === 'row') {
          ref = f.ref;
          index = f.index + 1;
          y = rect.bottom + 3;
        } else {
          ref = `${f.s.id}#0`;
          index = 0;
          y = r.bottom;
          rect = r;
        }
      } else if (kind === 'cfoot') {
        const b = z.closest('.sq-b')!;
        rect = b.getBoundingClientRect();
        const f = at(z.dataset.id!);
        if (!f) return null;
        ref = f.ref;
        index = f.index + 1;
        y = rect.bottom + 3;
      } else if (kind === 'branch') {
        ref = z.dataset.ref!;
        y = r.bottom;
      }
      if (ref === undefined) return null;
      const owner = ref.split('#')[0];
      if (owner === d.id || d.blk.querySelector(`[data-id="${CSS.escape(owner)}"]`)) return null;
      const s = at(d.id)?.s;
      if (ref === 'atend' && s && s.t !== 'set' && s.t !== 'note') return { ref, index, y, box: rect, bad: true };
      return { ref, index, y, box: rect };
    };
    const place = () => {
      if (!d?.ghost || !d.line) return;
      d.ghost.style.left = `${d.x - d.dx}px`;
      d.ghost.style.top = `${d.y - d.dy}px`;
      const t = (d.target = target());
      if (!t) {
        d.line.hidden = true;
        return;
      }
      d.line.hidden = false;
      d.line.classList.toggle('bad', !!t.bad);
      d.line.style.left = `${t.box.left}px`;
      d.line.style.width = `${t.box.width}px`;
      d.line.style.top = `${t.y - 2}px`;
    };
    const begin = () => {
      if (!d) return;
      d.on = true;
      const r = d.blk.getBoundingClientRect();
      d.dx = d.x0 - r.left;
      d.dy = d.y0 - r.top;
      const g = d.blk.cloneNode(true) as HTMLElement;
      g.classList.add('sq-ghost');
      g.style.width = `${r.width}px`;
      document.body.append(g);
      d.ghost = g;
      const l = document.createElement('div');
      l.className = 'sq-dropline';
      l.hidden = true;
      document.body.append(l);
      d.line = l;
      d.blk.classList.add('drag-src');
      document.body.classList.add('sq-dragging');
      const loop = () => {
        if (!d?.on) return;
        const sc = scroller();
        const top = sc ? sc.getBoundingClientRect().top : (document.querySelector('.top')?.getBoundingClientRect().bottom ?? 0);
        const bot = sc ? sc.getBoundingClientRect().bottom : window.innerHeight - (document.querySelector('.nav')?.getBoundingClientRect().height ?? 0);
        const dy = d.y < top + 50 ? -12 : d.y > bot - 50 ? 12 : 0;
        if (dy) {
          if (sc) sc.scrollBy(0, dy);
          else window.scrollBy(0, dy);
          place();
        }
        d.raf = requestAnimationFrame(loop);
      };
      d.raf = requestAnimationFrame(loop);
    };
    const end = (apply: boolean) => {
      if (!d) return;
      const { id, target: t } = d;
      if (d.raf) cancelAnimationFrame(d.raf);
      d.ghost?.remove();
      d.line?.remove();
      d.blk.classList.remove('drag-src');
      document.body.classList.remove('sq-dragging');
      d = null;
      if (!apply || !t) return;
      if (t.bad) {
        toast('Only “set” blocks can go under At the end.', 'err');
        return;
      }
      ctxRef.current!.edit((prog) => {
        const f = findStmt(prog, id);
        const dest = getList(prog, t.ref);
        if (!f || !dest) return false;
        let index = t.index;
        if (dest === f.list && f.index < index) index--;
        if (dest === f.list && index === f.index) return false;
        f.list.splice(f.index, 1);
        dest.splice(index, 0, f.s);
        return id;
      });
    };
    const down = (e: PointerEvent) => {
      const g = (e.target as Element | null)?.closest<HTMLElement>('[data-grip]');
      if (!g || !box.current?.contains(g) || e.button > 0) return;
      e.preventDefault();
      d = { id: g.dataset.grip!, grip: g, blk: g.closest('.sq-b')!, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, on: false, dx: 0, dy: 0 };
      try {
        g.setPointerCapture(e.pointerId);
      } catch {
        /* not capturable */
      }
    };
    const move = (e: PointerEvent) => {
      if (!d) return;
      d.x = e.clientX;
      d.y = e.clientY;
      if (!d.on) {
        if (Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < 6) return;
        begin();
      }
      place();
    };
    const up = () => {
      if (!d) return;
      if (d.on) end(true);
      else {
        const { id, grip } = d;
        d = null;
        const c = ctxRef.current;
        if (c) openMenu({ program: c.program, ctx: c, outs: c.outs, chans: c.chans, used: [] }, id, grip);
      }
    };
    const cancel = () => {
      if (d?.on) end(false);
      d = null;
    };
    document.addEventListener('pointerdown', down);
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', cancel);
    return () => {
      cancel();
      document.removeEventListener('pointerdown', down);
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', cancel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!ctx]);
}

