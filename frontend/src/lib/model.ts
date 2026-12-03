/* Names and reference values of the model in the tunnel (D50, D51). */
import type { Constants, ModelDims } from '../api/models';

/** "Model 2 · NACA 2412", or the name alone for a model with its own values. */
export function modelTitle(c: Pick<Constants, 'model_tag' | 'model'>): string {
  return c.model_tag ? `Model ${c.model_tag} · ${c.model}` : c.model;
}

export const KIND_NAME = { airfoil: 'Airfoil section', other: 'Other model' } as const;

/** The reference values the formulas use (as backend library.reference): area in m², length in
    m, and the moment reference point's distance behind the rod or mount in m. */
export function reference(m: Pick<ModelDims, 'kind' | 'chord' | 'span' | 'pivot' | 'area' | 'ref_offset'>): { area: number; length: number; offset: number } {
  return m.kind === 'airfoil' ? { area: m.chord * m.span, length: m.chord, offset: m.chord / 4 - m.pivot } : { area: m.area, length: m.chord, offset: m.ref_offset };
}
