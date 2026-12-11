/* The help's table of contents: the groups in their order, and in each the articles in their
   order. An article `nodes/adding-a-node` is the file nodes/adding-a-node.md next to this one;
   its title is the file's first line (# Title). A group without articles is not shown.
   Adding an article: write the .md file and add its name to its group here (README.md).
   Plain data, no Vite imports: scripts/check-help.mjs reads it too. */

export interface HelpGroup {
  id: string;
  title: string;
  articles: readonly string[];
}

export const GROUPS = [
  { id: 'start', title: 'Getting started', articles: ['what-is-what', 'first-measurement', 'screens'] },
  { id: 'tunnel', title: 'Running the tunnel', articles: ['fan-control', 'stop-and-safety', 'zero-and-tare', 'alarms'] },
  { id: 'measuring', title: 'Measuring', articles: ['runs', 'plots', 'data-export', 'usb-stick'] },
  { id: 'balance', title: 'Model and force balance', articles: ['models', 'balance-setup', 'sign-check', 'quick-calibration', 'full-calibration', 'nominal-and-accuracy'] },
  { id: 'sequences', title: 'Sequences', articles: ['first-sequence', 'examples', 'language', 'results'] },
  { id: 'nodes', title: 'Nodes', articles: ['adding-a-node', 'configuring', 'drivers', 'pins', 'outputs', 'firmware-updates'] },
  { id: 'channels', title: 'Channels and formulas', articles: ['channels', 'scaled-sensors', 'formulas'] },
  { id: 'calibration', title: 'Calibration', articles: ['airspeed', 'fan-output', 'controller-tuning'] },
  { id: 'system', title: 'System', articles: ['updates', 'network', 'pin-and-access', 'clock-and-power', 'storage'] },
  { id: 'troubleshooting', title: 'Troubleshooting', articles: ['common-problems', 'logs-and-info'] },
] as const satisfies readonly HelpGroup[];

type Group = (typeof GROUPS)[number];

/** "nodes/adding-a-node": an article that exists. */
export type ArticleId = Group extends infer G ? (G extends { id: infer I extends string; articles: readonly (infer A extends string)[] } ? `${I}/${A}` : never) : never;

/** What a help button or a help: link points at: an article, or a section of it
    ("nodes/adding-a-node#flash-pi"). The article is checked by TypeScript, the section by
    scripts/check-help.mjs (npm run lint). */
export type HelpTopic = ArticleId | `${ArticleId}#${string}`;
