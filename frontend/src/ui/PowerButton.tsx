/* The question a short press of the Pi's power button asks on every screen (backend
   Core.watch_power_button, agent system.button): shut down, restart, or neither. A tap on Shut down
   or a second press of the button shuts down, a tap on Restart restarts; it closes by itself
   after 30 s. Holding the button cuts
   the power in the Pi itself, whatever this asks. */
import { useState } from 'react';
import { api, errorMessage } from '../api/client';
import { useNow } from '../lib/hooks';
import { powerButtonState, setLive, useLive } from '../store/live';
import { Modal } from './Modal';
import { toast } from './overlay-store';

export function PowerButtonQuestion() {
  const pb = useLive((s) => s.powerButton);
  const fanOn = useLive((s) => (s.control?.mode ?? 'stopped') !== 'stopped');
  const now = useNow(500);
  const [busy, setBusy] = useState(false);
  const [seen, setSeen] = useState(0);
  if (pb.refused && !pb.open && seen !== pb.refusedAt) {
    // A second press while an update runs: say why nothing happens, or the plug gets pulled.
    return (
      <Modal
        title="Not shutting down"
        close={() => setSeen(pb.refusedAt)}
        footer={
          <button className="btn pri" onClick={() => setSeen(pb.refusedAt)}>
            OK
          </button>
        }
      >
        <p style={{ margin: 0 }}>The computer cannot shut down now: {pb.refused}. Press the power button again once it is done.</p>
      </Modal>
    );
  }
  // Closed, or its time is up (also when the closing message got lost).
  if (!pb.open || now > pb.until + 1000) return null;
  const left = Math.max(0, Math.ceil((pb.until - now) / 1000));
  const answer = (action: 'shutdown' | 'restart' | 'cancel') => {
    setBusy(true);
    api
      .post('/api/system/power/button', { body: { action } })
      .then((r) => {
        setLive({ powerButton: powerButtonState(r) });
        if (action === 'shutdown') toast('Shutting down. Switch the power off only once the screen has gone dark.');
        if (action === 'restart') toast('Restarting. The screen comes back in about a minute.');
      })
      .catch((e) => toast(errorMessage(e), 'err'))
      .finally(() => setBusy(false));
  };
  return (
    <Modal
      title="Shut down or restart the wind tunnel computer?"
      close={() => answer('cancel')}
      footer={
        <>
          <button className="btn" disabled={busy} onClick={() => answer('cancel')}>
            Cancel
          </button>
          <button className="btn" disabled={busy} onClick={() => answer('restart')}>
            Restart
          </button>
          <button className="btn danger" disabled={busy} onClick={() => answer('shutdown')}>
            Shut down
          </button>
        </>
      }
    >
      <p style={{ margin: 0 }}>
        The power button was pressed. {fanOn ? 'The fan is stopped first. ' : ''}Press it again or tap Shut down to switch off; tap Restart to start it again.
      </p>
      <p className="hint faint">
        This question closes in {left} s. Holding the button down cuts the power without shutting down: only for a computer that no longer
        responds.
      </p>
    </Modal>
  );
}
