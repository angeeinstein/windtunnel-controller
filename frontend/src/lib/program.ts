/* Speed programs (Sequences): what a step does, and pausing or stopping the running one.
   Shared by the Sequences screen and the Tunnel screen's program strip. */
import { api, errorMessage } from '../api/client';
import type { Run, SequenceStatus, SequenceStep } from '../api/models';
import { toast } from '../ui/overlay-store';
import { fmt, vconv, vunit } from './format';

const fail = (e: unknown) => toast(errorMessage(e), 'err');

/** "Hold" or "Ramp". */
export const stepKind = (st: SequenceStep): string => (st.type === 'hold' ? 'Hold' : 'Ramp');

/** "10.0 m/s" or "5.0 → 15.0 m/s", in the selected unit. */
export const stepSpeed = (st: SequenceStep): string =>
  st.type === 'hold' ? `${fmt(vconv(st.v), 1)} ${vunit()}` : `${fmt(vconv(st.from), 1)} → ${fmt(vconv(st.to), 1)} ${vunit()}`;

/** "Hold 10.0 m/s" or "Ramp 5.0 → 15.0 m/s". */
export const stepText = (st: SequenceStep): string => `${stepKind(st)} ${stepSpeed(st)}`;

export function pauseProgram(paused: boolean): void {
  void api.post('/api/sequences/pause', { body: { paused } }).catch(fail);
}

/** Stops the program, its run and the fan. */
export function stopProgram(): void {
  void api.post('/api/sequences/stop').then(() => toast('Program stopped'), fail);
}

/** True when `run` is the run the running program saves (it ends with the program). */
export const isProgramRun = (run: Run | null, seq: SequenceStatus | null): boolean => !!run && !!seq && run.meta?.sequence === seq.name;
