# Force balance

The three-component balance under the test section (lift, drag, pitching moment) was designed and
built by Tobias Flieher in his bachelor thesis at FH JOANNEUM (*Konzeption, Auslegung und
Konstruktion einer Windkanal-Kraftmesswaage*). The mechanics are still in use. Its software (an
Arduino Uno R4 with three HX711 boards) is gone; the force-balance node and the backend replace
it. This page sums up what the thesis says that matters for the software, and how the balance is
calibrated now (decision D50 in [../06-decisions.md](../06-decisions.md)).

## Construction (from the thesis)

* **Base plate** (aluminium, 150 × 30 mm) on a wooden frame under the test section. It carries
  the **two lift cells**, one in front of the other along the flow.
* **Carrier plate** on the two lift cells. It carries the **drag cell** and the holder for the
  model.
* **Model holder:** a U-shaped aluminium frame (235 mm inside) on a steel stem (116 mm, 15 mm
  wide). The two prongs come up through two holes in the tunnel floor; there is little room
  between the model and the floor.
* **Models:** 3D-printed (PETG, 20 % infill), 200 mm span to fit the holder, mounted on a rod
  through a 5.2 mm hole along the span, roughly at the quarter chord.
* **Load cells:** bar cells (12.7 × 12.7 × 80 mm); the thesis lists two 10 kg cells for lift and
  moment and one 5 kg cell for drag. The cells in use may differ (check their labels); the
  calibration does not depend on it.
* **Geometry used by the old code:** lift cells 1 mm and 100 mm behind the leading edge (99 mm
  apart); drag acting 335 mm above the lift cells.

The last point matters most: **drag acts far above the two lift cells, so it tilts them.** 1 N of
drag pushes one lift cell down and pulls the other up by about 3.4 N (335 / 99). The sum (lift)
is unaffected, but the difference (the moment) gets about 0.33 N·m per newton of drag, as large
as the moments being measured. The thesis's code meant to correct for it, but a unit mix-up made
the correction about 1000 times too small; drag also came out in kg instead of N, and the
coefficients used a fixed 15 m/s. That explains part of the scatter in its results.

## How it is computed now (D50)

The backend takes the three raw HX711 readings and gives

    [lift, drag, moment about the rod] = matrix · (readings − zero)

The 3 × 3 matrix comes from a calibration with known weights, so every way a load shows on several
cells (drag tilting the lift cells, a little lift on the drag cell) is measured instead of
modelled. No lever arms or cell positions are needed. The moment about the rod is then moved to
the model's **moment reference point** with its dimensions and angle of attack (Model screen;
for an airfoil the quarter chord, d = c/4 − rod position):

    M_ref = M_rod + L · d · cos α + D · d · sin α,    d = reference point behind the rod

Nose-up is positive. `C_m = moment / (q · area · chord)` is a default formula.

**How good the moment is** has still to be checked (D51); until then the Model screen marks it
*rough* and does not draw it. It is the difference of two cells only 99 mm apart, and the
calibration must remove a drag share of about 0.33 N·m per newton: 3 % error there leaves
0.002–0.007 N·m at typical drag, while a NACA 2412 at 15 m/s gives only about 0.02 N·m. Weights
placed 2 mm off in the calibration, or a rod position 2 mm off, add errors of the same size.
The check after a calibration:

1. A known weight at a place *not* used in the calibration: does the moment read m·g·x within a
   few thousandths of a N·m?
2. NACA 0012 at a few angles below the stall: C_m near 0.
3. NACA 2412: C_m near −0.05.

If that holds, the moment can be shown in full. A printed cradle with a centre mark for the
weights removes most of the placement error.

A six-axis balance, or another self-built one, needs only its channel mapping and one
calibration; a commercial one could have its factory matrix entered instead.

## Calibrating (System → Calibration → Force balance → Calibrate)

About five minutes, with 400–700 g weights, the admin PIN, and the fan stopped:

1. **Tare.** The model mounted at **0°** angle of attack (the weights' places are measured along
   the chord), nothing on it.
2. **Weights on the model.** One weight at a time, at a place entered as the distance in front of
   or behind the rod. Two places as far apart as the model allows (at least 20 mm) (one near the leading edge, one
   near the trailing edge), two weights at each. A small printed cradle with a flat top keeps a
   weight from sliding off the curved surface. Strings hanging below do not work: there is too
   little room above the floor.
3. **Pull over the pulley.** A string tied around the model at the rod's height, led level and
   straight downstream over a pulley (the screwdriver), the weight hanging on it. One or two
   weights.
4. **Check and save.** The screen shows how far off each point the new calibration reads. One
   point far off the others usually means the weight was not where it was entered, or the model
   was still moving: remove it or capture it again.

Each capture averages 5 s. Tare again (Tunnel or Calibration screen) after changing the angle of
attack: the model's own weight shifts when it turns.
