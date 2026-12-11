# The sign check

A load cell wired the other way round reads a push as a pull. The sign check finds such
cells before you calibrate: you push the platform by hand along one axis, and the screen
shows whether each cell along that axis moves the way it should. A cell that moves the wrong
way gets **Invert**. It takes a few minutes and needs no weights.

Do it after every new setup or rewiring, and before a weight calibration.

## Before you start {#before}

* The balance is set up, each cell with its channel: see
  [Setting up the force balance](help:balance/balance-setup).
* The balance's node is online on [Nodes](app:nodes).
* The fan is stopped.
* Ideally the balance was **tared** with nothing on it (the **Tare** button in the Force balance
  panel on the Calibration screen). Without a tare, use **Zero here** (below).

## Check each axis {#check}

1. Open [System](app:system) → *Calibration* → *Force balance* → **Setup** (admin PIN) and
   scroll down to **Sign check**.
2. **The starting point.** The changes are counted from the balance's tare. If something has
   been put on the balance since, or a cell has no tare yet, take your hands off and tap
   **Zero here**: the readings now count as zero for this check. The balance's tare is not
   changed.
3. Under **What do you push now?** tap one axis, for example **Downstream (+x)**. Only the
   axes that some cell measures along are offered.
4. The line below says what to expect, for example *Push the platform downstream (+x): cell 4
   should rise.*
5. Push the platform gently along that axis and hold it. Push until every cell named moves at
   least the amount the screen gives (2 % of the cell's capacity: about 20 g on a 1 kg cell,
   200 g on a 10 kg cell).
6. Each cell named gets a mark:
   * **✓**: it moves the right way.
   * **falls** or **rises**: it moves the wrong way. A button **Tick Invert for cell …**
     appears: tap it.
7. When every cell is right, the line says *All right along this axis.* Choose the next axis
   and repeat.
8. Tap **Save** at the bottom of the dialog: *Invert* is only kept when you save.

![The sign check: the push, the cells it should move and the change of every cell](img/balance-sign-check.webp "The sign check")

The table shows every cell's change from zero, in grams on the cell (worked out from its
capacity and rated output, so only roughly), with ▲ or ▼ once it moves clearly.

## What each push should do {#rules}

The push along z is always **towards the base** of the balance, which is easier than lifting:

| Mounting | z push | Cells along +z |
|---|---|---|
| Platform up | **Down (−z)**: press the platform down | should fall |
| Platform down (on the ceiling) | **Up, towards the ceiling (−z)**: push the platform up | should fall |

They fall because a cell's direction is the way the platform pushes it for a *rising*
reading, and pressing towards the base pushes the +z cells the other way. Along x and y the
push is towards +x (downstream) and +y: cells pointing that way should rise, cells pointing the
other way should fall.

For the presets:

| Push | 6-component platform | 3-component floor |
|---|---|---|
| Downstream (+x) | cell 4 rises | the drag cell rises |
| Towards +y | cells 5 and 6 rise | (no cell along y) |
| Towards the base (−z) | cells 1, 2 and 3 fall | both lift cells fall |

> **Tip:** The words of the z push follow the **mounting in the setup**. If a balance set up as
> *Platform down* stands on a desk for now, "up, towards the ceiling" means towards its base:
> press it down.

## Good to know {#notes}

* Only the cells along the axis you chose are judged. A cell along another axis that wobbles
  a little is never offered *Invert*.
* *Invert* is offered only when every cell of that push clearly moves. Push harder if the line
  still says *Push until all its cells move*.
* If a cell moves the wrong way after you ticked *Invert*, check its wiring too: a cell can
  also be on the wrong channel. Press each cell by hand and watch which row moves.
* The sign check does not change the calibration. Ticking *Invert* after a weight calibration
  keeps it (the calibration measured the cells as they are).

## If something goes wrong {#problems}

| What you see | What to do |
|---|---|
| *No cell sends readings now* | Choose the cells' channels above, and check that the balance's node is online. |
| *tap Zero here* in a cell's row | The cell has no tare yet (it is new, or on another channel). Hands off, then **Zero here**. |
| *no reading* | That cell's channel sends nothing: check the node and the cell's wiring. |
| The wrong cell moves | Two cells have their channels swapped: swap the channels in the table. |
| A cell does not move at all | Check that it is connected and carries the platform. |
