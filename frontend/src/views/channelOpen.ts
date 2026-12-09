/* Opens a channel's setup dialog (D60): the built-in ones for the values they make, the scaled
   sensor and formula editors, the node and system channels' views; and the force balance's own
   setup (D65), where its load cells are chosen. */
import { createElement } from 'react';
import { useLive } from '../store/live';
import { requireAdmin } from '../ui/dialogs';
import { openOverlay } from '../ui/overlay-store';
import { BALANCE_WHY, BalanceSetupDialog } from './BalanceSetup';
import { FormulaSetup, ScaledSetup } from './ChannelEdit';
import { AirDensitySetup, AirspeedSetup, BalanceChannels, NewChannel, PlainChannel } from './ChannelBuiltins';
import { builtinOf } from './channelSetup';

export function openChannel(key: string): void {
  const c = useLive.getState().channels[key];
  const b = builtinOf(key);
  // A channel people made keeps its editor, also under a key a built-in value uses now (a formula
  // called "yaw" from before D65 must stay editable and deletable).
  if (c?.kind === 'scaled') openScaled(key);
  else if (c?.kind === 'formula') openFormula(key);
  else if (b === 'airspeed') openOverlay((close) => createElement(AirspeedSetup, { close }));
  else if (b === 'air') openOverlay((close) => createElement(AirDensitySetup, { close }));
  else if (b === 'balance') openOverlay((close) => createElement(BalanceChannels, { close }));
  else if (c) openOverlay((close) => createElement(PlainChannel, { close, k: key }));
}

/** A scaled sensor: an existing one by its key, or a new one (from `input`, a node channel). */
export function openScaled(key: string | null, input?: string): void {
  const open = () => openOverlay((close) => createElement(ScaledSetup, { close, k: key, input }));
  if (key) open();
  else requireAdmin(open, 'Adding a channel needs the admin PIN.');
}

export function openFormula(key: string | null): void {
  const open = () => openOverlay((close) => createElement(FormulaSetup, { close, k: key }));
  if (key) open();
  else requireAdmin(open, 'Adding a channel needs the admin PIN.');
}

export function openNewChannel(): void {
  requireAdmin(() => openOverlay((close) => createElement(NewChannel, { close })), 'Adding a channel needs the admin PIN.');
}

/** The force balance's setup: its cells, mounting and model point, and the sign check. */
export function openBalanceSetup(): void {
  requireAdmin(() => openOverlay((close) => createElement(BalanceSetupDialog, { close })), BALANCE_WHY);
}
