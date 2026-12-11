/* The outputs on the nodes, as the backend lists them (GET /api/outputs; D57), and as the
   screens show them (RGB LEDs as one light, D58). */
import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { OutputInfo } from '../api/models';
import { useLive } from '../store/live';

/** The outputs of all adopted nodes, loaded again whenever one changes (outputs.changed). */
export function useOutputs(): { outputs: OutputInfo[] | null; roles: Record<string, string> } {
  const version = useLive((s) => s.outputsVersion);
  // Loaded again when a node comes or goes, is adopted, renamed or reconfigured: its outputs,
  // their names and limits come from its configuration.
  const nodesOnline = useLive((s) =>
    s.nodes.map((n) => `${n.device_id}:${n.online}:${n.adopted}:${n.alias}:${n.name}:${JSON.stringify(n.config?.components ?? [])}`).join('|'),
  );
  const [data, setData] = useState<{ outputs: OutputInfo[] | null; roles: Record<string, string> }>({ outputs: null, roles: {} });
  useEffect(() => {
    let live = true;
    api
      .get('/api/outputs')
      .then((r) => live && setData(r))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [version, nodesOnline]);
  return data;
}

/** The angles of attack a model set by hand can have (also the range the Model screen draws). */
export const HAND_AOA = { min: -20, max: 25 } as const;

/** The angles of attack the screens offer: the range of the servo that moves the model (within
    the ±90° the server takes), else HAND_AOA. One rule for the Tunnel, Model and Channels screens. */
export const aoaRange = (servo: OutputInfo | null): { min: number; max: number } =>
  servo ? { min: Math.max(-90, servo.min ?? HAND_AOA.min), max: Math.min(90, servo.max ?? HAND_AOA.max) } : HAND_AOA;

/** The servo that moves the model (the output with the role "aoa", D57; null: set by hand), and
    the angles the screens offer. */
export function useAoa(): { servo: OutputInfo | null; min: number; max: number } {
  const { outputs, roles } = useOutputs();
  const servo = (outputs ?? []).find((o) => o.kind === 'angle' && o.key === roles.aoa) ?? null;
  return { servo, ...aoaRange(servo) };
}

/** The three outputs of RGB LEDs (driver rgb_led), shown as one light. */
export const LIGHT_PARTS = ['level', 'hue', 'sat'] as const;

/** RGB LEDs on the screens: one control for their brightness (level), hue and saturation. */
export interface LightInfo {
  kind: 'light';
  key: string; // "<alias>.<component>"
  node: string;
  node_name: string;
  component: string;
  online: boolean;
  dashboard: boolean;
  level: OutputInfo;
  hue: OutputInfo;
  sat: OutputInfo;
}

export type Control = OutputInfo | LightInfo;

/** The outputs as the screens show them: RGB LEDs' three outputs become one light. */
export function controlsOf(outputs: OutputInfo[]): Control[] {
  const out: Control[] = [];
  for (const o of outputs) {
    if (o.driver !== 'rgb_led') {
      out.push(o);
      continue;
    }
    if (o.channel !== 'level') continue;
    const part = (ch: string) => outputs.find((x) => x.node === o.node && x.component === o.component && x.channel === ch);
    const hue = part('hue');
    const sat = part('sat');
    if (!hue || !sat) continue;
    out.push({
      kind: 'light',
      key: o.key.slice(0, -'.level'.length),
      node: o.node,
      node_name: o.node_name,
      component: o.component,
      online: o.online,
      dashboard: o.dashboard,
      level: o,
      hue,
      sat,
    });
  }
  return out;
}
