/* The question a short press of the Pi's power button asks on every screen (backend
   Core.watch_power_button, agent system.button): shut down, or not. A tap on Shut down or a
   second press of the button answers it; it closes by itself after 30 s. Holding the button cuts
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
  if (!pb.open) return null;
  const left = Math.max(0, Math.ceil((pb.until - now) / 1000));
  const answer = (action: 'shutdown' | 'cancel') => {
    setBusy(true);
    api
      .post('/api/system/power/button', { body: { action } })
      .then((r) => {
        setLive({ powerButton: powerButtonState(r) });
        if (action === 'shutdown') toast('Shutting down. Switch the power off only once the screen has gone dark.');
      })
      .catch((e) => toast(errorMessage(e), 'err'))
      .finally(() => setBusy(false));
  };
  return (
    <Modal
      title="Shut down the wind tunnel computer?"
      close={() => answer('cancel')}
      footer={
        <>
          <button className="btn" disabled={busy} onClick={() => answer('cancel')}>
            Cancel
          </button>
          <button className="btn danger" disabled={busy} onClick={() => answer('shutdown')}>
            Shut down
          </button>
        </>
      }
    >
      <p style={{ margin: 0 }}>
        The power button was pressed. {fanOn ? 'The fan is stopped first. ' : ''}Press it again, or tap Shut down.
      </p>
      <p className="hint faint">
        This question closes in {left} s. Holding the button down cuts the power without shutting down: only for a computer that no longer
        responds.
      </p>
    </Modal>
  );
}
