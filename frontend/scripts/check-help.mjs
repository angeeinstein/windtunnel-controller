#!/usr/bin/env node
// Checks the in-app help (src/help, D66) so that no help button or link leads nowhere:
//   * every article in contents.ts has its .md file, starting with "# Title", and every .md
//     file in a group folder is listed in contents.ts;
//   * every help topic in the code (<HelpButton topic="…">, <Modal help="…">) and every
//     help: or #section link in an article names an article and a section that exist;
//   * every picture an article shows exists in src/help/img, and every picture there is used;
//   * no other kind of link (relative .md links do not work in the app).
// Run by `npm run lint`. Needs Node 22.18 or newer (it reads the TypeScript files directly).
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Lexer, walkTokens } from 'marked';
import { GROUPS } from '../src/help/contents.ts';
import { assignHeadingIds } from '../src/help/anchors.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC = join(ROOT, 'src');
const HELP = join(SRC, 'help');
const problems = [];
const problem = (where, text) => problems.push(`${where}: ${text}`);

// ---- the articles and their sections
const articles = new Map(); // "nodes/adding-a-node" → { file, sections: Set, links: [], images: [] }
for (const g of GROUPS) {
  for (const a of g.articles) {
    const id = `${g.id}/${a}`;
    const file = join(HELP, g.id, `${a}.md`);
    if (!existsSync(file)) {
      problem('src/help/contents.ts', `${id} is listed, but ${relative(ROOT, file)} does not exist`);
      continue;
    }
    const src = readFileSync(file, 'utf8');
    if (!/^# \S/.test(src)) problem(relative(ROOT, file), 'the first line must be the title: "# Title"');
    const tokens = new Lexer({ gfm: true }).lex(src);
    // as content.ts does it: the title (the first line) is not a section
    const first = tokens.findIndex((t) => t.type !== 'space');
    const body = first >= 0 && tokens[first].type === 'heading' && tokens[first].depth === 1 ? tokens.slice(first + 1) : tokens;
    const sections = new Set(assignHeadingIds(body).map((h) => h.id));
    const links = [];
    const images = [];
    walkTokens(tokens, (t) => {
      if (t.type === 'link') links.push(t.href);
      if (t.type === 'image') images.push(t.href);
    });
    articles.set(id, { file: relative(ROOT, file), sections, links, images });
  }
}
for (const g of readdirSync(HELP, { withFileTypes: true })) {
  if (!g.isDirectory() || g.name === 'img') continue;
  for (const f of readdirSync(join(HELP, g.name))) {
    if (f.endsWith('.md') && !articles.has(`${g.name}/${f.slice(0, -3)}`) && existsSync(join(HELP, g.name, f)))
      problem(`src/help/${g.name}/${f}`, 'not listed in src/help/contents.ts, so the help does not show it');
  }
}

/** Whether "group/article#section" (or "group/article") exists; else what is wrong. */
function resolve(topic) {
  const [page, section] = topic.split('#');
  const a = articles.get(page);
  if (!a) return `there is no article "${page}"`;
  if (section !== undefined && !a.sections.has(section)) return `"${page}" has no section "#${section}" (it has: ${[...a.sections].join(', ')})`;
  return null;
}

// ---- links and pictures in the articles
const usedImages = new Set();
for (const [id, a] of articles) {
  for (const href of a.links) {
    let why = null;
    if (href.startsWith('help:')) why = resolve(href.slice(5));
    else if (href.startsWith('#')) why = resolve(`${id}${href}`);
    else if (href.startsWith('app:')) why = /^[a-z]+([?].*)?$/.test(href.slice(4)) ? null : 'an app link is app:<screen>, e.g. app:nodes';
    else if (!/^https?:\/\//.test(href)) why = 'use help:<group>/<article>#<section>, #<section>, app:<screen> or an https:// address';
    if (why) problem(a.file, `link "${href}": ${why}`);
  }
  for (const src of a.images) {
    if (!/^img\/[\w.-]+\.(png|webp|svg|jpg)$/.test(src)) problem(a.file, `picture "${src}": write img/<name>.png (or .webp, .svg, .jpg)`);
    else if (!existsSync(join(HELP, src))) problem(a.file, `picture "${src}" does not exist`);
    usedImages.add(src);
  }
}
if (existsSync(join(HELP, 'img'))) {
  for (const f of readdirSync(join(HELP, 'img'))) {
    if (!usedImages.has(`img/${f}`)) problem(`src/help/img/${f}`, 'no article shows it: remove it (and its entry in scripts/help-shots.mjs)');
  }
}

// ---- help topics in the code
function* sources(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* sources(p);
    else if (/\.tsx?$/.test(e.name)) yield p;
  }
}
const TOPIC = /\b(?:topic|help)=(?:"([^"]*)"|'([^']*)'|\{\s*['"`]([^'"`]*)['"`]\s*\})/g;
let buttons = 0;
for (const file of sources(SRC)) {
  if (file.startsWith(HELP)) continue;
  const text = readFileSync(file, 'utf8');
  for (const m of text.matchAll(TOPIC)) {
    const topic = m[1] ?? m[2] ?? m[3];
    buttons += 1;
    const why = resolve(topic);
    if (why) problem(`${relative(ROOT, file)}:${text.slice(0, m.index).split('\n').length}`, `help topic "${topic}": ${why}`);
  }
}

if (problems.length) {
  console.error(`The help has ${problems.length} problem${problems.length === 1 ? '' : 's'}:`);
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}
console.log(`Help: ${articles.size} articles, ${buttons} help buttons, ${usedImages.size} pictures, every link found.`);
