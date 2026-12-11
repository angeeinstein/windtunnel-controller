# Setting up the force balance

The force balance measures the forces and moments on the model with load cells. The software
knows a balance only by its **setup**: which channel each load cell sends, where the cell
sits and which way it measures, how the balance is mounted, and where the model is held. From
that it works out which loads the balance can measure and, until it is calibrated with
weights, the forces themselves. Set it up once for each balance, and again when a cell, its
wiring or the mounting changes.

## Open the setup {#open}

1. Open [System](app:system) → *Calibration*.
2. In the **Force balance** panel tap **Setup** (admin PIN).

The dialog *Force balance setup* has the form on the left, the drawings and what the balance
measures on the right, and the [sign check](help:balance/sign-check) at the bottom. Nothing
changes until you tap **Save**.

![The Force balance setup with the 6-component preset: presets, mounting and the drawings from above and from the side](img/balance-setup.webp "The balance setup")

## The axes {#axes}

All places are in millimetres from the balance's origin **O** (for the platform balance the
centre of the platform's top surface, where the fixture or the model is attached; for the floor
balance under the rod):

* **x** along the flow, downstream;
* **y** across the flow;
* **z** up, out of the platform.

## Choose the balance {#preset}

Under **Balance**, tap the one you have. It fills in everything below; all of it can be
changed afterwards.

| Preset | What it is | Measures |
|---|---|---|
| **6-component platform** | The platform balance with six bar load cells (three 5 kg cells for lift, three 1 kg cells for drag and side force), planned on the ceiling of the test section, platform down | Fx Fy Fz Mx My Mz |
| **3-component floor** | The balance under the floor from the bachelor thesis: two lift cells one behind the other, and a drag cell | Fx Fz My |
| **Custom** | Any other balance. It starts from the setup in use | what its cells give |

If you have changed something, choosing another preset asks first: it replaces the cells, the
mounting and the model's point.

> **Note:** Each balance keeps its own weight calibration. Switching from one preset to the
> other and back uses the calibration made with those cells again.

## Mounting {#mounting}

* **Platform up:** under the floor or on a table. The tunnel's axes are the balance's axes.
* **Platform down:** on the ceiling of the test section. The balance is turned over (180° about
  x), so its y and z point the other way; the software turns every load back into the
  tunnel's axes.

A new mounting needs a new tare: the Model screen asks for it.

## The load cells {#cells}

Each row of the table is one load cell. Each cell measures the force along **one line**: its
direction, and any point on that line.

| Column | What to enter |
|---|---|
| **Name** | Any name, for example *Cell 4 (Fx, drag)*. |
| **Channel** | The node channel of the cell's HX711, its raw reading (for example `balance6.c1.raw`). Each cell needs its own channel. |
| **Direction** | The way the platform pushes the cell when its reading goes up: +x, −x, +y, −y, +z or −z. |
| **x, y, z mm** | A point on the cell's line, from O. The coordinate along the cell's own direction does not matter: it shows *any*. |
| **Capacity kg** | As on the cell's label. |
| **Rated mV/V** | The output at capacity, from the cell's datasheet (often 1.0 or 2.0). |
| **Gain** | The HX711's gain: 128 on its channel A. |
| **Invert** | Ticked when the cell reads the wrong way round. The [sign check](help:balance/sign-check) tells you. |

**Add a cell** adds a row (up to 12); the bin at the end of a row removes it. Capacity,
rated output and gain are used only for the **nominal** forces before a weight calibration;
the calibration measures the real cells.

A cell without a channel gives a warning: *the balance gives no forces until every cell has
one*.

## Where the model is held {#model-point}

Under **The model**, enter where the model is held: the middle of its rod or pivot, with the
model at 0°, in mm from O. The moments are moved from O to the model with this point (and the
model's own dimensions, see [The model and the model library](help:balance/models#reference-point)).

For the 6-component platform the preset's point (0, 0, 100) is a **placeholder**: the dialog
says *This is the preset's value*. Measure the real distance and enter it.

## The drawings {#drawings}

The two drawings follow every change, so a wrong number shows at once:

* **From above** and **From the side**, the flow from the left.
* **Round:** a cell along z. **Square:** a cell along x or y, on its line (dashed).
* **Cross:** the model.
* With *Platform down* the balance is still drawn platform up; on the ceiling it hangs the
  other way round.

Point at a row of the table (or tap into it) and its cell is highlighted in the drawings.

## What it measures {#measures}

Under the drawings, **Measures** lists the six loads; the ones the cells can measure are
highlighted:

| Load | Channel | Meaning |
|---|---|---|
| Fx | `drag` | force along x |
| Fy | `side` | force along y |
| Fz | `lift` | force along z |
| Mx | `roll` | rolling moment, about x |
| My | `moment` | pitching moment, about y, nose up positive |
| Mz | `yaw` | yawing moment, about z |

Whether the cells can tell these loads apart is checked when you save. If two loads can only
be felt together (two lift cells at the same place, for example), saving is refused with words
saying which ones, and what to change.

## Save {#save}

Tap **Save**. The message says *Its forces are nominal until it is calibrated with weights*
when no weight calibration fits these cells.

If you change the cells or their channels, the weight calibration made with the old ones no
longer fits: the dialog warns *after saving, the forces are nominal until you calibrate
again*. Changing a cell's name, place or *Invert* keeps the calibration, as long as the
balance still measures the same loads.

## What comes next {#next}

1. **Tare** with nothing on the model: the **Tare** button in the Force balance panel, or
   **Tare balance** on the Tunnel screen.
2. The [sign check](help:balance/sign-check), at the bottom of this dialog.
3. A weight calibration: the [quick one](help:balance/quick-calibration) on a desk, or the
   [full one](help:balance/full-calibration) in the tunnel.

## If something goes wrong {#problems}

| What you see | What to do |
|---|---|
| *Cell … has no channel yet* | Choose its channel. The balance's node must be adopted and online on [Nodes](app:nodes). |
| *Two cells use the same channel* | Each cell needs a channel of its own. |
| *These cells cannot tell the … from the …* | Two loads act on the cells only together. Change a cell's direction or place, or add a cell. If the message names small offsets that are really 0, enter 0. |
| *This is the preset's value* under The model | Measure where the model is held and enter it. |
| *The weight calibration was made with other cells* | The forces are nominal. Tare and calibrate again. |
| *The balance was set up again on another screen meanwhile* | Someone saved a setup elsewhere. Saving here replaces it with what you see. |
