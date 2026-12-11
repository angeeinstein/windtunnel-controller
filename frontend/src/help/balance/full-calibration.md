# Full calibration of the force balance

The full calibration measures the balance as it really is. You put known loads on it one at a
time, weights and pulls on a string over a pulley, each at a known place, and the tunnel
computer works out how every load shows on every cell (the **calibration matrix**). It also
catches what the setup's geometry gets wrong. Make it whenever the balance or its cells change.
Until then the forces are only nominal or from a [quick calibration](help:balance/quick-calibration).

The calibration is kept on the tunnel computer as it goes: you can close the window, reload the
page or carry on from another screen, and nothing captured is lost.

## Before you start {#before-you-start}

* The balance is [set up](help:balance/balance-setup) and the
  [sign check](help:balance/sign-check) is done.
* The balance's node is online on [Nodes](app:nodes).
* The fan is stopped and the air still. Each capture holds the fan off.
* The fixture the loads are put on (for the platform balance: the cross of profiles with the
  post at its centre) is mounted. It stays on for the whole calibration, the zeros included.
* Known weights, weighed to the gram, a string and a pulley.
* The admin PIN.

> **Warning:** Use a pulley that turns on a ball bearing. A string over a fixed shaft (a
> screwdriver, a hook) loses 10 to 30 % of the pull to friction, and how much depends on
> whether the weight last moved up or down: the horizontal loads would come out wrong.

## Calibrate {#calibrate}

1. Open [System](app:system) → *Calibration*. In the **Force balance** panel tap
   **Calibrate**.
2. **Kind:** choose **Full: measured matrix**, then **Next**. (A calibration already in
   progress shows here: **Continue** carries on with it.)
3. **Settings:**
   * How the balance **stands during the calibration**: **Platform up (on a table or the
     floor)** or **Platform down (on the ceiling)**. It decides which way a weight pulls.
   * The **times**: **Settle** (default 10 s) is waited after you press Capture, for the cells
     to calm down after a load was put on or taken off; then the cells are averaged for
     **Average** (default 15 s, up to 120 s). The same for every reading.
   * The **load plan**: the suggested one, or one [from a CSV file](#csv).

   Tap **Start**.
4. **Known loads.** Each load case is a zero, the load, and a zero again:
   1. With nothing on the balance (the fixture stays), tap **Capture the zero**.
   2. Put the next load of the plan on, exactly as its line says. Wait until the cells say
      **steady**, then tap its **Capture** and confirm the mass you really put on, in grams.
   3. Take the load off and tap **Off: capture the zero** on the same line (or **Capture the
      zero** in the box at the top). That zero is also the zero before the next load.

   The box at the top and the line at the bottom of the window always say what to do next, and
   count down while a capture runs. Work through the plan the same way; each line gets a tick.
5. When there are enough load cases, tap **Fit**.
6. **Result:** look at the table (see [Read the result](#check)). Remove a case that is far off
   with its **×**, then go **Back** and capture it again if you want it in. Then tap
   **Save calibration**.

![The known loads of the 6-component balance: what to do next, the cells with their steadiness, and the plan with Capture buttons](img/balance-plan.webp "The known loads")

## The zero before and after each load {#zeros}

Load cells drift slowly, with the temperature and as they creep under a load. Over a
calibration of an hour or two that drift would end up in the matrix. So each load case is
compared with the zero just before it and the zero just after it, the two taken in proportion to
when the load was read: a slow drift drops out.

Each captured case shows **Back to zero**: how far the cells came back after the load was taken
off, the largest of them in N. A few thousandths of a newton is normal.

If more than 2 minutes pass between a zero and the next load, the box asks for a fresh zero
first. You can capture the load anyway; the case is then marked.

## Marks on a case {#flags}

A case is captured whatever happens, and kept. When something was not right it gets a mark ⚑ with
the reason:

| Mark | Meaning | What to do |
|---|---|---|
| *Still moving while it was averaged* | A cell drifted by more than twice its noise during the averaging. | Usually fine. If the case is far off in the result, remove it and capture it again, waiting longer before pressing Capture. (The settling time is the same for the whole calibration: a longer one needs a new calibration.) |
| *Did not come back to zero* | After the load, a cell was more than 0.5 % of the load away from its zero before. | Check that the load is fully off and nothing was bumped. Capture the case again. |
| *Many samples left out as outliers* | More than 2 % of a cell's readings were far off the others. | A loose wire or interference. Check the node; capture again. |
| *The zero before was taken … min before the load* | No fresh zero before this load. | If it reads far off, remove it and capture it again after a fresh zero. |
| *Fewer readings than usual* | The node dropped out for part of a reading. | Check the node's WiFi; remove the case and capture it again. |

While a cell still moves, the Capture buttons are amber and say *(still moving)*: they work all
the same.

## Averaging {#averaging}

Each reading is the mean of the cells' readings over the averaging time, with single readings
far off the others left out (an HX711 now and then reads one value badly wrong). How many were
left out is kept with the case. A longer averaging time gives less noise; the zeros before and
after each case take care of slow drift.

## The suggested plan {#plan}

The plan covers every load the balance measures:

| Balance | Loads | What they calibrate |
|---|---|---|
| 3-component floor (6 loads) | 500 g and 700 g on the model, 20 mm in front of the rod and 50 mm behind it (model at 0°); pulls of 500 g and 700 g downstream over the pulley, the string tied at the rod | lift and pitching moment (the weights at two places), drag (the pulls) |
| 6-component platform (35 loads) | On a cross of profiles on the platform (its x arm's top 23 mm, its y arm's top 53 mm above the platform) and a post at its centre: weights of 500 g to 1000 g at 250 and 500 mm out on each arm (A01–A14); pulls of 150 g to 600 g along ±x (B01–B09) and ±y (C01–C10), at 150, 275 and 400 mm up the post and at the arms' ends; and two repeats (R01, R02) | lift, rolling and pitching moment (the weights); drag and pitching moment (the x pulls); side force and rolling moment (the y pulls); yawing moment (the pulls at the arms' ends); how well it repeats (the repeats) |

For a custom balance there is no plan: enter each load yourself, or [load a plan from a file](#csv).

### A plan from a CSV file {#csv}

In **Settings**, choose **From a CSV file…** and pick the file (on a laptop or phone: the tunnel's
touchscreen has no files to pick). It needs a first line naming the columns:

| Column | Meaning |
|---|---|
| `name` (optional) | A short name, e.g. A01 |
| `direction` | `down` (a weight), `+x`, `-x`, `+y` or `-y` (a pull) |
| `grams` | The mass |
| `x_mm`, `y_mm`, `z_mm` | Where it acts, in mm from O (the platform balance: the centre of the platform's top surface), in the balance's axes |

Other columns are ignored. Commas or semicolons separate the columns (with semicolons, decimal
commas work too, as a German spreadsheet saves them). If the file's points are measured from
somewhere else, for example a fixture's own zero, enter that place as the **offset**: it is added
to every point. A file that cannot be read is refused at **Start** with the line and what is
wrong, and nothing changes.

### A load that is not in the plan {#other-load}

Under **Another load** you can capture any load:

1. The direction: **Weight (down)**, **Pull downstream (+x)**, **Pull upstream (−x)**,
   **Pull towards +y** or **Pull towards −y**.
2. Where it acts:
   * **At a point (x, y, z):** in mm from O, in the balance's axes.
   * **On the model:** **In front of the rod** or **Behind the rod**, and **Distance** from the
     middle of the rod to the middle of the weight (or where the string is tied), along the
     chord, the model at 0°. A place off an airfoil is refused with a note.
3. **Weight:** the mass in grams (on a string: the mass hanging on it).
4. **Capture: …** names the load once more; tap it.

The drawing *From above: the loads* shows every load captured: a ring for a weight (with a
cross when it pushes into the page, platform up; with a dot when out of it, platform down), an
arrow for a pull, the one being set up in blue.

## Why at least two loads more than cells {#enough}

**Fit** stays grey until there are at least as many load cases as cells plus two (5 for the
floor balance with 3 cells, 8 for the platform balance with 6). With only as many loads as cells,
the fit could pass exactly through every load, whatever was wrong: the result would show 0
everywhere and could not reveal a weight that was not where you entered it. The extra loads
are what makes a mistake visible.

The loads must also be different enough: weights at two places at least, and pulls for the
drag. When they are not, the fit says in words what is missing, for example *Add weights at
places farther apart along the flow (different x), so the pitching moment can be calibrated.*

## Read the result {#check}

The last step shows:

* **With this calibration:** which loads are now *calibrated (measured matrix)*.
* A table with one row per load case: how far off the known load the balance reads it with this
  calibration, per measured load, in N and N·m. 1 g of weight is 0.0098 N. A case with a mark
  shows ⚑.
* A case still waiting for its zero after it is left out, said so above the table.
* **Typical (root mean square)** per load: how far off a load typically reads, a fair figure for
  the calibration's accuracy.
* **Largest differences** per load.

What to look for:

| In the table | Meaning |
|---|---|
| All rows small (a few grams' worth) | Good. Save. |
| One row far off the others | That load was probably not where you entered it, or the balance was still moving. Remove it with **×** (the fit is computed again); go **Back** and capture it again if you want it in. **Again** on its plan line alone adds a second case and keeps the far-off one. |
| The two repeat cases differ from their first capture | The balance does not repeat well: a loose part, or friction in the pulls. |
| Many rows far off | A wrong mass or place in several loads, or a cell that does not carry the platform properly. Check and capture again. |

## Export {#export}

**Export CSV** (at the bottom, from the known loads on; not on the tunnel's touchscreen, where the
file would land on the tunnel computer: use a laptop or phone) saves every load case: its load, per
cell the zero before, the loaded reading, the zero after, the case's reading, how far it came
back to zero, its spread and how many readings were used and left out, the times, the marks,
and how far off the fit reads it. The same readings are kept with the saved calibration.

## After saving {#after}

* **Tare it.** The calibration's zeros were taken with the fixture on, and maybe standing
  otherwise than mounted (the platform's own weight then pulls the other way). Take the fixture
  off, mount the model, and tare the balance where it is mounted. The [Model](app:model) screen
  asks for it.
* The Calibration screen shows the balance as **calibrated**, with the date, *measured
  matrix*, how many loads, and the largest difference per load. The *nominal* marks on the
  screens go.
* The newest calibration made with the cells in use is the one used. It replaces a quick
  calibration.

## Check it after mounting {#check-mounted}

A calibration made on the table holds on the ceiling or the floor too: the cells read the same
per newton, only the zero changes (tare after mounting). To see that it does, check it with a few
known loads where it is mounted:

1. Tare the balance where it is mounted.
2. **Calibrate** → **Check with known loads** → **Next**. Choose how it stands now, **Start**.
3. Capture a few loads of the plan as above (the repeat cases R01 and R02, for example), each
   between two zeros.
4. **See the check** shows how far off the calibration in use reads each of them. Nothing is
   changed. If they read off by much more than in the calibration's result, calibrate again
   where it is mounted.

## Check it with a weight at a new place {#check-new-place}

The result only shows how well the calibration fits the loads it was made from. To see how well
it measures, put one weight at a place **not** used in the calibration:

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
| *Capture the zero first* | A load is captured only after a zero: take the load off, capture the zero. |
| *A calibration with … load cases is in progress and not saved* | Starting a new one asks first: its cases are lost. **Continue** it instead from the first step. |
| *No data from the load cell …* | The balance's node is offline or a cell gives no readings. Check it, then capture again. |
| *The fan or a motor was started during the capture* | Nothing was kept: capture again with the fan stopped. |
| *Capture at least … load cases in all* | Add load cases until there are two more than cells. |
| *Nothing in these load cases gives a …* | Add the kind of load the message names (a pull for the drag, for example). |
| *These load cases cannot tell the … from the other loads* | Add the load the message suggests, at another place. |
| *Load cell '…' hardly changed with the loads* | Check that the cell is connected and carries the platform. |
| *The balance's cells were set up again since this calibration started* | A cell (its channel, direction, place or rated values) was changed meanwhile: the cases belong to the cells before. Start a new calibration. Changing the model point or the balance's name does not matter. |
| One load reads far off | Remove it, and capture it again with the load exactly on its mark and the platform still. |
| The forces jump after turning the balance over | Tare it where it is mounted (see [After saving](#after)). |
