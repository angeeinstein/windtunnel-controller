/* The ids of an article's headings, for deep links (#help/nodes/adding-a-node#flash-pi). A
   heading may give its own id at its end, `## Flashing over the Pi's USB {#flash-pi}`, which
   stays the same when the words change: use one wherever code or another article links to the
   section. Without one the id is made from the words ("Flashing over the Pi's USB" →
   "flashing-over-the-pis-usb"); a second heading with the same words gets "-2".
   Shared by the help screen and scripts/check-help.mjs, so both find the same ids. */
import type { Token, Tokens } from 'marked';

const EXPLICIT = /\s*\{#([a-z0-9][a-z0-9-]*)\}\s*$/;

/** Plain words of a heading's Markdown: no code marks, emphasis or link targets. */
export function plainHeading(md: string): string {
  return md
    .replace(EXPLICIT, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_]/g, '')
    .trim();
}

export function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/['’]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'section'
  );
}

export interface HeadingInfo {
  depth: number;
  /** the heading's plain words */
  title: string;
  id: string;
}

/** Gives every top-level heading token its id (`token.id`) and takes an explicit `{#id}` off
    its text; returns the headings in order. */
export function assignHeadingIds(tokens: Token[]): HeadingInfo[] {
  const used = new Map<string, number>();
  const out: HeadingInfo[] = [];
  for (const t of tokens) {
    if (t.type !== 'heading') continue;
    const h = t as Tokens.Heading & { id?: string };
    const m = EXPLICIT.exec(h.text);
    if (m) {
      h.text = h.text.replace(EXPLICIT, '');
      const last = h.tokens[h.tokens.length - 1];
      if (last && 'text' in last && typeof last.text === 'string') {
        last.text = last.text.replace(EXPLICIT, '');
        last.raw = last.raw.replace(EXPLICIT, '');
      }
    }
    const title = plainHeading(h.text);
    const base = m ? m[1] : slugify(title);
    const n = (used.get(base) ?? 0) + 1;
    used.set(base, n);
    h.id = n === 1 ? base : `${base}-${n}`;
    out.push({ depth: h.depth, title, id: h.id });
  }
  return out;
}
