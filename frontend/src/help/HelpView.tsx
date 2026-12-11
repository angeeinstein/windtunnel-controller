/* The help (D66): the help screen (contents left, the article right, a search over all articles,
   deep links #help/<group>/<article>#<section>) and the help above a dialog. The articles are
   Markdown files in this folder (content.ts, README.md). */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { Icon } from '../lib/icons';
import { helpHash, useHelpReturn } from '../ui/help-nav';
import { Modal } from '../ui/Modal';
import type { Close } from '../ui/overlay-store';
import { ARTICLES, CONTENTS, search, type Article, type Hit } from './content';
import type { HelpTopic } from './contents';

/** "nodes/adding-a-node#flash-pi" → its article id and section ("" for none). */
function splitTopic(topic: string): [page: string, section: string] {
  const i = topic.indexOf('#');
  return i < 0 ? [topic, ''] : [topic.slice(0, i), topic.slice(i + 1)];
}

/** The topic of the help screen's hash (#help/nodes/adding-a-node#flash-pi), "" for the start. */
function topicOfHash(): string {
  const h = decodeURIComponent(location.hash.replace(/^#/, ''));
  return h.startsWith('help/') ? h.slice(5) : '';
}

const ORDER = CONTENTS.flatMap((g) => g.articles);

// ---------------------------------------------------------------- pieces
function Contents({ cur, onPick }: { cur: string; onPick?: (topic: string) => void }) {
  return (
    <nav className="help-toc" aria-label="Help contents">
      {CONTENTS.map(({ group, articles }) => (
        <div key={group.id} className="help-grp">
          <div className="help-gt">{group.title}</div>
          {articles.map((a) => (
            <a
              key={a.id}
              href={`#${helpHash(a.id)}`}
              className={a.id === cur ? 'on' : undefined}
              aria-current={a.id === cur ? 'page' : undefined}
              onClick={(e) => {
                if (!onPick) return;
                e.preventDefault();
                onPick(a.id);
              }}
            >
              {a.title}
            </a>
          ))}
        </div>
      ))}
    </nav>
  );
}

function SearchBox({ value, onChange, onEnter }: { value: string; onChange: (v: string) => void; onEnter: () => void }) {
  return (
    <div className="help-search">
      <Icon name="search" />
      <input
        type="search"
        value={value}
        placeholder="Search the help"
        aria-label="Search the help"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') onEnter();
          if (e.key === 'Escape' && value) {
            e.stopPropagation();
            onChange('');
          }
        }}
      />
    </div>
  );
}

function Results({ query, hits, onPick }: { query: string; hits: Hit[]; onPick: (topic: string) => void }) {
  return (
    <div className="help-results" role="region" aria-label="Search results">
      <p className="muted" role="status">
        {hits.length ? `${hits.length}${hits.length === 30 ? '+' : ''} ${hits.length === 1 ? 'place' : 'places'} mention “${query}”.` : `Nothing in the help mentions “${query}”. Try fewer or other words.`}
      </p>
      {hits.map((h) => {
        const topic = h.section.id ? `${h.article.id}#${h.section.id}` : h.article.id;
        return (
          <a
            key={topic}
            href={`#${helpHash(topic)}`}
            className="help-hit"
            onClick={(e) => {
              e.preventDefault();
              onPick(topic);
            }}
          >
            <span className="help-hit-t">
              {h.article.title}
              {h.section.id ? <span className="muted"> › {h.section.title}</span> : null}
            </span>
            <span className="help-hit-s" dangerouslySetInnerHTML={{ __html: h.snippet }} />
          </a>
        );
      })}
    </div>
  );
}

/** One article. Links between articles and to sections call `go`; links to the app's screens
    are followed on the help screen, and shown as plain words in the help above a dialog. */
function ArticleBody({ article, section, go, inDialog, nonce }: { article: Article; section: string; go: (topic: string) => void; inDialog?: boolean; nonce: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const missing = section && !article.sections.some((s) => s.id === section);
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    const el = section ? root.querySelector<HTMLElement>(`#${CSS.escape(`help-${section}`)}`) : null;
    if (el) {
      el.scrollIntoView({ block: 'start' });
      el.classList.remove('flash');
      void el.offsetWidth; // restart the highlight
      el.classList.add('flash');
    } else {
      // the top of the article: the dialog's body, the screen (main), or the page on phones
      root.closest('.mb')?.scrollTo(0, 0);
      document.getElementById('view')?.scrollTo(0, 0);
      if (!inDialog) window.scrollTo(0, 0);
    }
  }, [article.id, section, nonce, inDialog]);
  const click = (e: MouseEvent) => {
    const a = (e.target as Element).closest('a');
    if (!a) return;
    const help = a.getAttribute('data-help');
    if (help !== null) {
      e.preventDefault();
      go(help);
    } else if (inDialog && a.hasAttribute('data-app')) e.preventDefault();
  };
  return (
    <article className="help-art" ref={ref}>
      <div className="help-crumb">{article.group.title}</div>
      <h1>{article.title}</h1>
      {missing ? <div className="note warn">The section “{section}” is not in this article (any more). Here is the whole article.</div> : null}
      <div className={`help-md ${inDialog ? 'indlg' : ''}`} onClick={click} dangerouslySetInnerHTML={{ __html: article.html }} />
    </article>
  );
}

function NotFound({ topic }: { topic: string }) {
  return (
    <article className="help-art">
      <h1>Help page not found</h1>
      <p>
        There is no help page <span className="mono">{topic}</span>. It may have been renamed or not written yet. Search the help, or choose a page from the
        contents.
      </p>
    </article>
  );
}

function Home({ go }: { go: (topic: string) => void }) {
  return (
    <article className="help-art help-home">
      <h1>Help</h1>
      <p className="muted">
        How to run the tunnel, measure and set it up. The <Icon name="help" className="inl" /> button on a screen or in a dialog opens the page about it.
      </p>
      <div className="help-cards">
        {CONTENTS.map(({ group, articles }) => (
          <section key={group.id} className="panel">
            <div className="ph">
              <h2>{group.title}</h2>
            </div>
            <div className="pb">
              {articles.map((a) => (
                <a
                  key={a.id}
                  href={`#${helpHash(a.id)}`}
                  onClick={(e) => {
                    e.preventDefault();
                    go(a.id);
                  }}
                >
                  {a.title}
                </a>
              ))}
            </div>
          </section>
        ))}
      </div>
    </article>
  );
}

function OnThisPage({ article, go }: { article: Article; go: (topic: string) => void }) {
  const h2 = article.sections.filter((s) => s.depth === 2);
  if (h2.length < 2) return null;
  return (
    <nav className="help-otp" aria-label="On this page">
      <div className="help-gt">On this page</div>
      {h2.map((s) => (
        <a
          key={s.id}
          href={`#${helpHash(`${article.id}#${s.id}`)}`}
          onClick={(e) => {
            e.preventDefault();
            go(`${article.id}#${s.id}`);
          }}
        >
          {s.title}
        </a>
      ))}
    </nav>
  );
}

function PrevNext({ article, go }: { article: Article; go: (topic: string) => void }) {
  const i = ORDER.indexOf(article);
  const prev = ORDER[i - 1];
  const next = ORDER[i + 1];
  const link = (a: Article | undefined, dir: 'back' | 'next') =>
    a ? (
      <a
        href={`#${helpHash(a.id)}`}
        className={`help-pn ${dir}`}
        onClick={(e) => {
          e.preventDefault();
          go(a.id);
        }}
      >
        <span className="muted">{dir === 'back' ? 'Previous' : 'Next'}</span>
        <b>
          {dir === 'back' ? <Icon name="back" /> : null}
          {a.title}
          {dir === 'next' ? <Icon name="next" /> : null}
        </b>
      </a>
    ) : (
      <span />
    );
  return (
    <div className="help-pns">
      {link(prev, 'back')}
      {link(next, 'next')}
    </div>
  );
}

// ---------------------------------------------------------------- the screen
export default function HelpView() {
  const [topic, setTopic] = useState(topicOfHash);
  const [nonce, setNonce] = useState(0); // the same section again: scroll to it again
  const [query, setQuery] = useState('');
  const [tocOpen, setTocOpen] = useState(false);
  const back = useHelpReturn((s) => s.back);
  useEffect(() => {
    const f = () => setTopic(topicOfHash());
    window.addEventListener('hashchange', f);
    return () => window.removeEventListener('hashchange', f);
  }, []);
  const hits = useMemo(() => search(query), [query]);
  const go = (t: string) => {
    setQuery('');
    setTocOpen(false);
    if (topicOfHash() === t) setNonce((n) => n + 1);
    else location.hash = helpHash(t);
  };
  const [page, section] = splitTopic(topic);
  const article = page ? ARTICLES.get(page) : undefined;
  const searching = query.trim() !== '';

  return (
    <div className="page help">
      {back ? (
        <a className="backlink" href={back.hash}>
          <Icon name="back" />
          Back to {back.label}
        </a>
      ) : null}
      <div className="help-cols">
        <aside className="help-side">
          <SearchBox value={query} onChange={setQuery} onEnter={() => hits[0] && go(hits[0].section.id ? `${hits[0].article.id}#${hits[0].section.id}` : hits[0].article.id)} />
          {page ? (
            <button className="btn help-tocbtn" aria-expanded={tocOpen} onClick={() => setTocOpen(!tocOpen)}>
              <Icon name="seq" />
              Contents
              <Icon name={tocOpen ? 'up' : 'down'} />
            </button>
          ) : null}
          <div className={`help-tocwrap ${tocOpen ? 'open' : ''} ${!page ? 'home' : ''}`}>
            <Contents cur={page} onPick={go} />
          </div>
        </aside>
        <div className="help-main">
          {searching ? (
            <Results query={query.trim()} hits={hits} onPick={go} />
          ) : !page ? (
            <Home go={go} />
          ) : article ? (
            <>
              <ArticleBody article={article} section={section} go={go} nonce={nonce} />
              <PrevNext article={article} go={go} />
            </>
          ) : (
            <NotFound topic={page} />
          )}
        </div>
        {!searching && article ? <OnThisPage article={article} go={go} /> : null}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- above a dialog
/** The help opened from a dialog's ? button: the article above the dialog. Links between
    articles move within it; Back returns to the article before. */
export function HelpDialog({ topic, close }: { topic: HelpTopic; close: Close }) {
  const [trail, setTrail] = useState<string[]>([topic]);
  const [nonce, setNonce] = useState(0);
  const cur = trail[trail.length - 1];
  const [page, section] = splitTopic(cur);
  const article = ARTICLES.get(page);
  const go = (t: string) => {
    if (t === cur) setNonce((n) => n + 1);
    else setTrail([...trail, t]);
  };
  return (
    <Modal
      title={
        <span className="help-dlgt">
          {trail.length > 1 ? (
            <button className="iconbtn" aria-label="Back" onClick={() => setTrail(trail.slice(0, -1))}>
              <Icon name="back" />
            </button>
          ) : (
            <Icon name="help" />
          )}
          Help
        </span>
      }
      close={close}
      className="helpdlg"
      footer={
        <button className="btn pri" onClick={close}>
          Back to the dialog
        </button>
      }
    >
      {article ? <ArticleBody article={article} section={section} go={go} inDialog nonce={nonce} /> : <NotFound topic={page} />}
    </Modal>
  );
}
