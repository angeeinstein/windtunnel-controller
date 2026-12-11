/* The "?" button beside a screen's or a dialog's title (D66). On a screen it opens the help
   screen at the topic, with a link back; in a dialog it opens the help above the dialog, which
   stays as it was (closing the help returns to it). */
import { lazy, Suspense, useContext } from 'react';
import type { HelpTopic } from '../help/contents';
import { Icon } from '../lib/icons';
import { openHelpScreen } from './help-nav';
import { openOverlay, OverlayId } from './overlay-store';

const HelpDialog = lazy(() => import('../help/HelpView').then((m) => ({ default: m.HelpDialog })));

export function openHelpDialog(topic: HelpTopic): void {
  openOverlay((close) => (
    <Suspense fallback={null}>
      <HelpDialog topic={topic} close={close} />
    </Suspense>
  ));
}

/** `topic`: "nodes/adding-a-node" or a section of it, "nodes/adding-a-node#flash-pi".
    `about`: what the help is about, for screen readers ("Help: adding a node"); by default the
    article's name. */
export function HelpButton({ topic, about }: { topic: HelpTopic; about?: string }) {
  const inDialog = useContext(OverlayId) !== null;
  const what = about ?? topic.split('#')[0].split('/')[1].replace(/-/g, ' ');
  return (
    <button
      type="button"
      className="helpbtn"
      aria-label={`Help: ${what}`}
      title={`Help: ${what}`}
      onClick={() => (inDialog ? openHelpDialog(topic) : openHelpScreen(topic))}
    >
      <Icon name="help" />
    </button>
  );
}
