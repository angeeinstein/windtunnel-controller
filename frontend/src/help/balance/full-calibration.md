# Full calibration of the force balance

The full calibration measures the balance as it really is. You put known loads on it one at a
time, weights and pulls on a string over a pulley, each at a known place, and the tunnel
computer works out how every load shows on every cell (the **calibration matrix**). It also
catches what the setup's geometry gets wrong, such as the drag tilting the lift cells of the
floor balance. Make it in the tunnel, with the balance mounted, whenever the balance or its
cells change. Until then the forces are only nominal or from a
[quick calibration](help:balance/quick-calibration).

## Before you start {#before-you-start}

* The balance is [set up](help:balance/balance-setup) and the
  [sign check](help:balance/sign-check) is done.
* The balance's node is online on [Nodes](app:nodes).
* The fan is stopped and the air still. Each capture holds the fan off while it averages.
* The model is mounted and the right model is chosen on the [Model](app:model) screen: places
  on the model are measured from its rod.
* Known weights, their mass known to the gram, a string and a pulley. For the floor balance:
  500 g and 700 g. For the platform balance: 1000 g, 2000 g and 300 g.
* The admin PIN.

> **Tip:** On the curved top of an airfoil a weight slides. A small printed cradle with a flat
> top and a centre mark keeps it in place and puts it where you entered it.

## Calibrate {#calibrate}

1. Open [System](app:system) → *Calibration*. In the **Force balance** panel tap
   **Calibrate**.
2. **Quick or full:** choose **Full: measured matrix**, then **Next**.
3. **Tare:**
   1. Say how the balance stands now: **Platform up (on a table)** or **Platform down
      (mounted on the ceiling)**. This decides which way a weight pulls on the cells, and stays
      the same for the whole calibration.
   2. Set the model to **0°**: places on the model are measured from its rod along the chord.
   3. Take everything off the model and the balance, wait until the values in the table are
      calm, then tap **Tare (average 5 s)**. When it says *Tared*, tap **Next**.
4. **Known loads.** Work through the *Suggested plan*, one line at a time:
   1. Put the load on exactly as the line says (a weight on the model, or a pull: a string
      tied where the line says, led level over the pulley, the weight hanging on it).
   2. Wait until the readings in the table are calm.
   3. Tap **Capture**, type the mass you really used in grams, then **Set**. The Pi averages
      5 seconds.
   4. Take the load off.

   The line gets a tick; *… of … done* counts them. **Again** captures a line once more.
5. When there are enough loads, tap **Next**. The fit is computed.
6. **Check and save:** look at the table (see [Read the check](#check)). Remove a load that is
   far off with its **×**, or go **Back** and capture it again. Then tap
   **Save calibration**.

![The known loads of the 3-component floor balance: the suggested plan with Capture buttons, and the loads drawn from above](img/balance-plan.webp "The suggested plan")

## The suggested plan {#plan}

The plan covers every load the balance measures:

| Balance | Loads | What they calibrate |
|---|---|---|
| 3-component floor (6 loads) | 500 g and 700 g on the model, 20 mm in front of the rod and 50 mm behind it (model at 0°); pulls of 500 g and 700 g downstream over the pulley, the string tied at the rod | lift and pitching moment (the weights at two places), drag (the pulls) |
| 6-component platform (20 loads) | 1000 g and 2000 g at the centre and 80 mm from it towards each edge; pulls of 300 g downstream and upstream, 40 and 100 mm out from O; pulls of 300 g to +y and −y, 60 mm upstream and downstream of the centre and at the centre | lift, rolling and pitching moment (the weights); drag (the x pulls); side force, yawing and rolling moment (the y pulls) |

For a custom balance there is no plan: enter each load yourself.

### A load that is not in the plan {#other-load}

Under **Another load** you can capture any load:

1. The direction: **Weight (down)**, **Pull downstream (+x)**, **Pull upstream (−x)**,
   **Pull towards +y** or **Pull towards −y**.
2. Where it acts:
   * **On the model:** **In front of the rod** or **Behind the rod**, and **Distance** from the
     middle of the rod to the middle of the weight (or where the string is tied), along the
     chord. The drawing of the model shows where. A place off an airfoil is refused with a note.
   * **At a point (x, y, z):** in mm from O, in the balance's axes.
3. **Weight:** the mass in grams (on a string: the mass hanging on it).
4. **Capture: …** names the load once more; tap it.

The drawing *From above: the loads* shows every load captured: a ring for a weight (with a
cross when it pushes into the page, platform up; with a dot when out of it, platform down), an
arrow for a pull, the one being set up in blue.

## Why at least two loads more than cells {#enough}

**Next** stays grey until there are at least as many loads as cells plus two (5 for the floor
balance with 3 cells, 8 for the platform balance with 6). With only as many loads as cells,
the fit could pass exactly through every load, whatever was wrong: the check would show 0
everywhere and could not reveal a weight that was not where you entered it. The extra loads
are what makes a mistake visible.

The loads must also be different enough: weights at two places at least, and pulls for the
drag. When they are not, the fit says in words what is missing, for example *Add weights at
places farther apart along the flow (different x), so the pitching moment can be calibrated.*

## Read the check {#check}

The last step shows:

* **With this calibration:** which loads are now *calibrated (measured matrix)*.
* A table with one row per load you captured: how far off the known load the balance reads it
  with this calibration, per measured load, in N and N·m. 1 g of weight is 0.0098 N.
* **Largest differences** per load.

What to look for:

| In the table | Meaning |
|---|---|
| All rows small (a few grams' worth) | Good. Save. |
| One row far off the others | That load was probably not where you entered it, or the balance was still moving. Remove it with **×** (the fit is computed again), or go **Back** and capture it again. |
| Many rows far off | A wrong mass or place in several loads, or a cell that does not carry the platform properly. Check and capture again. |

## After saving {#after}

* **Standing as mounted:** if the balance stood during the calibration as it is mounted, the
  tare from the start becomes the balance's zero. If not (calibrated platform up on a desk,
  mounted platform down on the ceiling), the platform's own weight now pulls the other way:
  tare it where it is mounted. The [Model](app:model) screen asks for it.
* The Calibration screen shows the balance as **calibrated**, with the date, *measured
  matrix*, how many loads, and the largest difference per load. The *nominal* marks on the
  screens go.
* The newest calibration made with the cells in use is the one used. It replaces a quick
  calibration.

## Check it with a weight at a new place {#check-new-place}

The table in the wizard only shows how well the calibration fits the loads it was made from.
To see how well it measures, put one weight at a place **not** used in the calibration:

1. With the fan stopped, tare the balance with nothing on the model (**Tare balance** on the
   Tunnel screen).
2. Put a known weight on the model at a new distance from the rod, the model at 0°.
3. Read the lift and the moment on the [Model](app:model) or [Tunnel](app:tunnel) screen.
   The lift should read about −m · g (the weight pulls down), and the pitching moment
   m · g · d, d being the weight's distance behind the moment reference point (the quarter
   chord): positive (nose up) behind it, negative in front of it.

If the moment is right within a few thousandths of a N·m, the balance measures the moment
well. Until such a check, the moment is marked *rough*: see
[How good the moment is](help:balance/nominal-and-accuracy#moment).

## If something goes wrong {#problems}

| What you see | What to do |
|---|---|
| *Calibrate* is greyed out | A cell has no channel: set it in **Setup**. |
| *There is still flow in the tunnel* | Wait until the air is still (below 1.5 m/s). |
| *Capture at least … load cases in all* | Add loads until there are two more than cells. |
| *Nothing in these load cases gives a …* | Add the kind of load the message names (a pull for the drag, for example). |
| *These load cases cannot tell the … from the other loads* | Add the load the message suggests, at another place. |
| *Load cell '…' hardly changed with the loads* | Check that the cell is connected and carries the platform. |
| *The sensors were changed after the points were captured* | A cell's channel was changed meanwhile. Start the calibration again. |
| *The balance was set up again meanwhile* | The setup was saved elsewhere: the calibration starts again with its cells. Tare first. |
| One load reads far off | Remove it, and capture it again with the load exactly on its mark and the platform still. |
| The forces jump after turning the balance over | Tare it where it is mounted (see [After saving](#after)). |
