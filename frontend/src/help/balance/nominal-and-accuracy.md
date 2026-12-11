# How accurate the forces are

The forces and moments on the screens are only as good as the balance's calibration. The
screens say how each value is known with a small tag: *nominal*, *cell scales*, *calibrated*,
*rough*. This page explains these tags, how good the pitching moment is, and how the
coefficients C_L, C_D, C_m and the others are made from the forces.

## Nominal, cell scales, measured matrix {#states}

Each load the balance measures (Fx, Fy, Fz, Mx, My, Mz) is known in one of three ways:

| State | Where it comes from | How good |
|---|---|---|
| **Nominal** | The setup alone: where the cells sit, and each cell's capacity and rated output. No weights. | About **±15 %**: the cells' real output and the geometry are not exact. Good enough for the sign check and first tests. |
| **Calibrated (cell scales)** | A [quick calibration](help:balance/quick-calibration): known weights measured each cell's scale (newtons per count); the geometry is kept. | Good for the loads whose cells were all measured. It does not measure how the loads mix (crosstalk). |
| **Calibrated (measured matrix)** | A [full calibration](help:balance/full-calibration): known loads in every direction measured how every load shows on every cell. | The best: it does not depend on the geometry being exact. How good it is shows in its check. |

A load counts as calibrated with cell scales only when every cell that carries most of it
(each at least 40 % of the largest share) got a measured scale. With weights alone, the
platform balance's lift, rolling and pitching moment are calibrated; its drag, side force and
yawing moment stay nominal until pulls or the full calibration.

The calibration used is the newest one made **with the cells in use** (the same cells on the
same channels). When the cells or their channels change, the forces fall back to nominal until
the balance is calibrated again. If a cell has no channel, the balance gives no forces at all.

## The tags on the screens {#tags}

| Tag | Where | Meaning |
|---|---|---|
| *nominal* (yellow) | Value cards of the forces and of formulas made from them (C_L, L/D …); the Model screen's drawing; the Force balance panel | Not calibrated with weights: about ±15 %. |
| *cell scales* (green) | Force balance panel on the Calibration screen | A quick calibration is used. The panel says which loads are calibrated and which are still nominal. |
| *calibrated* (green) | Force balance panel | A full calibration (measured matrix) is used. |
| *rough* (yellow) | The cards of the pitching moment and C_m | The moment has not been checked on the tunnel yet (next section). |
| *low confidence* (yellow) | The airspeed card, between 0.2 and 3 m/s | A pitot tube is poor at low speed. See [Airspeed](help:calibration/airspeed#accuracy). |
| *needs flow* | Formula cards such as C_L | There is not enough flow for a value (the coefficients divide by the dynamic pressure). |

The Calibration screen's Force balance panel also shows, under *Fit*, the largest difference
from the known loads per load, from the calibration's own check.

## How good the moment is {#moment}

The pitching moment is the hardest value. On the 3-component floor balance it is the
**difference** of the two lift cells, which are only 99 mm apart, and the drag acts 335 mm
above them: 1 N of drag pushes one lift cell down and pulls the other up by about 3.4 N. The
calibration has to remove a drag share of about 0.33 N·m per newton of drag. An error of 3 %
there leaves 0.002 to 0.007 N·m at typical drag, while a NACA 2412 at 15 m/s gives a moment of
only about 0.02 N·m. A weight placed 2 mm off in the calibration, or a rod position entered
2 mm wrong, adds errors of the same size.

So the moment and C_m are marked **rough**, and the moment is not drawn on the Model screen,
until the balance has been checked on the tunnel:

1. A known weight at a place **not** used in the calibration: the moment should read m · g · d
   within a few thousandths of a N·m (see
   [Check it with a weight at a new place](help:balance/full-calibration#check-new-place)).
2. A symmetric NACA 0012 at a few angles below the stall: C_m near 0.
3. A NACA 2412: C_m near −0.05.

> **Tip:** Weights placed exactly matter most for the moment. A printed cradle with a centre
> mark for the weights removes most of the placement error.

## Coefficients and reference values {#coefficients}

The coefficients are formulas on the [Channels](app:channels) screen. They divide a force by
the dynamic pressure q (from the pitot tube) and the model's reference values (from the
[Model](app:model) screen, see [The dimensions](help:balance/models#dimensions)):

| Coefficient | Formula | Needs |
|---|---|---|
| C_L, lift | lift / (q · area) | any balance |
| C_D, drag | drag / (q · area) | any balance |
| C_m, pitching moment | moment / (q · area · chord) | any balance |
| C_Y, side force | side / (q · area) | a balance that measures it (6-component) |
| C_l, rolling moment | roll / (q · area · span) | a balance that measures it (6-component) |
| C_n, yawing moment | yaw / (q · area · span) | a balance that measures it (6-component) |
| L/D | lift / drag | any balance |

* `area` is the reference area: chord · span for an airfoil, as entered for another model.
* `chord` is the reference length: the chord of an airfoil, as entered for another model.
* `span` is an airfoil's span. An *Other model* has no span, so C_l and C_n give no value for
  it.
* The moment is about the model's moment reference point: an airfoil's quarter chord, or the
  point entered for another model. It is nose-up positive.

The coefficients are only as good as both parts: the force (its tag above) and the reference
values. A chord entered 5 % too long makes C_L about 5 % too small, and also moves the quarter
chord the moment is taken about.

## What to do about it {#what-to-do}

| What you see | What to do |
|---|---|
| *nominal* on the force cards | Calibrate with weights: [quick](help:balance/quick-calibration) on a desk, [full](help:balance/full-calibration) in the tunnel. |
| *cell scales*, some loads *still nominal* | Make the optional pulls of the quick calibration, or the full calibration. |
| *The weight calibration was made with other cells* | The cells or their channels changed: tare and calibrate again. |
| *rough* on the moment | Check the balance with a weight at a new place and with NACA 0012 and 2412. |
| C_L or C_m clearly off although the balance is calibrated | Check the model's chord, span and rod position on the Model screen, and the zero of the airspeed. |
