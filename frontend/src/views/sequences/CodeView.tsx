/* The program as code (Sequences mockup): a text area over a coloured copy of the text, line
   numbers with a mark where the server's check found a problem, the problem's word underlined and
   its message at the end of the line. Colouring is by the look of the words only; the server
   reads the code (POST /api/sequences/check). Read only with the current line for the running view. */
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Problem } from '../../api/models';
import { Icon } from '../../lib/icons';
import { plural, problemText } from '../../lib/sequences';

const KW = new Set(['for', 'if', 'elseif', 'else', 'end', 'while', 'repeat', 'times', 'at', 'max', 'per']);
const CMDW = new Set(['set', 'to', 'over', 'wait', 'until', 'steady', 'capture', 'as', 'mark', 'stop']);

export interface Names {
  outputs: Set<string>;
  channels: Set<string>;
}

/** Where the comment starts (a % outside quotes), or -1. */
function commentAt(line: string): number {
  let q = false;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') q = !q;
    else if (line[i] === '%' && !q) return i;
  }
  return -1;
}

function escapeRe(t: string): string {
  return t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** One line, coloured, with the problems' words underlined and the first message after it. */
function Line({ line, probs, vars, names }: { line: string; probs: Problem[]; vars: Set<string>; names: Names }) {
  const cls: string[] = new Array<string>(line.length).fill('');
  const ci = commentAt(line);
  const codePart = ci < 0 ? line : line.slice(0, ci);
  const paint = (a: number, b: number, c: string) => {
    for (let i = a; i < b; i++) cls[i] = c;
  };
  const re = /("[^"]*"?)|(\d+(?:\.\d+)?)(\s*(?:m\/s|km\/h|degC|deg|rpm|min|s|N|Pa)\b)?|([A-Za-z_][\w.]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(codePart))) {
    const a = m.index;
    if (m[1]) paint(a, a + m[1].length, 's');
    else if (m[2] !== undefined) {
      paint(a, a + m[2].length, 'n');
      if (m[3]) paint(a + m[2].length, a + m[0].length, 'u');
    } else {
      const w = m[4];
      paint(a, a + w.length, KW.has(w) ? 'k' : CMDW.has(w) ? 'm' : vars.has(w) ? 'v' : names.outputs.has(w) ? 'o' : names.channels.has(w) ? 'ch' : '');
    }
  }
  if (ci >= 0) paint(ci, line.length, 'c');
  const under: string[] = new Array<string>(line.length).fill('');
  for (const p of probs) {
    if (!p.token) continue;
    const t = String(p.token);
    const rx = new RegExp(`${/^\w/.test(t) ? '\\b' : ''}${escapeRe(t)}${/\w$/.test(t) ? '\\b' : ''}`);
    const mm = rx.exec(codePart);
    if (!mm) continue;
    for (let k = mm.index; k < mm.index + t.length; k++) under[k] = under[k] === 'er' ? 'er' : p.severity === 'error' ? 'er' : 'wr';
  }
  const parts: ReactNode[] = [];
  let cur: string | null = null;
  let buf = '';
  const flush = () => {
    if (buf) parts.push(cur ? <span key={parts.length} className={cur}>{buf}</span> : buf);
    buf = '';
  };
  for (let i = 0; i < line.length; i++) {
    const c = [cls[i], under[i]].filter(Boolean).join(' ');
    if (c !== cur) {
      flush();
      cur = c;
    }
    buf += line[i];
  }
  flush();
  if (probs.length) {
    const p = probs.find((x) => x.severity === 'error') ?? probs[0];
    parts.push(
      <span key="lens" className={`lens ${p.severity === 'error' ? '' : 'w'}`}>
        {problemText(p)}
        {probs.length > 1 ? ` (+${probs.length - 1} more)` : ''}
      </span>,
    );
  }
  return <>{parts.length ? parts : ' '}</>;
}

function byLine(problems: Problem[]): Map<number, Problem[]> {
  const m = new Map<number, Problem[]>();
  for (const p of problems) if (p.line) m.set(p.line, [...(m.get(p.line) ?? []), p]);
  return m;
}

function codeLines(code: string, problems: Problem[], names: Names, curLine?: number | null) {
  const lines = code.split('\n');
  const vars = new Set<string>();
  for (const l of lines) {
    const m = /^\s*for\s+([A-Za-z_]\w*)/.exec(l);
    if (m) vars.add(m[1]);
  }
  const by = byLine(problems);
  const mark = (i: number) => {
    const ps = by.get(i + 1) ?? [];
    return i + 1 === curLine ? 'cur' : ps.some((p) => p.severity === 'error') ? 'e' : ps.length ? 'w' : '';
  };
  return {
    gut: lines.map((_, i) => (
      <div key={i} className={mark(i)}>
        {i + 1}
      </div>
    )),
    hl: lines.map((l, i) => (
      <div key={i} className={`ln ${i + 1 === curLine ? 'cur' : by.get(i + 1)?.some((p) => p.severity === 'error') ? 'e' : ''}`}>
        <Line line={l} probs={by.get(i + 1) ?? []} vars={vars} names={names} />
      </div>
    )),
  };
}

/** The running sequence's code, its current line marked. */
export function CodeRead({ code, curLine, names }: { code: string; curLine: number | null; names: Names }) {
  const { gut, hl } = codeLines(code, [], names, curLine);
  return (
    <div className="sq-codebox">
      <div className="sq-codein">
        <div className="sq-gut">{gut}</div>
        <div className="sq-edw" style={{ paddingRight: 14 }}>
          <pre className="sq-hl">{hl}</pre>
        </div>
      </div>
    </div>
  );
}

const HELP: [string, string][] = [
  ['set airspeed to 15', 'A step: jumps to the value.'],
  ['set airspeed to v over 10 s', 'A ramp from the current value (also: at 1 m/s per s). The next line runs when it is done.'],
  ['set light to cyan 80', 'Switches: on, off. Lights: off, a brightness, a colour and a brightness. Percentages are plain numbers: % starts a comment.'],
  ['wait 3 s', 'Waits a time (s or min).'],
  ['wait until steady', 'Until the airspeed settles; at most 2 min unless you add (max …).'],
  ['wait until tair < 30 (max 5 min)', 'Until a condition holds; a limit is required.'],
  ['capture 10 s as "polar"', 'Averages every channel and adds one row to the table polar.'],
  ['mark "gear down"', 'A marker in the recording.'],
  ['stop "Air too warm"', 'Ends the sequence with a message.'],
  ['for v = [10 15 20] … end', 'Also for a = -4:2:12 (start:step:stop).'],
  ['if … elseif … else … end', 'Conditions: == ~= < > <= >= && || ~'],
  ['while lift < 5 (max 20 times) … end', 'Also (max 5 min).'],
  ['repeat 3 times … end', 'A number of times.'],
  ['at end … end', 'set lines that also run after STOP or a problem.'],
];

export interface CodeEditProps {
  code: string;
  problems: Problem[];
  names: Names;
  onChange: (code: string) => void;
  /** changing needs the admin PIN first: the text is read only, a tap asks for it */
  locked: boolean;
  unlock: () => void;
  /** the line to put the caret on (Check → Show), with a counter so the same line works twice */
  goto?: { line: number; n: number } | null;
}

export function CodeEdit({ code, problems, names, onChange, locked, unlock, goto }: CodeEditProps) {
  const ta = useRef<HTMLTextAreaElement>(null);
  const caret = useRef<number | null>(null);
  const [line, setLine] = useState(1);
  useLayoutEffect(() => {
    const el = ta.current;
    if (el && caret.current !== null) {
      el.setSelectionRange(caret.current, caret.current);
      caret.current = null;
    }
  });
  useLayoutEffect(() => {
    const el = ta.current;
    if (!el || !goto) return;
    const lines = el.value.split('\n');
    const pos = lines.slice(0, goto.line - 1).reduce((a, l) => a + l.length + 1, 0);
    el.focus();
    el.setSelectionRange(pos, pos + (lines[goto.line - 1]?.length ?? 0));
    setLine(goto.line);
    el.closest('.sq-codebox')?.querySelectorAll('.ln')[goto.line - 1]?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [goto]);
  const { gut, hl } = codeLines(code, problems, names);
  const at = () => {
    const el = ta.current;
    if (el) setLine(el.value.slice(0, el.selectionStart).split('\n').length);
  };
  const insert = (t: string) => {
    const el = ta.current!;
    const a = el.selectionStart;
    const v = el.value.slice(0, a) + t + el.value.slice(el.selectionEnd);
    caret.current = a + t.length;
    onChange(v);
  };
  const here = problems.filter((p) => p.line === line);
  const errs = problems.filter((p) => p.severity === 'error').length;
  return (
    <>
      <div className="sq-codebox">
        <div className="sq-codein">
          <div className="sq-gut">{gut}</div>
          <div className="sq-edw">
            <pre className="sq-hl" aria-hidden="true">
              {hl}
            </pre>
            <textarea
              ref={ta}
              className="sq-ta"
              data-keyboard="code"
              wrap="off"
              spellCheck={false}
              autoCapitalize="off"
              autoComplete="off"
              autoCorrect="off"
              aria-label="Sequence code"
              value={code}
              readOnly={locked}
              onChange={(e) => {
                onChange(e.target.value);
                at();
              }}
              onKeyUp={at}
              onClick={() => {
                at();
                if (locked) unlock();
              }}
              onKeyDown={(e) => {
                if (locked) return;
                if (e.key === 'Tab' && !e.shiftKey) {
                  e.preventDefault();
                  insert('    ');
                } else if (e.key === 'Enter') {
                  const el = e.currentTarget;
                  const cur = el.value.slice(0, el.selectionStart).split('\n').pop() ?? '';
                  const ind = /^\s*/.exec(cur)![0];
                  const opens = /^\s*(for|if|elseif|else|while|repeat|at\s+end)\b/.test(cur.replace(/%.*/, '')) && !/\bend\s*$/.test(cur);
                  e.preventDefault();
                  insert(`\n${ind}${opens ? '    ' : ''}`);
                }
              }}
            />
          </div>
        </div>
      </div>
      <div className="sq-codestat" role="status">
        {here.length ? (
          <>
            <span style={{ color: `var(--${here[0].severity === 'error' ? 'crit' : 'warn'})` }}>
              <Icon name={here[0].severity === 'error' ? 'err' : 'warn'} />
            </span>
            <span>
              Line {line}: {here.map(problemText).join(' · ')}
            </span>
          </>
        ) : errs ? (
          <span>
            Line {line} is fine. {plural(errs, 'problem')} elsewhere: see Check.
          </span>
        ) : (
          <>
            <span style={{ color: 'var(--ok)' }}>
              <Icon name="check" />
            </span>
            <span>Every name, unit and limit checks out. Switch to Blocks any time.</span>
          </>
        )}
      </div>
      <details className="sq-codehelp">
        <summary>What you can write</summary>
        <div className="tw">
          <table className="t">
            <tbody>
              {HELP.map(([c, t]) => (
                <tr key={c}>
                  <td>{c}</td>
                  <td>{t}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </>
  );
}
