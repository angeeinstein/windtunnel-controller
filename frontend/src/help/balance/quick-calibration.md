# Quick calibration of the force balance

Until the force balance is calibrated with weights, its forces are **nominal**: worked out
from where the load cells sit and from their rated output, about ±15 % off. The quick
calibration measures what known weights alone can measure: **how many newtons each load cell
reads per count** (its scale). It is made on a desk, before the balance is mounted, or
whenever the full calibration in the tunnel is not possible yet. The balance's geometry
from its setup is kept. A full calibration made later in the tunnel replaces it.

## Before you start {#before-you-start}

* The balance is set up: [System](app:system) → *Calibration* → *Force balance* →
  **Setup** (admin PIN). There you choose the preset (*6-component platform* or
  *3-component floor*), each load cell's channel, how the balance is mounted, and where the
  model is held. See [Setting up the force balance](help:balance/balance-setup).
* The **sign check** in Setup is done: push the platform along each axis; the cells of that
  axis must move the way the screen says. A cell that moves the wrong way gets *Invert*. See
  [The sign check](help:balance/sign-check).
* The balance's node is online on [Nodes](app:nodes), and every cell's value moves when you
  press on it.
* Known weights, their mass known to the gram: for the platform balance 500 g, on the cross of
  profiles (and 300 g, a string and a pulley for the optional pulls); for the floor balance
  500 g, and a string over the pulley for its pull.
* The fan is stopped. The calibration needs the admin PIN.

## Calibrate {#calibrate}

1. Open [System](app:system) → *Calibration*. In the **Force balance** panel tap
   **Calibrate**.
2. **Kind**: choose **Quick: cell scales**, then **Next**.

   ![The first step: quick (cell scales), full (measured matrix) or a check](img/balance-quick-or-full.webp "Quick, full or check")

3. **Settings**: say how the balance stands during the calibration:
   * **Platform up (on a table or the floor)**: on the desk.
   * **Platform down (on the ceiling)**: already mounted upside down.

   This decides which way a weight pulls on the cells. The settling and averaging times (10 s
   and 15 s) can stay. Tap **Start**.
4. **Known loads**: each load is captured between two zeros, the way the
   [full calibration](help:balance/full-calibration#zeros) does it:
   1. With nothing on the platform (the fixture stays on), tap **Capture the zero**.
   2. Put the weight exactly where the next line of the *Suggested plan* says: on the
      platform balance on the cross, 250 or 500 mm out on an arm; on the floor balance on the
      model, a distance in front of or behind its rod. Wait until the cells say **steady**.
   3. Tap **Capture**, type the mass you really used in grams, then **Set**.
   4. Take the weight off and tap **Capture the zero**.

   A tick marks each captured line. One weight is already enough; more weights show up a
   misplaced one. The lines marked *Optional* are pulls over a pulley (a string tied to the
   post at the centre, led level over the pulley): they give the horizontal cells (4 to 6 on
   the platform balance) their scales too. A push by hand does not count: its force is not
   known. The calibration is kept on the tunnel computer as it goes.
5. **Fit** fits the scales. **Result** shows:
   * which loads are now **calibrated (cell scales)** and which are **still nominal**;
   * notes such as *Cell 4 did not move with these loads: it keeps its rated value*;
   * for each captured load, how far off the balance now reads it, in N and N·m.
6. A load far off the others was probably not where you entered it, or the platform was
   still moving: remove it with its **×** button, or go **Back** and capture it again. Then tap
   **Save calibration**.

## What you should see {#result}

On the 6-component platform balance with weights only:

| Load | After the quick calibration |
|---|---|
| Fz (lift), Mx (roll), My (pitching moment) | Calibrated (cell scales) |
| Fx (drag), Fy (side force), Mz (yaw) | Still nominal, unless you made the optional pulls |

A load counts as calibrated when every cell that carries most of it got a measured scale.
Cells that did not move keep their rated value. The Calibration screen then shows the
balance as **cell scales**, and the Model and Tunnel screens mark the loads that are still
nominal.

The differences in the check table should be a few grams' worth: 1 g of weight is
0.0098 N.

## After the calibration {#after}

* **Standing as mounted:** if the balance stood during the calibration as it is mounted,
  the last zero of the calibration becomes the balance's zero. If not (calibrated platform up on the
  desk, mounted platform down on the ceiling), the platform's own weight now pulls the other
  way: once it is mounted, **tare** it there. The [Model](app:model) screen asks for it.
* **Tare again** whenever the model is changed: it weighs differently. A change of the angle
  of attack needs no tare.
* **In the tunnel:** make the **full calibration** (*Full: measured matrix* in the first
  step) when the balance can be loaded in every direction. It measures how every load shows
  on every cell, so it also catches what the geometry gets wrong (such as drag tilting the
  lift cells). It replaces the quick calibration: the newest calibration made with the cells
  in use is the one used. See [Full calibration](help:balance/full-calibration).

## If something goes wrong {#problems}

| What you see | What to do |
|---|---|
| *Calibrate* is greyed out | A cell has no channel: set it in **Setup**. |
| *No cell moved with these loads* | Check that the node is online and that the weights were on the platform when you tapped Capture. |
| *These loads cannot tell the scales of the cells that moved apart* | Several cells always moved together (one weight at the centre on four lift cells, say). Add a weight at another place. |
| *With this few loads a misplaced weight cannot be seen* | It is only a hint: add one or two more weights to be sure. |
| One load reads far off | Remove it and capture it again, with the weight exactly on its mark and the platform still. |
| The forces jump after turning the balance over | Tare it where it is mounted (see above). |

> **Warning:** The quick calibration does not measure how the loads mix (crosstalk). On the
> 3-component floor balance, drag acts far above the lift cells and tilts them; only the
> full calibration in the tunnel takes that into account.
