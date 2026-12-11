# Results tables

Each `capture` line of a sequence adds one row to a results table: the average of every
measured channel over the capture, with its spread, the loop values and the outputs as the
sequence had set them. The results screen shows the table as it fills, plots any two of its
columns, and exports it as a CSV file for MATLAB, Python or a spreadsheet.

![A results table with its plot](img/seq-results.webp "The results screen")

## What a capture stores {#capture}

`capture 10 s as "polar"` averages over the next 10 s and then adds a row to the table
*polar* of this run of the sequence. The row holds:

| Part | What it is |
|---|---|
| **The loop values** | The value of every `for` loop around the capture, e.g. `v` = 15 and `a` = 4. |
| **The outputs set** | The value of every output the sequence has set so far, e.g. *set airspeed* 15, *set aoa* 4. |
| **Every channel** | For every measured and calculated channel that had fresh values during the capture (airspeed, forces, coefficients, the sensors, the formulas): the **mean**, the **spread** (standard deviation) and the **number of samples**. |
| **The time** | The middle of the capture. |

* Only good samples count (status *ok*, or *simulated* in the demo), by the time each was
  measured, so the capture's values belong exactly to its time. It waits up to 1 s after its
  end for samples that were measured in time but arrive late.
* Each table and each run keeps its rows apart: running the sequence again makes a new set of
  tables, and the old ones stay.
* Results are measurements: nothing deletes or changes them. They stay when you delete the
  sequence (under its name) or the run, and when old recorded samples are deleted to free
  space.
* A capture that is running when you tap **Pause** is thrown away and made again after
  **Resume**. A capture that is cut short by STOP or a problem adds no row.

## The results screen {#screen}

Open it from the [Sequences](app:sequences) list (**Results** beside a sequence, or a line
under **Latest results**), or with **Open results** in the running view.

* **The title** says the table, the sequence, when it ran and how many rows it has;
  *filling while the sequence runs* while it is still running (new rows appear as each
  capture finishes).
* **The list at the top right** switches to another table or another run of the same
  sequence.
* **The table**: one row per capture, the loop values first, then the outputs set
  (*set airspeed*), then each channel's mean. **All columns** also shows the raw node
  channels (such as `balance.drag.raw`); **Fewer columns** hides them again. The spread
  and the number of samples are not shown in the table.
* **The plot** draws any two columns: choose them under **Across** and **Up**.

### Plot presets {#presets}

When the table has the columns for them, buttons above the plot set the axes at once:

| Preset | Across | Up |
|---|---|---|
| **C_L vs α** | the angle of attack | the lift coefficient |
| **C_D vs α** | the angle of attack | the drag coefficient |
| **Drag polar** | the drag coefficient | the lift coefficient |
| **Lift vs α** | the angle of attack | the lift |

The angle of attack is the measured `aoa` column, else the set angle (*set aoa*), else a
loop variable called `alpha` or `a`.

* When the table has **two or more loop variables**, the plot draws **one line per value of
  the outer loop** (*one line per v*): in the polar example, one line per airspeed.
* For a measured column on **Up**, each point has a bar of ± its spread.

## Export CSV {#export}

Tap **Export CSV** on the results screen to download the table shown.

* On the **touchscreen** a download would land on the tunnel computer, so it explains instead:
  open the page on a laptop or phone connected to the tunnel (same address, Sequences →
  Results) and export there, or save the whole run to a USB stick on the [Data](app:data)
  screen (the run is called *Sequence ·* and the sequence's name). See
  [Exporting data](help:measuring/data-export).
* The file is called `<sequence>_<table>_<date>_<time>.csv`, for example
  `Polar_at_three_speeds_polar_2026-12-11_1405.csv` (spaces and other signs become `_`; the
  time is when the run started).

The file:

| Line | What it holds |
|---|---|
| 1: names | `t`, then the loop values, the outputs set (`set_airspeed`, `set_aoa`), then for each channel its mean, its spread and its number of samples: `lift`, `lift_std`, `lift_n`, `cl`, `cl_std`, `cl_n` … |
| 2: units | `s`, `m/s`, `°`, `N` … (empty for a value without a unit) |
| 3 and on | one row per capture |

* `t` is the capture's middle, in seconds from the start of the run.
* Names are made usable as MATLAB names: other signs become `_` (`balance.drag.raw` →
  `balance_drag_raw`), and a name that does not start with a letter gets an `x` in front.
  A loop variable named like a channel gets `_loop` (`airspeed_loop`).
* Columns are always separated by commas and use a decimal point, whatever the decimal
  separator chosen under System → Display. Numbers have up to 10 significant digits.
* An empty cell means the channel had no good samples during that capture. The `_n` column
  (no unit) says how many good samples each mean is made of.

## Read it in MATLAB or Python {#matlab-python}

MATLAB reads the units line with `VariableUnitsLine`:

```matlab
T = readtable('Polar_at_three_speeds_polar_2026-12-11_1405.csv', 'VariableUnitsLine', 2);
T.Properties.VariableUnits          % the units, column by column
for v = unique(T.v)'                % one line per airspeed
    r = T.v == v;
    errorbar(T.a(r), T.cl(r), T.cl_std(r), 'o-'); hold on
end
xlabel('\alpha (°)'); ylabel('C_L'); legend("v = " + unique(T.v) + " m/s")
```

In Python with pandas, skip the units line:

```python
import pandas as pd
f = "Polar_at_three_speeds_polar_2026-12-11_1405.csv"
df = pd.read_csv(f, skiprows=[1])                  # line 2 holds the units
units = pd.read_csv(f, nrows=1).iloc[0]            # the units, by column name
for v, g in df.groupby("v"):
    print(v, g[["a", "cl", "cl_std"]])
```

## If something goes wrong {#problems}

| What you see | What to do |
|---|---|
| *This run captured nothing* | The sequence ended before a capture finished (STOP, a problem), or it has no `capture` line. |
| *No rows with both values yet* | The two columns chosen for the plot are never filled in the same row. Choose others. |
| A column is empty in some rows | That channel had no good samples during those captures (node offline, sensor error). |
| No preset buttons | A preset needs both of its columns: the angle of attack with C_L, C_D or the lift, or C_D with C_L. Choose the axes under **Across** and **Up**. |
| *Export CSV* explains instead of downloading | You are on the touchscreen: export on a laptop or phone, or the whole run to a USB stick under Data. |
| A table has *… 10000 rows, as many as one run can have* | One run holds at most 10 000 rows per table: split the sequence. |
