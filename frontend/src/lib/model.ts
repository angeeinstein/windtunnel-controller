import type { Constants } from '../api/models';

/** "Airfoil 2 · NACA 2412", or the name alone for a model with its own values. */
export function modelTitle(c: Pick<Constants, 'airfoil' | 'model'>): string {
  return c.airfoil ? `Airfoil ${c.airfoil} · ${c.model}` : c.model;
}
