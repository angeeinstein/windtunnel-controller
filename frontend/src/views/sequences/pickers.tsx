/* The block editor's pickers (Sequences mockup): a tap on a part of a block opens the dialog for
   it. Each one changes the program tree; the server checks the result and returns its code. */
import { useState, type ReactNode } from 'react';
import type { ForStmt, IfStmt, LoopRange, Program, SetStmt, Stmt, TextStmt, WaitStmt, WhileStmt } from '../../api/models';
import { Icon, type IconName } from '../../lib/icons';
import {
  canRamp,
  COLOURS,
  condText,
  eachStmt,
  findOutput,
  getList,
  lightOf,
  lightText,
  loopsAround,
  loopUnit,
  namesIn,
  num,
  plural,
  rangeText,
  rangeValues,
  withUnit,
  type LightValue,
  type ListRef,
  type SeqOutput,
} from '../../lib/sequences';
import { keypad } from '../../ui/dialogs';
import { Modal } from '../../ui/Modal';
import { openOverlay, useDismiss, type Close } from '../../ui/overlay-store';

/** A channel as conditions name it. */
export interface ChanName {
  name: string;
  label: string;
  unit: string;
}

/** What the pickers need from the editor. */
export interface EdCtx {
  program: Program;
  outs: SeqOutput[];
  chans: ChanName[];
  /** the results tables the program and earlier runs use */
  tables: string[];
  /** change one statement (in a copy of the program); the editor checks and saves it */
  change: (id: string, fn: (s: Stmt, p: Program) => void) => void;
  /** change the program (a copy of it); return the id of the block to show, or false when
      nothing changed */
  edit: (fn: (p: Program) => string | void | false) => void;
}

const title = (t: string, sub?: string): ReactNode =>
  sub ? (
    <>
      {t}
      <span className="cs-sub">{sub}</span>
    </>
  ) : (
    t
  );

/** A plain number as written in code (no unit), or null when it is an expression. */
const plainNumber = (v: string): number | null => (/^\s*-?\d+(\.\d+)?\s*$/.test(v) ? Number(v) : null);

/** A number as the code writes it. */
const code = (n: number): string => String(Number(n.toFixed(6)));

const loopVars = (ctx: EdCtx, id: string) => loopsAround(ctx.program, id).filter((s): s is ForStmt => s.t === 'for');

const varHint = (f: ForStmt): string => {
  const v = rangeValues(f.range);
  return v.length > 4 ? `${num(v[0])} … ${num(v[v.length - 1])}` : v.map(num).join(', ');
};

// ---------------------------------------------------------------- simple text
export interface TextBoxOpts {
  title: string;
  sub?: string;
  value: string;
  mono?: boolean;
  /** a hint under the field */
  hint?: string;
  /** values to pick with a tap */
  chips?: string[];
  /** a formula: the touchscreen's keyboard shows the names and operators */
  formula?: boolean;
  /** empty is allowed (e.g. to remove a note) */
  allowEmpty?: boolean;
  onOk: (v: string) => void;
}

export function textBox(o: TextBoxOpts): void {
  openOverlay((close) => <TextBox {...o} close={close} />);
}

function TextBox({ close, title: t, sub, value, mono, hint, chips, formula, allowEmpty, onOk }: TextBoxOpts & { close: Close }) {
  const [v, setV] = useState(value);
  const dismiss = useDismiss(close);
  const ok = () => {
    if (!v.trim() && !allowEmpty) return;
    close();
    onOk(v.trim());
  };
  return (
    <Modal
      title={title(t, sub)}
      close={close}
      unsaved={v.trim() !== value.trim() ? 'Discard the text you typed?' : null}
      footer={
        <>
          <button className="btn" onClick={dismiss}>
            Cancel
          </button>
          <button className="btn pri" disabled={!v.trim() && !allowEmpty} onClick={ok}>
            Set
          </button>
        </>
      }
    >
      <input
        className={`sq-tin ${mono ? 'mono' : ''}`}
        aria-label={t}
        value={v}
        autoFocus
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        data-keyboard={formula ? 'formula' : undefined}
        onChange={(e) => setV(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && ok()}
      />
      {chips?.length ? (
        <div className="sq-chips">
          {chips.map((c) => (
            <button key={c} className={c === v ? 'on' : ''} onClick={() => setV(c)}>
              {c}
            </button>
          ))}
        </div>
      ) : null}
      {hint ? (
        <div className="muted" style={{ fontSize: 14 }}>
          {hint}
        </div>
      ) : null}
    </Modal>
  );
}

// ---------------------------------------------------------------- a list of choices
interface Choice {
  key: string;
  label: ReactNode;
  small?: ReactNode;
  right?: ReactNode;
  on?: boolean;
  disabled?: boolean;
  /** a coloured edge (the Add block sheet) */
  edge?: string;
  mono?: boolean;
}

function Choices({ items, pick }: { items: Choice[]; pick: (k: string) => void }) {
  return (
    <div className="sq-opts">
      {items.map((c) => (
        <button
          key={c.key}
          className={`sq-opt ${c.on ? 'on' : ''}`}
          disabled={c.disabled}
          style={c.edge ? { borderLeft: `4px solid ${c.edge}` } : undefined}
          onClick={() => pick(c.key)}
        >
          <b>{c.label}</b>
          {c.small ? <small>{c.small}</small> : null}
          {c.right ? <span className={`rt ${c.mono ? 'mono cs' : ''}`}>{c.right}</span> : null}
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- outputs
/** A value that suits an output when a block is switched to it. */
export const defaultValue = (o: SeqOutput): string =>
  o.kind === 'switch' ? 'off' : o.kind === 'light' ? '80' : o.kind === 'speed' ? '10' : o.kind === 'level' ? '50' : '0';

export function pickOutput(ctx: EdCtx, s: SetStmt, inEnd: boolean): void {
  const groups = [...new Set(ctx.outs.map((o) => o.group))];
  openOverlay((close) => (
    <Modal title={title('Choose an output', 'What this block sets')} close={close}>
      {groups.map((g) => {
        const os = ctx.outs.filter((o) => o.group === g);
        const node = g !== 'Tunnel';
        return (
          <div key={g} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div className="sq-grp">
              {g}
              {node ? <span className={`pill ${os[0].online ? 'ok' : 'crit'}`}>{os[0].online ? 'online' : 'offline'}</span> : null}
            </div>
            <Choices
              items={os.map((o) => {
                const fixed = inEnd && (o.name === 'airspeed' || o.name === 'fan' || o.kind === 'motor');
                return {
                  key: o.name,
                  on: o.name === s.out,
                  disabled: fixed || !!o.missing,
                  label: (
                    <>
                      <span className="mono">{o.name}</span> <span className="muted" style={{ fontWeight: 500 }}>· {o.label}</span>
                    </>
                  ),
                  small: fixed ? (o.kind === 'motor' ? 'Always 0 % at the end' : 'Always off at the end') : (o.missing ?? o.desc),
                  right: rangeText(o),
                };
              })}
              pick={(name) => {
                close();
                const o = findOutput(ctx.outs, name)!;
                ctx.change(s.id, (x) => {
                  const st = x as SetStmt;
                  const old = findOutput(ctx.outs, st.out);
                  st.out = o.name;
                  if (!old || old.kind !== o.kind || old.unit !== o.unit) st.value = defaultValue(o);
                  if (!canRamp(o) || inEnd) {
                    st.mode = 'step';
                    st.dur = st.dur_unit = st.rate = st.rate_unit = null;
                  } else if (st.mode === 'rate') st.rate_unit = rateUnit(o);
                });
              }}
            />
          </div>
        );
      })}
    </Modal>
  ));
}

/** The unit an "at … per s" ramp is written with. */
/** The unit an "at … per s" ramp is written with in code: m/s or deg, else none (a
    percentage is a plain number there, as % starts a comment); labels keep the % sign. */
const rateUnit = (o: SeqOutput): string | null => (o.unit === '°' || o.unit === 'deg' ? 'deg' : o.unit === 'm/s' ? 'm/s' : null);

// ---------------------------------------------------------------- values
export function pickValue(ctx: EdCtx, s: SetStmt): void {
  const o = findOutput(ctx.outs, s.out);
  const set = (v: string) => ctx.change(s.id, (x) => ((x as SetStmt).value = v));
  if (!o) return exprBox(ctx, s, 'Value', s.value, set);
  if (o.kind === 'switch') {
    openOverlay((close) => (
      <Modal title={title(o.name, `${o.label} · a switch`)} close={close} className="small">
        <Choices
          items={[
            { key: 'on', label: 'On', on: s.value === 'on' || s.value === '1' },
            { key: 'off', label: 'Off', on: s.value === 'off' || s.value === '0' },
          ]}
          pick={(k) => {
            close();
            set(k);
          }}
        />
      </Modal>
    ));
    return;
  }
  if (o.kind === 'light') {
    openOverlay((close) => <LightDialog o={o} value={lightOf(s.value)} close={close} onOk={(l) => set(lightText(l))} />);
    return;
  }
  const vars = loopVars(ctx, s.id);
  keypad({
    title: `Set ${o.name} to`,
    sub: o.desc,
    unit: o.unit,
    value: plainNumber(s.value),
    min: o.min ?? undefined,
    max: o.max ?? undefined,
    dig: o.unit === '%' ? 1 : 2,
    hint: o.min !== null && o.max !== null ? `Allowed: ${num(o.min)} to ${withUnit(num(o.max), o.unit)}` : undefined,
    names: vars.map((f) => ({ name: f.var, hint: varHint(f), on: s.value === f.var })),
    onName: set,
    actions: [{ label: 'Write a formula…', fn: () => exprBox(ctx, s, `Formula for ${o.name}`, s.value, set) }],
    onOk: (v) => set(code(v)),
  });
}

/** A formula as text: numbers, loop values, channels and + − * / ^. */
function exprBox(ctx: EdCtx, s: Stmt, t: string, value: string, set: (v: string) => void): void {
  const names = [...loopVars(ctx, s.id).map((f) => f.var), ...ctx.chans.slice(0, 4).map((c) => c.name)];
  textBox({
    title: t,
    sub: `Numbers, names (${names.join(', ')} …) and + − * / ^`,
    value,
    mono: true,
    formula: true,
    hint: 'The check tells you right away if a name or unit does not fit.',
    onOk: set,
  });
}

function LightDialog({ o, value, close, onOk }: { o: SeqOutput; value: LightValue | null; close: Close; onOk: (l: LightValue) => void }) {
  const [on, setOn] = useState(value?.on ?? true);
  const [colour, setColour] = useState<string | null>(value?.colour ?? null);
  const [level, setLevel] = useState(value?.level ?? 80);
  return (
    <Modal
      title={title(o.name, `RGB light on ${o.group}`)}
      close={close}
      className="small"
      form
      footer={
        <>
          <button className="btn" onClick={close}>
            Cancel
          </button>
          <button
            className="btn pri"
            onClick={() => {
              close();
              onOk({ on, colour: on ? colour : null, level: on ? level : 0 });
            }}
          >
            Set
          </button>
        </>
      }
    >
      <div className="seg" role="group" aria-label="On or off">
        <button className={on ? 'on' : ''} onClick={() => setOn(true)}>
          On
        </button>
        <button className={!on ? 'on' : ''} onClick={() => setOn(false)}>
          Off
        </button>
      </div>
      <div style={{ opacity: on ? 1 : 0.4, display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div className="label">
          Brightness: <b>{level} %</b>
        </div>
        <input
          type="range"
          min={0}
          max={100}
          step={5}
          value={level}
          disabled={!on}
          aria-label="Brightness"
          style={{ width: '100%', accentColor: 'var(--accent)', height: 40 }}
          onChange={(e) => setLevel(Number(e.target.value))}
        />
        <div className="label">Colour</div>
        <div className="sq-chips">
          <button className={!colour ? 'on' : ''} disabled={!on} onClick={() => setColour(null)}>
            keep as it is
          </button>
          {Object.entries(COLOURS).map(([n, c]) => (
            <button key={n} className={colour === n ? 'on' : ''} disabled={!on} onClick={() => setColour(n)}>
              <i className="sw" style={{ background: c }} />
              {n}
            </button>
          ))}
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- how a set gets there
export function pickMode(ctx: EdCtx, s: SetStmt): void {
  const o = findOutput(ctx.outs, s.out);
  const u = o?.unit ?? '';
  const ru = o ? rateUnit(o) : (s.rate_unit ?? null);
  const items: Choice[] = [
    { key: 'step', label: 'At once (a step)', small: 'Jumps to the new value. A servo moves at full speed.', on: s.mode === 'step' },
    {
      key: 'over',
      label: 'Over a time (a ramp)',
      small: 'Starts from the value it has when this block runs.',
      right: s.mode === 'over' ? `${num(s.dur)} ${s.dur_unit ?? 's'}` : '10 s',
      on: s.mode === 'over',
    },
    {
      key: 'rate',
      label: 'At a rate',
      small: 'The time depends on how far it goes.',
      right: `${num(s.mode === 'rate' ? s.rate : (o?.rate ?? 1))} ${u} per s`,
      on: s.mode === 'rate',
    },
  ];
  openOverlay((close) => (
    <Modal title={`How should ${s.out} get there?`} close={close} className="small">
      <Choices
        items={items}
        pick={(m) => {
          close();
          if (m === 'step')
            ctx.change(s.id, (x) => {
              const st = x as SetStmt;
              st.mode = 'step';
              st.dur = st.dur_unit = st.rate = st.rate_unit = null;
            });
          else if (m === 'over')
            keypad({
              title: 'Ramp time',
              sub: `${s.out} changes over this time`,
              units: ['s', 'min'],
              unit: s.mode === 'over' ? (s.dur_unit ?? 's') : 's',
              value: s.mode === 'over' ? s.dur : 10,
              min: 0.1,
              max: 3600,
              dig: 1,
              hint: 'From 0.1 s up to an hour',
              onOk: (v, unit) =>
                ctx.change(s.id, (x) => {
                  const st = x as SetStmt;
                  st.mode = 'over';
                  st.dur = v;
                  st.dur_unit = unit as 's' | 'min';
                  st.rate = st.rate_unit = null;
                }),
            });
          else
            keypad({
              title: 'Rate',
              sub: `How fast ${s.out} changes`,
              unit: `${u} per s`,
              value: s.mode === 'rate' ? s.rate : (o?.rate ?? 1),
              min: 0.01,
              max: o && o.min !== null && o.max !== null ? o.max - o.min : 1000,
              dig: 2,
              onOk: (v) =>
                ctx.change(s.id, (x) => {
                  const st = x as SetStmt;
                  st.mode = 'rate';
                  st.rate = v;
                  st.rate_unit = ru;
                  st.dur = st.dur_unit = null;
                }),
            });
        }}
      />
      <p className="muted" style={{ margin: 0, fontSize: 14 }}>
        The next block starts when the ramp is done.
      </p>
    </Modal>
  ));
}

// ---------------------------------------------------------------- waits, captures, limits
export function pickDuration(ctx: EdCtx, s: WaitStmt | (Stmt & { t: 'capture' })): void {
  const cap = s.t === 'capture';
  keypad({
    title: cap ? 'Capture for' : 'Wait for',
    sub: cap ? 'Every channel is averaged over this time' : undefined,
    units: ['s', 'min'],
    unit: s.unit ?? 's',
    value: s.n ?? null,
    min: cap ? 0.5 : 0.1,
    max: 7200,
    dig: 1,
    hint: 'Seconds or minutes',
    onOk: (v, unit) =>
      ctx.change(s.id, (x) => {
        const w = x as WaitStmt;
        w.n = v;
        w.unit = unit as 's' | 'min';
      }),
  });
}

export function pickMax(ctx: EdCtx, s: WaitStmt | WhileStmt): void {
  const loop = s.t === 'while';
  const steady = s.t === 'wait' && s.kind === 'steady';
  keypad({
    title: 'At most',
    sub: loop
      ? 'The loop ends after this many times, or this long'
      : steady
        ? 'If the tunnel is not steady by then, the sequence stops with a message'
        : 'If it does not happen by then, the sequence stops with a message',
    units: loop ? ['times', 's', 'min'] : ['s', 'min'],
    unit: s.max_unit ?? (loop ? 'times' : 'min'),
    value: s.max ?? 2,
    min: loop ? 1 : 1,
    max: loop ? 10000 : 7200,
    dig: loop ? 0 : 1,
    hint: loop ? 'A number of times, or a time' : 'Seconds or minutes',
    actions: steady && s.max != null ? [{ label: 'Use the default (2 min)', fn: () => ctx.change(s.id, (x) => ((x as WaitStmt).max = null)) }] : undefined,
    onOk: (v, unit) =>
      ctx.change(s.id, (x) => {
        const w = x as WaitStmt | WhileStmt;
        w.max = v;
        w.max_unit = unit as never;
      }),
  });
}

export function pickTable(ctx: EdCtx, s: Stmt & { t: 'capture' }): void {
  textBox({
    title: 'Results table',
    sub: 'Each capture adds one row to this table',
    value: s.table,
    chips: ctx.tables,
    hint: 'Letters, digits and _, starting with a letter: it becomes a variable name in MATLAB.',
    onOk: (v) => ctx.change(s.id, (x) => ((x as typeof s).table = v)),
  });
}

export function pickText(ctx: EdCtx, s: TextStmt): void {
  textBox({
    title: s.t === 'mark' ? 'Marker text' : s.t === 'stop' ? 'Message when it stops' : 'Note',
    sub: s.t === 'note' ? 'A comment for people reading the program (% in code)' : undefined,
    value: s.text,
    onOk: (v) => ctx.change(s.id, (x) => ((x as TextStmt).text = v)),
  });
}

export function pickRepeat(ctx: EdCtx, s: Stmt & { t: 'repeat' }): void {
  keypad({ title: 'Repeat', unit: 'times', value: s.n, min: 1, max: 1000, dig: 0, onOk: (v) => ctx.change(s.id, (x) => ((x as typeof s).n = Math.round(v))) });
}

// ---------------------------------------------------------------- conditions
type Op = '<' | '<=' | '==' | '~=' | '>=' | '>';
const OPS: [Op, string][] = [
  ['<', '<'],
  ['<=', '≤'],
  ['==', '='],
  ['~=', '≠'],
  ['>=', '≥'],
  ['>', '>'],
];
interface Row {
  name: string;
  op: Op;
  val: number;
}

/** Splits a condition into simple comparisons (name, operator, number) joined by one kind of
    "and"/"or", for the builder. Anything else is edited as text (the server reads it). */
function rowsOf(src: string): { rows: Row[]; join: '&&' | '||' } | null {
  const t = src.trim();
  if (!t || /[()]/.test(t) || /~(?!=)/.test(t) || (t.includes('&&') && t.includes('||'))) return null;
  const join: '&&' | '||' = t.includes('||') ? '||' : '&&';
  const rows: Row[] = [];
  for (const part of t.split(join === '&&' ? '&&' : '||')) {
    const m = /^\s*([A-Za-z_][\w.]*)\s*(<=|>=|==|~=|<|>)\s*(-?\d+(?:\.\d+)?)\s*$/.exec(part);
    if (!m) return null;
    rows.push({ name: m[1], op: m[2] as Op, val: Number(m[3]) });
  }
  return { rows, join };
}

const rowsCode = (rows: Row[], join: string) => rows.map((r) => `${r.name} ${r.op} ${code(r.val)}`).join(` ${join} `);

export function pickCond(ctx: EdCtx, s: WaitStmt | IfStmt | WhileStmt, branch = 0): void {
  openOverlay((close) => <CondDialog ctx={ctx} s={s} branch={branch} close={close} />);
}

function CondDialog({ ctx, s, branch, close }: { ctx: EdCtx; s: WaitStmt | IfStmt | WhileStmt; branch: number; close: Close }) {
  const isWait = s.t === 'wait';
  const cur = s.t === 'if' ? s.branches[branch].cond : (s.cond ?? '');
  const parsed = rowsOf(cur || 'tair < 30');
  const [mode, setMode] = useState<'steady' | 'cond'>(isWait && s.kind === 'steady' ? 'steady' : 'cond');
  const [rows, setRows] = useState<Row[]>(parsed?.rows ?? [{ name: ctx.chans[0]?.name ?? 'airspeed', op: '<', val: 30 }]);
  const [join, setJoin] = useState<'&&' | '||'>(parsed?.join ?? '&&');
  const [asText, setAsText] = useState(!parsed);
  const [text, setText] = useState(cur || 'tair < 30');
  const vars = loopVars(ctx, s.id).map((f) => f.var);
  const unitOf = (n: string) => ctx.chans.find((c) => c.name === n)?.unit ?? '';
  const src = rowsCode(rows, join);
  const setRow = (i: number, r: Partial<Row>) => setRows(rows.map((x, j) => (j === i ? { ...x, ...r } : x)));
  const ok = () => {
    if (isWait && mode === 'steady') {
      close();
      ctx.change(s.id, (x) => {
        const w = x as WaitStmt;
        w.kind = 'steady';
        w.cond = null;
        if (w.max_unit !== 's' && w.max_unit !== 'min') w.max_unit = 'min';
      });
      return;
    }
    const v = asText ? text.trim() : src;
    if (!v) return;
    close();
    ctx.change(s.id, (x) => {
      if (x.t === 'if') x.branches[branch].cond = v;
      else if (x.t === 'while') x.cond = v;
      else if (x.t === 'wait') {
        if (x.kind !== 'until' && x.max == null) {
          x.max = 2;
          x.max_unit = 'min';
        }
        x.kind = 'until';
        x.cond = v;
        x.n = x.unit = null;
      }
    });
  };
  return (
    <Modal
      title={isWait ? 'Wait until' : s.t === 'while' ? 'Repeat while' : 'Condition'}
      close={close}
      form
      footer={
        <>
          <button className="btn" onClick={close}>
            Cancel
          </button>
          <button className="btn pri" onClick={ok}>
            Set
          </button>
        </>
      }
    >
      {isWait ? (
        <div className="seg">
          <button className={mode === 'steady' ? 'on' : ''} onClick={() => setMode('steady')}>
            Until steady
          </button>
          <button className={mode === 'cond' ? 'on' : ''} onClick={() => setMode('cond')}>
            Until a condition
          </button>
        </div>
      ) : null}
      {mode === 'steady' ? (
        <p style={{ margin: 0 }}>Waits until the airspeed controller reports the airspeed steady. The tunnel decides when that is; the timeline estimates it.</p>
      ) : asText ? (
        <>
          <div className="label">Condition, as code</div>
          <input
            className="sq-tin mono"
            aria-label="Condition, as code"
            data-keyboard="formula"
            value={text}
            spellCheck={false}
            autoCapitalize="off"
            onChange={(e) => setText(e.target.value)}
          />
          <div className="muted" style={{ fontSize: 14 }}>
            Names: {[...vars, ...ctx.chans.map((c) => c.name)].join(', ')}. Comparisons: == ~= &lt; &gt; &lt;= &gt;=, joined with &amp;&amp; (and) or || (or).
          </div>
          {rowsOf(text) ? (
            <button
              className="btn sm"
              style={{ alignSelf: 'flex-start' }}
              onClick={() => {
                const p = rowsOf(text)!;
                setRows(p.rows);
                setJoin(p.join);
                setAsText(false);
              }}
            >
              Use the builder
            </button>
          ) : null}
        </>
      ) : (
        <>
          {rows.length > 1 ? (
            <div className="seg sm">
              <button className={join === '&&' ? 'on' : ''} onClick={() => setJoin('&&')}>
                All must hold (and)
              </button>
              <button className={join === '||' ? 'on' : ''} onClick={() => setJoin('||')}>
                Any may hold (or)
              </button>
            </div>
          ) : null}
          {rows.map((r, i) => (
            <div key={i} style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
              <select aria-label="Channel" value={r.name} style={{ flex: '1 1 150px', minWidth: 0 }} onChange={(e) => setRow(i, { name: e.target.value })}>
                <optgroup label="Measured">
                  {ctx.chans.map((c) => (
                    <option key={c.name} value={c.name}>
                      {c.name} · {c.label}
                    </option>
                  ))}
                  {!ctx.chans.some((c) => c.name === r.name) && !vars.includes(r.name) ? <option value={r.name}>{r.name}</option> : null}
                </optgroup>
                {vars.length ? (
                  <optgroup label="Loop values">
                    {vars.map((v) => (
                      <option key={v} value={v}>
                        {v}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
              </select>
              <select aria-label="Comparison" value={r.op} style={{ width: 64, fontSize: 18 }} onChange={(e) => setRow(i, { op: e.target.value as Op })}>
                {OPS.map(([v, t]) => (
                  <option key={v} value={v}>
                    {t}
                  </option>
                ))}
              </select>
              <button
                className="btn num"
                style={{ fontSize: 18 }}
                onClick={() =>
                  keypad({
                    title: r.name,
                    sub: ctx.chans.find((c) => c.name === r.name)?.label ?? 'loop value',
                    unit: unitOf(r.name),
                    value: r.val,
                    dig: 3,
                    min: -1e6,
                    max: 1e6,
                    hint: 'Any number',
                    onOk: (v) => setRow(i, { val: v }),
                  })
                }
              >
                {withUnit(num(r.val), unitOf(r.name))}
              </button>
              {rows.length > 1 ? (
                <button className="iconbtn" aria-label="Remove this comparison" onClick={() => setRows(rows.filter((_, j) => j !== i))}>
                  <Icon name="x" />
                </button>
              ) : null}
            </div>
          ))}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button className="btn sm" onClick={() => setRows([...rows, { name: 'airspeed', op: '>', val: 5 }])}>
              <Icon name="plus" />
              Add a comparison
            </button>
            <button
              className="btn sm"
              onClick={() => {
                setText(src);
                setAsText(true);
              }}
            >
              Write it as code
            </button>
          </div>
          <div>
            <div className="label" style={{ marginBottom: 4 }}>
              In code
            </div>
            <div className="code">{src}</div>
          </div>
        </>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------- loops
export function pickRange(ctx: EdCtx, s: ForStmt): void {
  openOverlay((close) => <RangeDialog ctx={ctx} s={s} close={close} />);
}

function RangeDialog({ ctx, s, close }: { ctx: EdCtx; s: ForStmt; close: Close }) {
  const u = loopUnit(s, ctx.outs);
  const start = rangeValues(s.range);
  const [kind, setKind] = useState(s.range.kind);
  const [list, setList] = useState<number[]>(s.range.kind === 'list' ? s.range.values : start.slice(0, 20));
  const [rg, setRg] = useState(
    s.range.kind === 'range' ? { from: s.range.from, step: s.range.step, to: s.range.to } : { from: start[0] ?? 0, step: 5, to: start[start.length - 1] ?? 20 },
  );
  const r: LoopRange = kind === 'list' ? { kind: 'list', values: list } : { kind: 'range', ...rg };
  const vals = rangeValues(r);
  const bad = kind === 'range' && (rg.step === 0 || !vals.length);
  const rangeCode = kind === 'list' ? `[${list.map(code).join(' ')}]` : `${code(rg.from)}:${code(rg.step)}:${code(rg.to)}`;
  const field = (k: 'from' | 'step' | 'to', t: string) => (
    <div key={k}>
      <div className="label">{t}</div>
      <button
        className="btn num"
        style={{ width: '100%', fontSize: 20 }}
        onClick={() => keypad({ title: t, unit: u, value: rg[k], min: -1e4, max: 1e4, dig: 3, hint: 'Any number', onOk: (v) => setRg({ ...rg, [k]: v }) })}
      >
        {num(rg[k])}
      </button>
    </div>
  );
  return (
    <Modal
      title={title(`Values of ${s.var}`, 'The blocks inside run once for each value, in this order')}
      close={close}
      form
      footer={
        <>
          <button className="btn" onClick={close}>
            Cancel
          </button>
          <button
            className="btn pri"
            disabled={(kind === 'list' && !list.length) || bad}
            onClick={() => {
              close();
              ctx.change(s.id, (x) => ((x as ForStmt).range = r));
            }}
          >
            Set
          </button>
        </>
      }
    >
      <div className="seg">
        <button className={kind === 'list' ? 'on' : ''} onClick={() => setKind('list')}>
          A list of values
        </button>
        <button className={kind === 'range' ? 'on' : ''} onClick={() => setKind('range')}>
          From, step, to
        </button>
      </div>
      {kind === 'list' ? (
        <div className="sq-chips">
          {list.map((x, i) => (
            <button key={i} aria-label={`Remove ${x}`} onClick={() => setList(list.filter((_, j) => j !== i))}>
              {withUnit(num(x), u)}
              <span className="x">×</span>
            </button>
          ))}
          <button
            onClick={() =>
              keypad({ title: 'Add a value', unit: u, value: null, min: -1e4, max: 1e4, dig: 3, hint: "Any number; the check tests it against the output's limits", onOk: (v) => setList([...list, v]) })
            }
          >
            <Icon name="plus" />
            Add
          </button>
        </div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3,minmax(0,1fr))', gap: 8 }}>
          {field('from', 'From')}
          {field('step', 'Step')}
          {field('to', 'To')}
        </div>
      )}
      <div className={bad ? 'err-text' : 'muted'} style={{ fontSize: 14 }}>
        {bad
          ? 'With this step the values never reach the end: change the step or its sign.'
          : vals.length
            ? `${plural(vals.length, 'value')}: ${vals.length > 8 ? `${vals.slice(0, 4).map(num).join(', ')}, … ${num(vals[vals.length - 1])}` : vals.map(num).join(', ')}${u ? ` ${u}` : ''}`
            : 'No values yet'}
      </div>
      <div>
        <div className="label" style={{ marginBottom: 4 }}>
          In code
        </div>
        <div className="code">
          for {s.var} = {rangeCode}
        </div>
      </div>
    </Modal>
  );
}

/** Renames a loop variable, also where the blocks inside use it. */
export function renameVar(ctx: EdCtx, s: ForStmt): void {
  textBox({
    title: 'Name of the loop value',
    sub: 'Used inside the loop, like v or a',
    value: s.var,
    mono: true,
    hint: "Letters, digits and _, starting with a letter. Not a channel's or an output's name.",
    onOk: (v) =>
      ctx.change(s.id, (x) => {
        const f = x as ForStmt;
        const old = f.var;
        const rx = new RegExp(`(?<![\\w.])${old.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.])`, 'g');
        eachStmt(f.body, (y) => {
          if (y.t === 'set' && namesIn(y.value).includes(old)) y.value = y.value.replace(rx, v);
          if ((y.t === 'wait' || y.t === 'while') && y.cond) y.cond = y.cond.replace(rx, v);
          if (y.t === 'if') y.branches.forEach((b) => (b.cond = b.cond.replace(rx, v)));
        });
        f.var = v;
      }),
  });
}

// ---------------------------------------------------------------- adding blocks
type Cat = 'out' | 'wait' | 'ctl' | 'data';
export const CAT_COLOUR: Record<Cat, string> = { out: 'var(--set)', wait: 'var(--q)', ctl: 'var(--fan)', data: 'var(--lift)' };
const CAT_NAME: Record<Cat, string> = { out: 'Outputs', wait: 'Waiting', ctl: 'Control', data: 'Data' };

interface Template {
  title: string;
  desc: string;
  /** the block's code, as the sheet shows it */
  code: string;
  make: () => Stmt;
}

function templates(ctx: EdCtx, id: () => string): Record<Cat, Template[]> {
  const used = new Set<string>();
  eachStmt(ctx.program.body, (s) => s.t === 'for' && used.add(s.var));
  const free = ['v', 'a', 'i', 'k', 'n', 'x'].find((x) => !used.has(x)) ?? 'w';
  let table = 'results';
  eachStmt(ctx.program.body, (s) => {
    if (s.t === 'capture') table = s.table;
  });
  const sw = ctx.outs.find((o) => o.kind === 'switch' && o.online) ?? ctx.outs.find((o) => o.kind === 'switch' || o.kind === 'light');
  const swVal = sw?.kind === 'light' ? '80' : 'on';
  const aoa = ctx.outs.find((o) => o.name === 'aoa' && !o.missing) ?? ctx.outs.find((o) => o.kind === 'angle' && !o.missing);
  const set = (out: string, value: string, extra: Partial<Stmt> = {}) => ({ id: id(), t: 'set', out, value, mode: 'step', ...extra }) as Stmt;
  const out: Template[] = [
    { title: 'Set an output', desc: 'A step: jumps to the value.', code: 'set airspeed to 10', make: () => set('airspeed', '10') },
    { title: 'Ramp an output', desc: 'From its current value, over a time.', code: 'set airspeed to 15 over 10 s', make: () => set('airspeed', '15', { mode: 'over', dur: 10, dur_unit: 's' }) },
    { title: 'Ramp at a rate', desc: 'At a set speed, like 1 m/s per s.', code: 'set airspeed to 15 at 1 m/s per s', make: () => set('airspeed', '15', { mode: 'rate', rate: 1, rate_unit: 'm/s' }) },
  ];
  if (sw) out.push({ title: 'Switch or light', desc: 'Turn a node output on or off.', code: `set ${sw.name} to ${swVal}`, make: () => set(sw.name, swVal) });
  if (aoa) out.push({ title: 'Move a servo', desc: 'An angle, like the angle of attack.', code: `set ${aoa.name} to 0`, make: () => set(aoa.name, '0') });
  return {
    out,
    wait: [
      { title: 'Wait a time', desc: 'Seconds or minutes.', code: 'wait 3 s', make: () => ({ id: id(), t: 'wait', kind: 'time', n: 3, unit: 's' }) },
      { title: 'Wait until steady', desc: 'Until the airspeed stops changing (at most 2 min).', code: 'wait until steady', make: () => ({ id: id(), t: 'wait', kind: 'steady', max: null, max_unit: 'min' }) },
      {
        title: 'Wait until a condition',
        desc: 'Like tair < 30. Needs a limit.',
        code: 'wait until tair < 30 (max 2 min)',
        make: () => ({ id: id(), t: 'wait', kind: 'until', cond: 'tair < 30', max: 2, max_unit: 'min' }),
      },
    ],
    ctl: [
      { title: 'For each value in a list', desc: 'Runs the blocks inside once per value.', code: `for ${free} = [10 15 20]`, make: () => ({ id: id(), t: 'for', var: free, range: { kind: 'list', values: [10, 15, 20] }, body: [] }) },
      { title: 'For a range', desc: 'From, step, to: like -4:2:12.', code: `for ${free} = -4:2:12`, make: () => ({ id: id(), t: 'for', var: free, range: { kind: 'range', from: -4, step: 2, to: 12 }, body: [] }) },
      { title: 'If', desc: 'Runs the blocks inside only when it holds.', code: 'if tair > 35', make: () => ({ id: id(), t: 'if', branches: [{ cond: 'tair > 35', body: [] }], else: null }) },
      { title: 'If … else', desc: 'One group or the other.', code: 'if tair > 35 … else', make: () => ({ id: id(), t: 'if', branches: [{ cond: 'tair > 35', body: [] }], else: [] }) },
      { title: 'While', desc: 'Repeats while it holds, up to a limit.', code: 'while lift < 5 (max 20 times)', make: () => ({ id: id(), t: 'while', cond: 'lift < 5', max: 20, max_unit: 'times', body: [] }) },
      { title: 'Repeat', desc: 'A number of times.', code: 'repeat 3 times', make: () => ({ id: id(), t: 'repeat', n: 3, body: [] }) },
      { title: 'Stop with a message', desc: 'Ends the sequence; the fan turns off.', code: 'stop "Stopped by the sequence"', make: () => ({ id: id(), t: 'stop', text: 'Stopped by the sequence' }) },
    ],
    data: [
      { title: 'Capture', desc: 'Averages every channel; adds one row to a results table.', code: `capture 10 s as "${table}"`, make: () => ({ id: id(), t: 'capture', n: 10, unit: 's', table }) },
      { title: 'Mark', desc: 'A marker with a text in the recording.', code: 'mark "marker"', make: () => ({ id: id(), t: 'mark', text: 'marker' }) },
      { title: 'Note', desc: 'A comment for people reading it (% in code).', code: '% What happens here', make: () => ({ id: id(), t: 'note', text: 'What happens here' }) },
    ],
  };
}

let lastCat: Cat = 'out';

export function openAdd(ctx: EdCtx, ref: ListRef, index: number, newId: () => string): void {
  openOverlay((close) => <AddSheet ctx={ctx} where={ref} index={index} newId={newId} close={close} />);
}

function AddSheet({ ctx, where, index, newId, close }: { ctx: EdCtx; where: ListRef; index: number; newId: () => string; close: Close }) {
  const inEnd = where === 'atend';
  const [cat, setCat] = useState<Cat>(inEnd ? 'out' : lastCat);
  const all = templates(ctx, newId);
  const list = inEnd ? all.out.filter((t) => !t.code.includes(' over ') && !t.code.includes(' per s')) : all[cat];
  return (
    <Modal title={inEnd ? 'Set an output at the end' : 'Add a block'} close={close}>
      {inEnd ? (
        <p className="muted" style={{ margin: 0 }}>
          At the end, outputs are set at once: there is no time left to wait.
        </p>
      ) : (
        <div className="seg sm ic">
          {(Object.keys(CAT_NAME) as Cat[]).map((k) => (
            <button
              key={k}
              className={cat === k ? 'on' : ''}
              onClick={() => {
                lastCat = k;
                setCat(k);
              }}
            >
              <i style={{ width: 9, height: 9, borderRadius: 2, background: CAT_COLOUR[k] }} />
              {CAT_NAME[k]}
            </button>
          ))}
        </div>
      )}
      <Choices
        items={list.map((t) => ({ key: t.title, label: t.title, small: t.desc, right: t.code.length > 30 ? `${t.code.slice(0, 29)}…` : t.code, mono: true, edge: CAT_COLOUR[cat] }))}
        pick={(k) => {
          close();
          const t = list.find((x) => x.title === k)!;
          const s = t.make();
          if (inEnd && s.t === 'set' && (s.out === 'airspeed' || s.out === 'fan')) {
            const o = ctx.outs.find((x) => x.node && !x.missing && x.name !== 'aoa') ?? ctx.outs.find((x) => x.name === 'aoa' && !x.missing);
            if (o) {
              s.out = o.name;
              s.value = defaultValue(o);
            }
          }
          ctx.edit((p) => {
            const target = getList(p, where);
            if (!target) return;
            target.splice(Math.min(index, target.length), 0, s);
            return s.id;
          });
        }}
      />
    </Modal>
  );
}

// ---------------------------------------------------------------- the block menu
export interface MenuItem {
  icon: IconName;
  label: string;
  fn: () => void;
  disabled?: boolean;
  crit?: boolean;
}

/** A small menu beside the button that opened it (the block's ⋯ or its grip). */
export function popMenu(anchor: HTMLElement, items: (MenuItem | '-')[]): void {
  const r = anchor.getBoundingClientRect();
  openOverlay((close) => <PopMenu rect={r} items={items} close={close} />);
}

function PopMenu({ rect, items, close }: { rect: DOMRect; items: (MenuItem | '-')[]; close: Close }) {
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  return (
    <div className="sq-pop-layer" onPointerDown={(e) => e.target === e.currentTarget && close()}>
      <div
        className="sq-pop"
        role="menu"
        style={pos ?? { left: -9999, top: 0 }}
        ref={(el) => {
          if (!el || pos) return;
          const pw = el.offsetWidth;
          const ph = el.offsetHeight;
          // beside the button: its right edge under a button on the right (⋯), its left edge under one on the left (the grip)
          const want = rect.left + rect.width / 2 > window.innerWidth / 2 ? rect.right - pw : rect.left;
          const left = Math.max(8, Math.min(window.innerWidth - pw - 8, want));
          // never over the header, so STOP stays in reach
          const head = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--top-h')) || 0;
          let top = rect.bottom + 4;
          if (top + ph > window.innerHeight - 8) top = Math.max(head + 4, rect.top - ph - 4);
          top = Math.max(head + 4, top);
          setPos({ left, top });
        }}
      >
        {items.map((it, i) =>
          it === '-' ? (
            <hr key={i} />
          ) : (
            <button
              key={i}
              role="menuitem"
              className={it.crit ? 'crit' : ''}
              disabled={it.disabled}
              onClick={() => {
                close();
                it.fn();
              }}
            >
              <Icon name={it.icon} />
              {it.label}
            </button>
          ),
        )}
      </div>
    </div>
  );
}

/** The condition shown on a block: the comparison with the channel's unit when it is simple. */
export function condShown(cond: string | null | undefined, chans: ChanName[]): string {
  const p = cond ? rowsOf(cond) : null;
  if (p && p.rows.length === 1) {
    const r = p.rows[0];
    const u = chans.find((c) => c.name === r.name)?.unit;
    return condText(`${r.name} ${r.op} ${withUnit(num(r.val), u)}`);
  }
  return condText(cond);
}
