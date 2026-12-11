/* The help articles, bundled from the Markdown files in this folder (so the help works without
   internet and matches the installed version), rendered to HTML once, and a small index to
   search them. Conventions for authors: README.md. Only the help screen and the help dialog
   load this module (a chunk of its own). */
import { Marked, Renderer, type Token, type Tokens } from 'marked';
import { assignHeadingIds, plainHeading } from './anchors';
import { GROUPS, type HelpGroup } from './contents';

const SOURCES = import.meta.glob<string>('./*/*.md', { query: '?raw', import: 'default', eager: true });
const IMAGES = import.meta.glob<string>('./img/*.{png,webp,svg,jpg}', { query: '?url', import: 'default', eager: true });

export interface Section {
  /** '' for the text before the first heading */
  id: string;
  title: string;
  depth: number;
  /** plain words, for the search */
  text: string;
}

export interface Article {
  /** "nodes/adding-a-node" */
  id: string;
  group: HelpGroup;
  title: string;
  html: string;
  sections: Section[];
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const CALLOUT = /^\*\*(Note|Tip|Warning):\*\*/;
const CALLOUT_ICON: Record<string, string> = {
  note: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.5v.5"/>',
  tip: '<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9c.6.4 1 1.1 1 1.8V16h5v-.3c0-.7.4-1.4 1-1.8A6 6 0 0 0 12 3z"/>',
  warning: '<path d="M12 3.5L22 20.5H2z"/><path d="M12 10v4.5M12 17.5v.5"/>',
};
const svg = (paths: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

/** The renderer for one article (`id`): links and images resolved, headings with their ids. */
function rendererFor(id: string): Renderer {
  const r = new Renderer();
  const base = new Renderer();
  r.heading = function ({ tokens, depth, ...rest }: Tokens.Heading) {
    const hid = (rest as { id?: string }).id ?? '';
    const inner = this.parser.parseInline(tokens);
    const link = `<a class="hanchor" href="#help/${id}#${hid}" data-help="${id}#${hid}" aria-label="Link to this section">#</a>`;
    return `<h${depth} id="help-${hid}">${inner}${link}</h${depth}>\n`;
  };
  r.link = function ({ href, title, tokens }: Tokens.Link) {
    const inner = this.parser.parseInline(tokens);
    const t = title ? ` title="${esc(title)}"` : '';
    if (href.startsWith('help:')) {
      const topic = href.slice(5);
      return `<a href="#help/${esc(topic)}" data-help="${esc(topic)}"${t}>${inner}</a>`;
    }
    if (href.startsWith('#')) return `<a href="#help/${id}${esc(href)}" data-help="${id}${esc(href)}"${t}>${inner}</a>`;
    if (href.startsWith('app:')) {
      const screen = href.slice(4);
      return `<a class="applink" href="#${esc(screen)}" data-app="${esc(screen)}"${t}>${inner}</a>`;
    }
    if (/^https?:\/\//.test(href)) return `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer"${t}>${inner}</a>`;
    // anything else is a mistake (scripts/check-help.mjs reports it): shown as plain text
    return `<span class="badlink">${inner}</span>`;
  };
  r.image = ({ href, title, text }: Tokens.Image) => {
    const url = IMAGES[`./${href}`];
    if (!url) return `<span class="badlink">[missing picture ${esc(href)}]</span>`;
    return `<img src="${url}" alt="${esc(text)}"${title ? ` title="${esc(title)}"` : ''} loading="lazy">`;
  };
  r.paragraph = function (token: Tokens.Paragraph) {
    // A picture on its own line is a figure, with its title as the caption.
    const only = token.tokens.length === 1 && token.tokens[0].type === 'image' ? (token.tokens[0] as Tokens.Image) : null;
    if (only) return `<figure>${this.parser.parseInline(token.tokens)}${only.title ? `<figcaption>${esc(only.title)}</figcaption>` : ''}</figure>\n`;
    return base.paragraph.call(this, token);
  };
  r.blockquote = function (token: Tokens.Blockquote) {
    const m = CALLOUT.exec(token.text);
    const inner = this.parser.parse(token.tokens);
    if (!m) return `<blockquote>${inner}</blockquote>\n`;
    const kind = m[1].toLowerCase();
    return `<div class="callout ${kind}">${svg(CALLOUT_ICON[kind])}<div>${inner}</div></div>\n`;
  };
  r.table = function (token: Tokens.Table) {
    return `<div class="tw">${base.table.call(this, token)}</div>\n`;
  };
  return r;
}

/** The words of tokens, without Markdown. */
function plain(tokens: Token[]): string {
  let s = '';
  for (const t of tokens) {
    if (t.type === 'table') {
      const tb = t as Tokens.Table;
      s += [tb.header, ...tb.rows].map((row) => row.map((c) => plain(c.tokens)).join(' ')).join(' ') + ' ';
    } else if (t.type === 'list') {
      s += (t as Tokens.List).items.map((i) => plain(i.tokens)).join(' ') + ' ';
    } else if ('tokens' in t && Array.isArray(t.tokens)) {
      s += plain(t.tokens) + (t.type === 'paragraph' || t.type === 'blockquote' ? ' ' : '');
    } else if (t.type === 'code' || t.type === 'codespan' || t.type === 'text' || t.type === 'escape') {
      s += (t as { text: string }).text + (t.type === 'code' ? ' ' : '');
    } else if (t.type === 'space' || t.type === 'br' || t.type === 'hr') s += ' ';
  }
  return s.replace(/\s+/g, ' ');
}

function build(): Map<string, Article> {
  const out = new Map<string, Article>();
  for (const group of GROUPS as readonly HelpGroup[]) {
    for (const name of group.articles) {
      const id = `${group.id}/${name}`;
      const src = SOURCES[`./${id}.md`];
      if (src === undefined) continue; // scripts/check-help.mjs reports it; the screen says "not found"
      const md = new Marked({ gfm: true, renderer: rendererFor(id) });
      const tokens = md.lexer(src);
      let title = name;
      const first = tokens.findIndex((t) => t.type !== 'space');
      if (first >= 0 && tokens[first].type === 'heading' && (tokens[first] as Tokens.Heading).depth === 1) {
        title = plainHeading((tokens[first] as Tokens.Heading).text);
        tokens.splice(0, first + 1);
      }
      assignHeadingIds(tokens);
      const sections: Section[] = [{ id: '', title, depth: 1, text: '' }];
      for (const t of tokens) {
        if (t.type === 'heading') {
          const h = t as Tokens.Heading & { id: string };
          sections.push({ id: h.id, title: plain(h.tokens).trim(), depth: h.depth, text: '' });
        } else sections[sections.length - 1].text += plain([t]);
      }
      out.set(id, { id, group, title, html: md.parser(tokens), sections });
    }
  }
  return out;
}

export const ARTICLES = build();

/** The groups that have articles, each with them in order. */
export const CONTENTS: { group: HelpGroup; articles: Article[] }[] = (GROUPS as readonly HelpGroup[])
  .map((group) => ({ group, articles: group.articles.map((a) => ARTICLES.get(`${group.id}/${a}`)).filter((a): a is Article => !!a) }))
  .filter((g) => g.articles.length);

// ---------------------------------------------------------------- search
export interface Hit {
  article: Article;
  section: Section;
  /** HTML: the words around the match, the query's words marked */
  snippet: string;
}

const norm = (s: string) => s.toLowerCase();

/** Sections whose title, heading or text hold every word of the query, best first. */
export function search(query: string, limit = 30): Hit[] {
  const words = norm(query).split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const hits: (Hit & { score: number })[] = [];
  for (const article of ARTICLES.values()) {
    const at = norm(article.title);
    for (const section of article.sections) {
      const ht = norm(section.title);
      const tx = norm(section.text);
      if (!words.every((w) => at.includes(w) || ht.includes(w) || tx.includes(w))) continue;
      let score = section.id === '' ? 1 : 0;
      for (const w of words) score += (at.includes(w) ? 6 : 0) + (ht.includes(w) ? 8 : 0) + Math.min(3, tx.split(w).length - 1);
      hits.push({ article, section, snippet: snippet(section.text, words), score });
    }
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

function snippet(text: string, words: string[]): string {
  const low = norm(text);
  const at = words.map((w) => low.indexOf(w)).filter((i) => i >= 0);
  const pos = at.length ? Math.min(...at) : 0;
  let a = Math.max(0, pos - 70);
  let b = Math.min(text.length, pos + 150);
  if (a > 0) a = text.indexOf(' ', a) + 1 || a;
  if (b < text.length) b = text.lastIndexOf(' ', b) || b;
  const piece = text.slice(a, b).trim();
  const re = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  const marked = piece
    .split(re)
    .map((part, i) => (i % 2 ? `<mark>${esc(part)}</mark>` : esc(part)))
    .join('');
  return `${a > 0 ? '… ' : ''}${marked}${b < text.length ? ' …' : ''}`;
}
