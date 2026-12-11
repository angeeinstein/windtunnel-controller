/* Opening the help (D66): the help screen at #help/<group>/<article>#<section>, with a way back to
   the screen the help button was on; from a dialog, the help opens above it instead (HelpDialog),
   so the dialog and what was entered in it stay as they were. */
import { create } from 'zustand';
import type { HelpTopic } from '../help/contents';

/** The screens' names, for "Back to Nodes". */
const SCREENS: Record<string, string> = {
  tunnel: 'Tunnel',
  model: 'Model',
  data: 'Data',
  sequences: 'Sequences',
  channels: 'Channels',
  calibration: 'Calibration',
  nodes: 'Nodes',
  system: 'System',
};

interface HelpReturn {
  /** the screen the help was opened from: its hash and name */
  back: { hash: string; label: string } | null;
}

export const useHelpReturn = create<HelpReturn>(() => ({ back: null }));

/** The location hash of a topic: "help/nodes/adding-a-node#flash-pi". */
export const helpHash = (topic: string): string => `help/${topic}`;

/** Opens the help screen at a topic, remembering the screen it was opened from. */
export function openHelpScreen(topic: HelpTopic): void {
  const hash = location.hash || '#tunnel';
  const route = hash.slice(1).split(/[?/#]/)[0];
  if (route !== 'help') useHelpReturn.setState({ back: { hash, label: SCREENS[route] ?? 'the screen' } });
  location.hash = helpHash(topic);
}

// Leaving the help for any screen (the back link, the navigation, a link) forgets the way back.
window.addEventListener('hashchange', () => {
  if (!location.hash.startsWith('#help')) useHelpReturn.setState({ back: null });
});
