/* Setup dialogs of the built-in channels (D60): Airspeed (airspeed and q from a pitot tube), Air
   density (rho and tair) and the Force balance (lift, drag, moment, side, roll, yaw); the view of a node's or the
   fan controller's channel; and the choice of a new channel's kind. Zero and calibration stay on
   the Calibration screen. */
import { api } from '../api/client';
import type { CalibrationsResponse, Constants } from '../api/models';
import { fmt } from '../lib/format';
import { useAdmin, useLoad } from '../lib/hooks';
import { Icon } from '../lib/icons';
import { setLive, useLive } from '../store/live';
import { loadUnit, NOMINAL_TEXT, STATE_WORDS, statesText, useBalance } from '../lib/balance';
import { adminAction, keypad } from '../ui/dialogs';
import { toast, useDismiss, type Close } from '../ui/overlay-store';
import { ChannelSelect, LiveVal, LockNote, LookSection, Rail, SetupFooter, SetupModal, Stage, UsedBy } from './ChannelParts';
import { openBalanceSetup, openChannel, openFormula, openScaled } from './channelOpen';
import { lookOf, useDrafts, OUTPUTS, putSource, sci, sensorText, sourceOptions, useChannelState, useLooks, WHY, type Look, type SourceWhat } from './channelSetup';

const unsavedText = (title: string) => `Discard your changes to ${title}?`;

/** Opens the Calibration screen (zero and calibration live there). */
function toCalibration(close: Close) {
  close();
  location.hash = 'calibration';
}

function useBuiltinLooks(keys: readonly string[]) {
  const channels = useLive.getState().channels;
  return useLooks(Object.fromEntries(keys.filter((k) => channels[k]).map((k): [string, Look] => [k, lookOf(channels[k])])));
}

/** A source dropdown with the sensor's own words under it. */
function SourceField({ id, label, what, value, set, none, disabled }: {
  id: string;
  label: string;
  what: SourceWhat;
  value: string | null;
  set: (k: string | null) => void;
  none?: string;
  disabled: boolean;
}) {
  const { channels, order, nodes } = useChannelState();
  const c = value ? channels[value] : undefined;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <ChannelSelect id={id} value={value} options={sourceOptions(channels, order, what)} none={none} disabled={disabled} onChange={set} />
      {c ? <small className="hint faint">{c.kind === 'scaled' ? `A scaled sensor: ${c.description}` : sensorText(nodes, c)}</small> : null}
    </div>
  );
}

// ---------------------------------------------------------------- airspeed
export function AirspeedSetup({ close }: { close: Close }) {
  const admin = useAdmin();
  const { channels, setup } = useChannelState();
  const [cal] = useLoad(() => api.get('/api/calibrations'));
  const D = useDrafts({ dp: setup?.sources.dp ?? null });
  const dp = D.value('dp');
  const setDp = (k: string | null) => D.set('dp', k);
  const L = useBuiltinLooks(OUTPUTS.airspeed);
  const dismiss = useDismiss(close);
  const changed = D.any || L.changed;
  const save = () =>
    adminAction(async () => {
      if (D.changed('dp')) await putSource('dp', dp);
      await L.save();
      close();
      toast('Airspeed saved');
    }, WHY);
  const ro = !admin;
  return (
    <SetupModal
      title="Airspeed from a pitot tube"
      help="channels/channels#airspeed"
      sub={
        <>
          Makes <span className="mono">{channels.airspeed?.name ?? 'airspeed'}</span> and <span className="mono">{channels.q?.name ?? 'q'}</span>
        </>
      }
      close={close}
      unsaved={changed ? unsavedText('the airspeed') : null}
      footer={<SetupFooter admin={admin} changed={changed} canSave={!!dp && !L.problem} onSave={save} dismiss={dismiss} />}
    >
      <LockNote admin={admin} />
      <UsedBy keys={OUTPUTS.airspeed} />
      <Rail>
        <Stage n={1} layer="Source" title="Differential pressure" right={<LiveVal k={dp} />}>
          <div className="cs-sg">
            <SourceField id="as-dp" label="Channel" what="dp" value={dp} set={setDp} disabled={ro} />
          </div>
        </Stage>
        <Stage n={2} layer="Calibration" title="Zero and pitot curve" right={cal ? <span className="cs-key">{cal.airspeed.points.length} points</span> : null}>
          {setup?.recalibrate?.airspeed ? (
            <div className="note warn cs-gap">This calibration was made with another pressure sensor: calibrate again on the Calibration screen.</div>
          ) : null}
          <PitotCurve cal={cal} />
          <div className="cs-row">
            <span className="cs-used">Zeroing and calibrating are on the Calibration screen.</span>
            <button className="btn sm" onClick={() => toCalibration(close)}>
              Calibration
              <Icon name="next" />
            </button>
          </div>
        </Stage>
        <Stage n={3} layer="Physics" title="Bernoulli" right={<span className="pill">fixed</span>}>
          <div className="cs-formula">{'q = Δp_true      v = √(2 · q / ρ)'}</div>
          <div className="cs-row">
            <span className="cs-used">
              ρ is the Air density channel <LiveVal k="rho" />
            </span>
            <button className="btn sm" onClick={() => openChannel('rho')}>
              Air density
              <Icon name="next" />
            </button>
          </div>
        </Stage>
        <Stage n={4} layer="Output" title={channels.airspeed?.label ?? 'Airspeed'} right={<LiveVal k="airspeed" />} out>
          <div className="cs-sh" style={{ margin: 0 }}>
            <span className="cs-used">and {channels.q?.label ?? 'dynamic pressure'}</span>
            <LiveVal k="q" />
          </div>
        </Stage>
      </Rail>
      <LookSection keys={Object.keys(L.looks)} looks={L.looks} set={L.set} disabled={ro} metas={channels} />
    </SetupModal>
  );
}

function PitotCurve({ cal }: { cal: CalibrationsResponse | null }) {
  if (!cal) return <span className="muted">Loading the calibration…</span>;
  const A = cal.airspeed;
  const c1 = A.coeffs[1] ?? 0;
  const c2 = A.coeffs[2] ?? 0;
  return (
    <>
      <div className="cs-formula">{`Δp_true = ${fmt(c1, 3)} · s ${c2 < 0 ? '−' : '+'} ${fmt(Math.abs(c2), 5)} · s²   (s: sensor reading in Pa, after the zero)`}</div>
      <dl className="kv cs-kv">
        <dt>Zero offset</dt>
        <dd className="num">{fmt(A.zero_offset, 2)} Pa</dd>
        <dt>Calibrated</dt>
        <dd>{A.calibrated || A.note || '—'}</dd>
      </dl>
    </>
  );
}

// ---------------------------------------------------------------- air density
export function AirDensitySetup({ close }: { close: Close }) {
  const admin = useAdmin();
  const { channels, setup } = useChannelState();
  const constants = useLive((s) => s.constants);
  const src = setup?.sources;
  const D = useDrafts({ pressure: src?.pressure ?? null, temp: src?.temp ?? null, humidity: src?.humidity ?? null });
  const [pressure, temp, humidity] = [D.value('pressure'), D.value('temp'), D.value('humidity')];
  const setPressure = (k: string | null) => D.set('pressure', k);
  const setTemp = (k: string | null) => D.set('temp', k);
  const setHumidity = (k: string | null) => D.set('humidity', k);
  const L = useBuiltinLooks(OUTPUTS.air);
  const dismiss = useDismiss(close);
  const changed = D.any || L.changed;
  const save = () =>
    adminAction(async () => {
      if (D.changed('pressure')) await putSource('pressure', pressure);
      if (D.changed('temp')) await putSource('temp', temp);
      if (D.changed('humidity')) await putSource('humidity', humidity);
      await L.save();
      close();
      toast('Air density saved');
    }, WHY);
  const editPressure = () =>
    keypad({
      title: 'Ambient pressure (typed in)',
      unit: 'hPa',
      value: constants?.p_amb,
      min: 800,
      max: 1100,
      dig: 1,
      onOk: (p_amb) =>
        void api.patch('/api/constants', { body: { p_amb } }).then(
          (c: Constants) => {
            setLive({ constants: c });
            toast('Saved');
          },
          (e: unknown) => toast(e instanceof Error ? e.message : String(e), 'err'),
        ),
    });
  const editTemp = () =>
    keypad({
      title: 'Air temperature (typed in)',
      unit: '°C',
      value: constants?.t_air,
      min: -30,
      max: 70,
      dig: 1,
      onOk: (t_air) =>
        void api.patch('/api/constants', { body: { t_air } }).then(
          (c: Constants) => {
            setLive({ constants: c });
            toast('Saved');
          },
          (e: unknown) => toast(e instanceof Error ? e.message : String(e), 'err'),
        ),
    });
  const ro = !admin;
  return (
    <SetupModal
      title="Air density"
      help="channels/channels#air-density"
      sub={
        <>
          Makes <span className="mono">{channels.rho?.name ?? 'rho'}</span> and <span className="mono">{channels.tair?.name ?? 'tair'}</span>
        </>
      }
      close={close}
      unsaved={changed ? unsavedText('the air density') : null}
      footer={<SetupFooter admin={admin} changed={changed} canSave={!L.problem} onSave={save} dismiss={dismiss} />}
    >
      <LockNote admin={admin} />
      <UsedBy keys={OUTPUTS.air} />
      <Rail>
        <Stage n={1} layer="Source" title="Ambient pressure" right={pressure ? <LiveVal k={pressure} /> : <TypedIn v={constants?.p_amb} unit="hPa" />}>
          <div className="cs-sg">
            <SourceField id="ad-p" label="Measured by" what="pressure" value={pressure} set={setPressure} none="Not measured: the typed-in pressure" disabled={ro} />
            <div className="field">
              <span className="cs-lab">{pressure ? 'Typed in, used while the sensor does not report' : 'Typed in'}</span>
              <div className="cs-row" style={{ marginTop: 0 }}>
                <span className="num cs-big">{fmt(constants?.p_amb, 1)} hPa</span>
                <button className="btn sm" onClick={editPressure} aria-label="Change the typed-in ambient pressure">
                  <Icon name="edit" />
                  Change
                </button>
              </div>
              <small className="hint faint">Anyone can change it, as on the Constants panel.</small>
            </div>
          </div>
        </Stage>
        <Stage n={2} layer="Source" title="Air temperature" right={temp ? <LiveVal k={temp} /> : <TypedIn v={constants?.t_air} unit="°C" />}>
          <div className="cs-sg">
            <SourceField id="ad-t" label="Measured by" what="temp" value={temp} set={setTemp} none="Not measured: the typed-in temperature" disabled={ro} />
            <div className="field">
              <span className="cs-lab">{temp ? 'Typed in, used while the sensor reports nothing plausible' : 'Typed in'}</span>
              <div className="cs-row" style={{ marginTop: 0 }}>
                <span className="num cs-big">{fmt(constants?.t_air, 1)} °C</span>
                <button className="btn sm" onClick={editTemp} aria-label="Change the typed-in air temperature">
                  <Icon name="edit" />
                  Change
                </button>
              </div>
              <small className="hint faint">Anyone can change it, as the ambient pressure.</small>
            </div>
          </div>
          <span className="cs-used">
            The pitot sensor’s own temperature is that of its box, which warms up; a sensor in the airstream (BME280) or the typed-in value is better.
          </span>
        </Stage>
        <Stage n={3} layer="Source" title="Humidity" right={humidity ? <LiveVal k={humidity} /> : <span className="cs-key">dry air</span>}>
          <div className="cs-sg">
            <SourceField id="ad-h" label="Measured by" what="humidity" value={humidity} set={setHumidity} none="Not measured: dry air" disabled={ro} />
          </div>
        </Stage>
        <Stage n={4} layer="Physics" title={humidity ? 'Moist air' : 'Dry air'} right={<span className="pill">fixed</span>}>
          <div className="cs-formula">
            {humidity
              ? 'ρ = (p − p_v) / (R_d · T) + p_v / (R_v · T),   p_v = RH · 6.112 hPa · e^(17.62 · t / (243.12 + t))'
              : 'ρ = p / (R_d · T),   R_d = 287.05 J/(kg·K),  T in K'}
          </div>
          <span className="cs-used">A measured pressure outside 500–1200 hPa, or humidity outside 0–100 %, is not used.</span>
        </Stage>
        <Stage n={5} layer="Output" title={channels.rho?.label ?? 'Air density'} right={<LiveVal k="rho" />} out>
          <div className="cs-sh" style={{ margin: 0 }}>
            <span className="cs-used">and {channels.tair?.label ?? 'air temperature'}</span>
            <LiveVal k="tair" />
          </div>
        </Stage>
      </Rail>
      <LookSection keys={Object.keys(L.looks)} looks={L.looks} set={L.set} disabled={ro} metas={channels} />
    </SetupModal>
  );
}

function TypedIn({ v, unit }: { v: number | undefined; unit: string }) {
  return (
    <span className="cs-live">
      <span className="num">{fmt(v, 1)}</span>
      <small>{unit} typed in</small>
    </span>
  );
}

// ---------------------------------------------------------------- force balance
/** The balance's channels (D65): what they are made from and their appearance. Its cells, their
    geometry and the sign check are in the balance's own setup (Calibration screen). */
export function BalanceChannels({ close }: { close: Close }) {
  const admin = useAdmin();
  const { channels, nodes } = useChannelState();
  const info = useBalance((s) => s.info);
  const [cal] = useLoad(() => api.get('/api/calibrations'));
  const outputs = OUTPUTS.balance.filter((k) => channels[k]);
  const L = useBuiltinLooks(outputs);
  const dismiss = useDismiss(close);
  const save = () =>
    adminAction(async () => {
      await L.save();
      close();
      toast('Force balance saved');
    }, WHY);
  const B = info?.state === 'calibrated' || info?.state === 'scales' ? cal?.balance : null;
  const cells = info?.setup.cells ?? [];
  return (
    <SetupModal
      title="Force balance"
      help="channels/channels#forces"
      sub={
        <>
          Makes{' '}
          {outputs.map((k, i) => (
            <span key={k}>
              <span className="mono">{channels[k]?.name ?? k}</span>
              {i < outputs.length - 2 ? ', ' : i === outputs.length - 2 ? ' and ' : ''}
            </span>
          ))}{' '}
          from {cells.length} load cells
        </>
      }
      close={close}
      unsaved={L.changed ? unsavedText('the force balance') : null}
      footer={<SetupFooter admin={admin} changed={L.changed} canSave={!L.problem} onSave={save} dismiss={dismiss} />}
    >
      <LockNote admin={admin} />
      <UsedBy keys={outputs} />
      <Rail>
        <Stage n={1} layer="Source" title={info ? info.setup.name : 'Load cells'}>
          {cells.map((c, i) => {
            const ch = c.channel ? channels[c.channel] : undefined;
            return (
              <div key={c.id} className="cs-cell">
                <span>
                  <b>{i + 1}</b> {c.label}
                </span>
                <span className="cs-used">{ch ? sensorText(nodes, ch) : c.channel || 'no channel yet'}</span>
                <LiveVal k={c.channel || null} />
              </div>
            );
          })}
          <div className="cs-row">
            <span className="cs-used">The cells, where each one sits and which way it measures, are chosen in the balance’s setup.</span>
            <button className="btn sm" onClick={openBalanceSetup}>
              <Icon name="lock" />
              Set up the force balance
            </button>
          </div>
        </Stage>
        <Stage
          n={2}
          layer="Calibration"
          title={B?.method === 'matrix' ? 'Tare and matrix' : B?.method === 'scales' ? 'Tare, geometry and cell scales' : 'Tare and nominal scale'}
          right={B ? <span className="cs-key">{B.calibrated}</span> : info?.state === 'nominal' ? <span className="pill warn">nominal</span> : null}
        >
          {!info || !cal ? (
            <span className="muted">Loading the calibration…</span>
          ) : B?.method === 'matrix' ? (
            <>
              <div className="tw">
                <table className="cs-mx">
                  <thead>
                    <tr>
                      <th />
                      {B.inputs.map((id) => (
                        <th key={id}>{cells.findIndex((c) => c.id === id) + 1 || id}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {B.loads.map((l, i) => (
                      <tr key={l}>
                        <th>
                          {l} {loadUnit(l)}
                        </th>
                        {B.matrix[i]?.map((v, j) => (
                          <td key={j} className="num">
                            {sci(v)}
                          </td>
                        ))}
                      </tr>
                    ))}
                    <tr>
                      <th>Zero (tare)</th>
                      {B.inputs.map((id) => (
                        <td key={id} className="num">
                          {fmt(info.zero[id], 0)}
                        </td>
                      ))}
                    </tr>
                  </tbody>
                </table>
              </div>
              <span className="cs-used">
                {STATE_WORDS.calibrated}: loads about O = matrix · (cells − zero) · {B.note}
              </span>
            </>
          ) : B?.method === 'scales' ? (
            <>
              <div className="tw">
                <table className="cs-mx">
                  <thead>
                    <tr>
                      <th />
                      {B.inputs.map((id) => (
                        <th key={id}>{cells.findIndex((c) => c.id === id) + 1 || id}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <th>N per count</th>
                      {B.inputs.map((id) => (
                        <td key={id} className="num">
                          {B.scales?.[id] === undefined ? 'rated' : sci(B.scales[id])}
                        </td>
                      ))}
                    </tr>
                    <tr>
                      <th>Zero (tare)</th>
                      {B.inputs.map((id) => (
                        <td key={id} className="num">
                          {fmt(info.zero[id], 0)}
                        </td>
                      ))}
                    </tr>
                  </tbody>
                </table>
              </div>
              <span className="cs-used">
                {STATE_WORDS.scales}: loads about O = geometry · scale · (cells − zero); a cell the weights did not move keeps its rated scale.{' '}
                {statesText(info.loads, info.load_states)}. {B.note}
              </span>
            </>
          ) : info.calibration_mismatch ? (
            <div className="note warn">
              The weight calibration was made with other load cells, so the forces are nominal (about ±15 %): tare and calibrate again on the Calibration screen.
            </div>
          ) : info.state === 'nominal' ? (
            <div className="note warn">Not calibrated with weights yet. {NOMINAL_TEXT}</div>
          ) : (
            <div className="note warn">Not every cell has a channel yet: no forces.</div>
          )}
          <div className="cs-row">
            <span className="cs-used">Taring and calibrating with weights are on the Calibration screen.</span>
            <button className="btn sm" onClick={() => toCalibration(close)}>
              Calibration
              <Icon name="next" />
            </button>
          </div>
        </Stage>
        <Stage n={3} layer="Physics" title="Into the tunnel’s axes, to the model" right={<span className="pill">from the setup and the model</span>}>
          <div className="cs-formula">{'F = R · F_O      M = R · M_O − r_ref × F'}</div>
          <span className="cs-used">
            Measured about O (the platform balance: the centre of the platform’s top surface), turned into the tunnel’s axes by the mounting (R), and moved to the model’s moment
            reference point r_ref: the model’s point, then d behind the rod (an airfoil’s quarter chord) at the angle of attack. The model’s dimensions are on
            the Model screen.
          </span>
        </Stage>
        <Stage n={4} layer="Outputs" title={outputs.map((k) => channels[k]?.label ?? k).join(' · ')} out>
          <div className="cs-outs">
            {outputs.map((k) => (
              <span key={k}>
                <span className="cs-used">{channels[k]?.label ?? k}</span> <LiveVal k={k} />
              </span>
            ))}
          </div>
        </Stage>
      </Rail>
      <LookSection keys={Object.keys(L.looks)} looks={L.looks} set={L.set} disabled={!admin} metas={channels} />
    </SetupModal>
  );
}

// ---------------------------------------------------------------- node and system channels
/** A node's channel (as its sensor sends it) or one of the fan controller's: what it is, what uses
    it and its appearance. */
export function PlainChannel({ close, k }: { close: Close; k: string }) {
  const admin = useAdmin();
  const { channels, nodes } = useChannelState();
  const c = channels[k];
  const L = useBuiltinLooks([k]);
  const dismiss = useDismiss(close);
  const save = () =>
    adminAction(async () => {
      await L.save();
      close();
      toast('Saved');
    }, WHY);
  if (!c) {
    return (
      <SetupModal title={k} sub="" close={close} unsaved={null} help="channels/channels#names" footer={<button className="btn" onClick={close}>Close</button>}>
        <p style={{ margin: 0 }}>This channel is not there any more.</p>
      </SetupModal>
    );
  }
  const node = c.kind === 'node';
  return (
    <SetupModal
      title={c.label}
      help="channels/channels#names"
      sub={
        <>
          <span className="mono">{c.name}</span> · {node ? 'from a node, as the sensor sends it' : 'set by the fan controller'}
        </>
      }
      close={close}
      unsaved={L.changed ? unsavedText(c.label) : null}
      footer={<SetupFooter admin={admin} changed={L.changed} canSave={!L.problem} onSave={save} dismiss={dismiss} />}
    >
      <LockNote admin={admin} />
      <div className="cs-meta">
        <div>
          <div className="cs-lab">Now</div>
          <LiveVal k={k} />
        </div>
        <div>
          <div className="cs-lab">{node ? 'Sensor' : 'What it is'}</div>
          {node ? `${sensorText(nodes, c)}, ${c.origin.component}.${c.origin.channel}` : c.description}
        </div>
        {node ? (
          <div>
            <div className="cs-lab">Set up</div>
            <a href="#nodes" onClick={close}>
              on the Nodes screen
            </a>
          </div>
        ) : null}
      </div>
      <UsedBy keys={[k]} />
      <LookSection keys={[k]} looks={L.looks} set={L.set} disabled={!admin} metas={channels} />
      {node ? (
        <div className="cs-row">
          <span>To use it as a physical value (Pa, N, °…), make a scaled sensor from it.</span>
          <button className="btn sm" disabled={!admin} onClick={() => openScaled(null, k)}>
            Scale it to a unit…
          </button>
        </div>
      ) : null}
    </SetupModal>
  );
}

// ---------------------------------------------------------------- new channel
const KINDS: [title: string, text: string, open: () => void][] = [
  ['Scaled sensor', 'A node channel turned into a physical unit: (input − x₀) · k, with a zero. For example an analogue pressure sensor in mV to Pa.', () => openScaled(null)],
  ['Formula', 'Anything else, from other channels and the model constants. Its unit is worked out and checked.', () => openFormula(null)],
];

export function NewChannel({ close }: { close: Close }) {
  return (
    <SetupModal title="New channel" sub="What kind of channel?" close={close} unsaved={null} help="channels/channels#kinds" footer={<button className="btn" onClick={close}>Cancel</button>}>
      <div className="cs-types">
        {KINDS.map(([t, s, open]) => (
          <button
            key={t}
            type="button"
            className="cs-type"
            onClick={() => {
              close();
              open();
            }}
          >
            <b>{t}</b>
            <span>{s}</span>
          </button>
        ))}
      </div>
      <p className="cs-used" style={{ margin: 0 }}>
        Airspeed, air density and the force balance are built in: tap them in the list to choose their inputs.
      </p>
    </SetupModal>
  );
}
