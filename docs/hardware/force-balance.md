# Force balances

The tunnel has two force balances. One is used at a time; which one, and how it is built, is
chosen on its setup screen (System → Calibration → Force balance → **Setup**, admin PIN). Both are
described the same way: by where each load cell sits and which way it pushes (decision D65 in
[../06-decisions.md](../06-decisions.md)). Nothing about either balance is built into the software
beyond the two presets below; a third balance needs only its setup and a weight calibration.

* **3-component floor balance** (preset *3-component floor*): the balance under the test section
  from the bachelor thesis. Measures lift, drag and pitching moment.
* **6-component platform balance** (preset *6-component platform*): an external platform balance
  with six load cells, planned on the test-section ceiling. Measures all three forces and all
  three moments. Datasheet: [data/balance6-datasheet.pdf](data/balance6-datasheet.pdf) (Rev. A).

## How a balance is described

**The balance's axes.** Every balance has an origin O and axes of its own: x along the flow
(downstream), y across, z up out of the platform (right-handed). All its geometry is entered in
these axes, in millimetres.

**Each load cell** is given by

| Field | Meaning |
|---|---|
| Channel | The node channel its HX711 reports (raw counts), e.g. `balance6.c1.raw`. Only a node's raw reading: a calibration is made with the readings themselves |
| Direction | The way the platform pushes the cell for a positive reading: +x, −x, +y, −y, +z or −z |
| x, y, z | Any point on the cell's line of action, mm from O. The coordinate along the direction does not matter (the screen shows it as "any") |
| Capacity, rated output, gain | For the nominal values only: the cell's rated load (kg), its output at that load (mV/V, usually 1.0) and the HX711's gain (128 on channel A) |
| Invert | Ticked when the sign check shows the cell reads the wrong way round |

**Mounting.** *Upright* (platform up: on the table, or under the floor): the tunnel's axes are the
balance's. *Inverted* (platform down, on the test-section ceiling): the balance is turned 180°
about x, so its y and z point the other way: (x, y, z) → (x, −y, −z), for forces and moments.

**Model point.** Where the model is held (its rod, or the pivot at 0°), mm from O in the balance's
axes. The moments are moved from O to the model's moment reference point: the model point, then
the reference point's distance behind the rod (`ref_offset`, for an airfoil c/4 − rod position)
along the model's reference line, which the angle of attack tilts.

**The tunnel's axes and the channels.** x downstream, y across (to the left looking downstream),
z up. Forces in N, moments in N·m:

| Load | Channel | |
|---|---|---|
| Fz | `lift` | Lift |
| Fx | `drag` | Drag |
| My | `moment` | Pitching moment, nose-up positive |
| Fy | `side` | Side force |
| Mx | `roll` | Rolling moment |
| Mz | `yaw` | Yawing moment |

`lift`, `drag` and `moment` keep the keys recordings and formulas use. `side`, `roll` and `yaw`
exist only while the balance in use measures them; formulas using them (the default `cy`,
`cl_roll`, `cn` on a new install) show "not computable" otherwise.

**What a balance measures** follows from its cells: each cell's line of action gives one column of
the nominal matrix A (6 × cells), [e ; p × e] with e its direction and p its point (in m). The rows
that are not all zero are the loads the balance feels; a moment whose arms are all below 2 % of the
balance's largest arm (a cell half a millimetre off the centreline) counts as not felt: that is a
measuring error of the geometry, not a moment the balance can part. If some loads can only be felt
together (two lift cells at one place: lift and pitching moment), the setup is refused with words
saying which loads cannot be told apart, and, when it comes from small offsets, which ones (if they
are really 0, enter 0). A balance may have more cells than loads (four lift cells, say).

## From readings to loads

Each 0.1 s, per cell: r = reading − zero (counts; the zero is the last **tare**, with nothing on the
model, kept per channel). Then the loads about O in the balance's axes are

* **calibrated**, when a weight calibration was made with these cells (the same names and
  channels): w = C · r, with C measured by the calibration (one row per measured load), or
* **from cell scales**, after a quick calibration: w = A · diag(s) · r, the geometry with each
  cell's scale s measured (cells that did not move keep their rated scale), or
* **nominal** before that: each cell's force from its rated output, F = ±capacity · g · r /
  (rated · 10⁻³ · 2 · gain · 2²³) (the HX711's input range is ±0.5 · supply / gain over ±2²³
  counts; the bridge is fed from the same supply, so the supply cancels), then w = A · F. Nominal
  values are about ±15 % (the cells' real output and the geometry are not exact) and the screens
  mark them **nominal**. They are good for the sign check and first tests.

Then the mounting turns w into the tunnel's axes, and the moments are moved to the model's
reference point: M_ref = M_O − r_ref × F, r_ref = mounting · model point + d · (cos α, 0, −sin α),
d = `ref_offset`, α = angle of attack. A load the balance does not measure counts as 0 there. For
the floor balance this is the earlier formula M_ref = M_rod + L·d·cos α + D·d·sin α.

## 6-component platform balance (datasheet Rev. A)

An external platform balance: a 200 × 200 mm plywood platform on six bar load cells with printed
flexure struts (80 mm, blade flexures 0.6 × 4 mm), on a 200 × 300 mm base plate with four mounting
holes. Assembled, not yet calibrated. **Planned mounting: inverted, on the test-section ceiling**
(platform down, the model hanging from it).

**Top view (on the table, platform up), O = centre of the platform's top surface** (D67: where
the fixture or the model is attached; the platform is 9 mm plywood, so O is 9 mm above the
datasheet's O on the underside)**:** the three
vertical (Fz) cells form an equilateral triangle (side 140 mm, radius 80.8 mm): cell 1 at the
upstream vertex on the centreline, cells 2 and 3 downstream on the +y and −y sides. The drag
cell 4 lies on the centreline, the two side-force cells 5 and 6 upstream and downstream (183 mm
apart along x). Cells 4–6 act 21.5 mm below the platform's underside, 30.5 mm below O.

| Cell | Measures | Capacity | Direction | x mm | y mm | z mm | Where |
|---|---|---|---|---|---|---|---|
| 1 | Fz | 5 kg | +z | −80.8 | 0 | any | Upstream vertex |
| 2 | Fz | 5 kg | +z | +40.4 | +70.0 | any | Downstream, +y side |
| 3 | Fz | 5 kg | +z | +40.4 | −70.0 | any | Downstream, −y side |
| 4 | Fx (drag) | 1 kg | +x | any | 0 | −30.5 | On the centreline |
| 5 | Fy | 1 kg | +y | −91.5 | any | −30.5 | Upstream |
| 6 | Fy | 1 kg | +y | +91.5 | any | −30.5 | Downstream |

The positions of cells 1, 5 and 6 are assumed and still to be verified. Fᵢ is the force from the
platform through strut i into cell i, positive along its direction; the equations give the
external load. **Loads about O** (F in N, M in N·mm):

    Fx = F4                                  Mx = 70.0·(F2 − F3) + 30.5·(F5 + F6)
    Fy = F5 + F6                             My = 80.8·F1 − 40.4·(F2 + F3) − 30.5·F4
    Fz = F1 + F2 + F3                        Mz = 91.5·(F6 − F5)

With the model at (0, 0, L) the datasheet's rule moves the moments there: Mx′ = Mx + L·Fy,
My′ = My − L·Fx, Mz′ = Mz (what the transfer above does with the balance upright).

**Electronics:** ESP32-S3-N16R8, six HX711 on channel A, gain 128 (B± unused), HX711s and bridges
on 3.3 V. Cell wires: red E+, black E−, white A−, green A+. DOUT/SCK per cell: 1: GPIO 11/12,
2: 13/14, 3: 15/16, 4: 17/18, 5: 39/40, 6: 41/42. Avoid GPIO 0, 3, 19, 20, 35–37, 43–46, 48. The
node template **6-component balance node** (`balance6`, ESP32-S3 only) has these pins; its
channels are `balance6.c1.raw` … `balance6.c6.raw`, which the preset uses.

**In the preset:** the table above, rated output 1.0 mV/V, mounting inverted, and the model point
(0, 0, 100) mm, **a placeholder: measure where the model is held** (its distance from the platform's top
surface) and enter it.

## 3-component floor balance (from the thesis)

Designed and built by Tobias Flieher in his bachelor thesis at FH JOANNEUM (*Konzeption,
Auslegung und Konstruktion einer Windkanal-Kraftmesswaage*). The mechanics are still in use; its
old software (an Arduino Uno R4 with three HX711 boards) is replaced by the force-balance node
and the backend.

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
  moment and one 5 kg cell for drag. The cells in use may differ (check their labels).
* **Geometry used by the old code:** lift cells 1 mm and 100 mm behind the leading edge (99 mm
  apart); drag acting 335 mm above the lift cells.

**Drag acts far above the two lift cells, so it tilts them.** 1 N of drag pushes one lift cell
down and pulls the other up by about 3.4 N (335 / 99). The sum (lift) is unaffected, but the
difference (the moment) gets about 0.33 N·m per newton of drag, as large as the moments being
measured. The weight calibration measures this crosstalk instead of modelling it.

**In the preset:** O under the rod, in the plane of the lift cells. `lift_front` +z at
(−29, 0, 0), `lift_rear` +z at (+70, 0, 0), `drag` +x at (0, 0, 20), model point (0, 0, 335),
upright, 10 / 10 / 5 kg, 1.0 mV/V; channels `balance.lift_front.raw`, `balance.lift_rear.raw`,
`balance.drag.raw` (the Force-balance node template). The geometry is approximate (the drag cell's
height above all): only the nominal values use it, the weight calibration measures the real
balance.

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

## Setting a balance up

System → Calibration → Force balance → **Setup** (admin PIN; not while a sequence runs):

1. **Choose the preset** (6-component platform, 3-component floor, or Custom to enter any
   balance). Choosing one fills the form; everything stays editable.
2. **Check each cell's channel** (the node must be adopted), and the mounting.
3. **Measure the model point** and enter it (for the platform balance the preset's value is a
   placeholder).
4. Save. The screen lists what the balance measures ("Measures: Fx Fy Fz Mx My Mz").
5. **Tare** with nothing on the model (Model or Calibration screen).
6. **Sign check** on the setup screen, with the live change of each cell since the tare: push the
   platform along +x: the cells with direction +x must rise; along +y: the +y cells; along +z (or
   lift it): the +z cells. A cell that falls instead: tick *Invert*. (For the platform balance: +x
   → cell 4 rises; +y → 5 and 6 rise; +z → 1–3 rise.)

The loads are now **nominal**. A weight calibration made with other cells than the ones chosen
now is kept but not used; each balance keeps its own, so switching between the two presets does
not lose either calibration.

## Weight calibration (System → Calibration → Force balance → Calibrate)

Known loads one at a time, each between two zeros, least squares, a check of how far off each
load case reads, save (D67). The admin PIN and the fan stopped. The calibration is a **session
kept on the Pi** as it goes: a reload, the kiosk restarting or another device carries on with it,
and a single case can be removed and captured again.

1. **Settings,** the same for every reading: how the balance stands during the calibration,
   **platform up** (on a table or the floor) or **platform down** (on the ceiling), which sets
   which way a weight pulls (−z or +z in the balance's axes); the **settling time** (default
   10 s, waited after Capture is pressed) and the **averaging time** (default 15 s, up to 120 s);
   the load plan (the preset's, or a CSV file).
2. **Load cases:** a zero (nothing on it, the fixture stays), the load, a zero; the zero after one
   case is the zero before the next (a zero older than 2 min before a load: a fresh one is
   suggested). Each reading waits the settling time, then averages the cells robustly: readings
   farther than 5 · 1.4826 · MAD from the median are left out (the HX711's occasional misread),
   the rest averaged. A case's reading per cell is its loaded reading minus the two zeros
   interpolated in time to it, so a slow drift over the session drops out. A load is a **weight**
   ("down") or a **pull** on a string led level over a ball-bearing pulley along +x, −x, +y or −y,
   its mass in grams (confirmed at each capture) and the point where it acts (mm, the balance's
   axes).
   * *Platform balance* (35 cases, on a cross of aluminium profiles on the platform, its x arm's
     top 23 mm and its y arm's top 53 mm above O, ±500 mm long, with a post at its centre):
     weights of 500, 750 and 1000 g at 250 and 500 mm out on each arm (A01–A14: lift, rolling and
     pitching moment); pulls of 150–600 g along ±x at 150, 275 and 400 mm up the post and at the
     ends of the y arm (B01–B09: drag, pitching and yawing moment); the same along ±y (C01–C10:
     side force, rolling and yawing moment); and two repeats (R01 = A08, R02 = B04), to see how
     well it repeats. The plan stays within the cells' capacity with the platform and the cross.
   * *Floor balance* (6 cases): weights of 500 and 700 g on the model, 20 mm in front of and 50 mm
     behind the rod (the model at 0°; the wizard has a helper for "d mm behind the rod"), and
     pulls of 500 and 700 g downstream over the pulley, the string tied around the model at the
     rod. A small printed cradle with a flat top keeps a weight from sliding off the curved
     surface; strings hanging below do not work (too little room above the floor).
3. **Flags, never refusals:** a case is marked when a cell moved during the averaging by more
   than twice its noise (*still moving*; the Capture buttons turn amber while a cell is not
   steady over the last 5 s), when it came back to zero worse than 0.5 % of the known load (in
   N with the rated scale, and above the zeros' noise), when more than 2 % of a reading's samples
   were left out, or when its zero before was older than 2 min.
4. **Fit and check.** At least two cases more than cells. The fit says in words what is missing
   when the cases cannot give every load ("Add a pull along y at a different x, so the yawing
   moment can be calibrated."), or when a cell hardly changed. The screen shows, per load, how far
   off each case reads and the root mean square per load. One case far off the others usually
   means the load was not where it was entered, or the platform was still moving: remove it or
   capture it again.
5. **Save.** The calibration keeps the settings and every reading of the session (zeros, loaded
   readings, their spread, samples left out, times); **Export CSV** gives the same per case with
   the fit's residuals. The last zero becomes the balance's zero when the balance stood as it is
   mounted. Calibrated the other way round (on the table, for a balance mounted platform down),
   the platform's own weight pulled the other way: the screens then ask for a tare where it is
   mounted. A new mounting in the setup asks for one too.

**A check after mounting** (*Check with known loads*): the same session with a few known loads
(the repeats, say), read with the calibration in use; nothing is fitted or changed. It shows
whether a calibration made on the table still holds on the ceiling or the floor.

**The pulley:** a string over a fixed shaft (a screwdriver, a hook) loses a share e^(μθ) of the
pull to friction, μ about 0.1–0.2 for fishing line on steel: 15–35 % over a quarter turn, and
anywhere in that band while nothing slides. Use a pulley that turns on a ball bearing (under
1 %).

## Quick calibration: cell scales (on the desk)

Before the balance can be loaded in every direction (no sting yet, the platform on a desk), the
quick calibration measures what weights alone can: each cell's scale (newtons per count). The
geometry of the setup is kept.

1. The same session as the full calibration: each weight between two zeros.
2. **Weights** on the platform, following the suggested plan: for the platform balance 500 g at
   250 and 500 mm out on the cross's arms; one weight is already enough, more show a misplaced
   one. For the floor balance two weights on the model and one pull.
3. **Optional pulls** over a pulley (a string tied to the post at the centre, 300 g, along +x,
   then along +y) give the horizontal cells 4 to 6 their scales too. Pushes by hand do not count:
   their force is not known.
4. **Fit and save** (*Quick calibration*). Cells that did not move keep their rated value (the
   screen says so). The fit is refused only when the cells that moved cannot be told apart (four
   lift cells and one weight at the centre, say).

A load counts as calibrated this way when the cells that carry it have measured scales (each at
least half its largest cell's share): with weights only, the platform balance's lift, rolling
and pitching moment; its drag, side force and yawing moment stay nominal until the pulls or the full
calibration. The screens mark each load. A full calibration made later takes over (the newest
calibration made with the cells in use is used).

A change of the angle of attack needs **no** tare (D51): the balance does not turn with the model,
and the model's weight changes only the moment, by about W·x·(1 − cos α), x being the distance of its
centre of gravity from the rod. Tare again after mounting a different model: it weighs differently,
and the Model screen asks for it.
