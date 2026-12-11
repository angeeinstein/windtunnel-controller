# Writing the in-app help

The help screen of the app (D66 in `docs/06-decisions.md`) shows the Markdown articles in this
folder. They are bundled into the frontend, so the help works on the tunnel without internet and
always describes the installed version. This file is for authors; the app does not show it.

## Where things are

```
help/
  contents.ts            the groups, their order and their articles (one line per article)
  <group>/<article>.md   one article, e.g. nodes/adding-a-node.md
  img/<name>.webp        the pictures, made by scripts/help-shots.mjs
  anchors.ts             how headings get their ids (shared with the check)
  content.ts             loads and renders the articles, and the search
  HelpView.tsx           the help screen and the help above a dialog
```

The groups: `start` Getting started, `tunnel` Running the tunnel, `measuring` Measuring,
`balance` Model and force balance, `sequences` Sequences, `nodes` Nodes, `channels` Channels and
formulas, `calibration` Calibration, `system` System, `troubleshooting` Troubleshooting. A group
without articles is not shown.

## Adding an article

1. Write `<group>/<article>.md`. The file name is the article's id: small letters and dashes,
   e.g. `sequences/writing-a-sequence.md`.
2. Add its name to its group in `contents.ts`, where it should appear:
   `{ id: 'sequences', title: 'Sequences', articles: ['writing-a-sequence'] }`.
3. Point the screen's or dialog's help button at it (see *Help buttons*).
4. Run `npm run lint`: it checks every article, link, picture and help button.

## How an article looks

* **Line 1 is the title:** `# Exporting data`. Short, the task or the thing ("Adding a node",
  "STOP and what stops by itself").
* **Then one paragraph: what this is for**, in plain words for someone who has never used it.
* **Then sections** (`##`, and `###` below them if needed), each a task or a question:
  "Export a file", "What to export", "If something goes wrong". Inside:
  * numbered steps for what to do, one action per step, the button names in **bold** as they
    appear on the screen;
  * what you should see afterwards;
  * pitfalls, and a table *What you see | What to do* at the end of the article.
* **Accurate, not invented.** Read the code (`src/views/…`, `backend/windtunnel/…`) and
  `docs/` before writing what something does. Write numbers the code uses (60 s, 5 s, 40 %).
* **Plain words**, as in the rest of the app: short sentences, "you", no jargon where a common
  word does; English only. Name the screen and the button exactly as the app shows them.
* **Link only to articles that exist.** No "coming soon" pages.

### Headings and their ids

Every `##` and `###` heading can be linked to. Give a heading that is linked from code or from
another article a fixed id at its end, so the link survives a change of the words:

```markdown
## Flash a node plugged into the Pi {#flash-pi}
```

Without `{#…}` the id is made from the words (`## The node's LED` → `the-nodes-led`).

### Links

| To | Write | Example |
|---|---|---|
| another article | `help:<group>/<article>` | `[Adding a node](help:nodes/adding-a-node)` |
| a section of another article | `help:<group>/<article>#<id>` | `[flashing](help:nodes/adding-a-node#flash-pi)` |
| a section of this article | `#<id>` | `[What to export](#range)` |
| a screen of the app | `app:<screen>` | `[Nodes](app:nodes)`: opens the Nodes screen |
| the internet | `https://…` | opens in a new tab (the tunnel often has no internet) |

Relative links to `.md` files do not work in the app; the check reports them. In the help
above a dialog, `app:` links show as plain words (the dialog stays open).

### Notes and warnings

A quote that starts with a bold label becomes a coloured box:

```markdown
> **Note:** Downloading streams the file: nothing is stored on the Pi.

> **Tip:** Use *Every 0.1 s* for results and plots.

> **Warning:** The emergency stop is the NOT-AUS on the drive cabinet.
```

Use *Warning* only where a mistake can hurt someone, damage something or lose data.

### Tables, code

Tables (GitHub style) scroll sideways on phones; keep them to two to four columns. Code and
commands in fenced blocks with three backticks; names of columns, files and keys in
`backticks`.

### Pictures

```markdown
![What the picture shows, for screen readers](img/export-dialog.webp "The caption under it")
```

* A picture on a line of its own becomes a figure; its title (in quotes) is the caption.
* Only pictures in `img/`, referred to as `img/<name>.webp`. A picture that no article shows is
  reported by the check: remove it.
* Use a picture where it shows something words cannot: what a dialog looks like, where a
  button is. One or two per article; screenshots of a dialog rather than the whole screen.

## Screenshots

Screenshots are made by `scripts/help-shots.mjs`, never by hand, so they can be made again
when a screen changes. Each one is an entry in its `SHOTS` list: the name (the file
`img/<name>.webp`), the screen, the window size, steps (click, wait for, fill, select), and
the part of the page to cut out (a CSS selector). They are taken from the demo, in the light theme, at one
pixel per pixel, and saved as lossless WebP (about 20 to 110 kB each).

To make them:

```sh
cd frontend && npm run build
cd backend && WT_MODE=dev WT_DATA_DIR=/tmp/wt-help WT_PORT=8861 .venv/bin/windtunnel-backend serve
# in another terminal:
cd frontend && npm run help-shots                    # all of them
cd frontend && npm run help-shots -- export-dialog    # only some
```

Look at each new picture before committing it. A change to a screen that an article shows
makes its screenshot again in the same pull request.

## Help buttons

Every screen and larger dialog has a **?** button that opens its article:

* on a screen, beside the title: `<HelpButton topic="nodes/adding-a-node" />` (from
  `src/ui/HelpButton.tsx`); it opens the help screen with a link back;
* in a dialog, through the Modal: `<Modal title="Add node" help="nodes/adding-a-node#flash-pi" …>`;
  it opens the help above the dialog, which stays as it was.

The topic is `<group>/<article>` or `<group>/<article>#<id>`. TypeScript accepts only articles
listed in `contents.ts`; `npm run lint` (`scripts/check-help.mjs`) checks the section too.
Screens that have no article of their own yet point at their section in
`start/screens` ("The screens at a glance"): when you write the article for one, point its
button at the new article.

Deep links work in the address bar too: `http://windtunnel.local/#help/nodes/adding-a-node#flash-pi`.
