/* The value cards beside the plots (mockup WT.views.tunnel): each channel's 5 s mean, its spread
   and rate; a tap opens its plot. Channels whose accuracy is not yet checked are marked rough;
   the balance's forces and moments are marked nominal until it is calibrated with weights (D65). */
import type { CSSProperties, ReactNode } from 'react';
import { openPlot } from '../chart/PlotDialog';
import { fromBalance, NOMINAL_TEXT, useBalance } from '../lib/balance';
import { nodeDown } from '../lib/channels';
import { chanUnit, fmt } from '../lib/format';
import { useNow } from '../lib/hooks';
import { useLive } from '../store/live';

/** A channel key, and whether its card is the smaller kind. */
export type Card = [string, boolean];

// The balance measures the moment only roughly until it has been checked on the tunnel (D51,
// docs/hardware/force-balance.md): on every screen its cards say so.
const ROUGH = ['moment', 'cm'];

/** extra: more cards after the value cards (the Tunnel screen's output controls). */
export function ValueCards({ cards, extra }: { cards: Card[]; extra?: ReactNode }) {
  useNow(450); // the mockup refreshes the cards about twice a second
  const { values, channels, nodes } = useLive.getState();
  const bal = useBalance((s) => s.info);
  const nominal = bal?.state === 'nominal' ? Object.values(bal.channels) : [];
  return (
    <div className="vals">
      {cards.map(([k, small]) => {
        const c = channels[k];
        if (!c) return null;
        const val = values[k];
        const x = val?.stats;
        const stale = !val?.fresh || !x || !x.n || x.mean === null;
        const isV = k === 'airspeed';
        const { unit, factor } = chanUnit(c);
        const down = nodeDown(k, channels, nodes);
        let pill: [string, string, string?] | null = null;
        if (down) pill = ['node offline', 'crit'];
        else if (isV && !stale && x!.mean! < 3 && x!.mean! > 0.2) pill = ['low confidence', 'warn'];
        else if (c.kind === 'formula' && (stale || val?.st === 7)) pill = ['needs flow', ''];
        else if (nominal.length && fromBalance(k, channels, nominal)) pill = ['nominal', 'warn', NOMINAL_TEXT];
        else if (ROUGH.includes(k)) pill = ['rough', 'warn'];
        const dig = c.digits;
        return (
          <div
            key={k}
            className={`panel val ${small ? 'small' : ''} ${stale ? 'stale' : ''}`}
            style={{ '--c': `var(${c.color || '--line'})` } as CSSProperties}
            role="button"
            tabIndex={0}
            data-card={k}
            onClick={() => openPlot([k], null, 120)}
            onKeyDown={(e) => e.key === 'Enter' && openPlot([k], null, 120)}
          >
            <div className="n">
              {c.label}
              {pill ? (
                <span className={`pill ${pill[1]}`} title={pill[2]}>
                  {pill[0]}
                </span>
              ) : null}
            </div>
            <div>
              <span className="v">{stale ? '—' : fmt(x!.mean! * factor, dig)}</span>
              {isV ? (stale ? null : <span className="u">{unit}</span>) : <span className="u">{unit}</span>}
            </div>
            <div className="q">
              {stale ? (
                'no data'
              ) : (
                <>
                  ± {fmt((x!.sd ?? 0) * factor, dig + (dig < 2 ? 1 : 0))}
                  <br />
                  <span className="faint">5 s · {fmt(x!.rate, 0)} Hz</span>
                </>
              )}
            </div>
          </div>
        );
      })}
      {extra}
    </div>
  );
}
