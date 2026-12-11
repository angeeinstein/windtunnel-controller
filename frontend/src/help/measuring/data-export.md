# Exporting data

The tunnel records every channel all the time. Exporting writes a part of that record as a
CSV file you can open in MATLAB, Python or a spreadsheet: one run, the last minutes, a range
you selected, or everything. You choose between two layouts: one row every 0.1 s with a
column per channel (the usual choice), or every single sample as it was stored (for fast
signals and for checking what a sensor really did).

![The Export dialog: time range, channels, layout, a preview of the first rows, and where the file goes](img/export-dialog.webp "The Export dialog")

## Export a file {#export}

1. Open [Data](app:data) and tap **Export**. To export one run, tap **Export** in its row
   in the list of runs instead; to export a range, first drag across the recorded history,
   then tap **Export selection**.
2. Under **Time range**, choose what to export (see [What to export](#range)).
3. Tick **Include raw node values** only if you need the sensors' raw readings as well
   (see [Raw node values](#raw)).
4. Choose the **Layout**: **Every 0.1 s** or **Every sample** (see the two sections
   below).
5. Look at the **Preview**: the first rows as they will be written, and how many rows,
   columns and megabytes the file will have.
6. Save the file:
   * **Save to USB stick**: writes it to the stick in the touchscreen's USB port. A bar
     shows the progress; at the end it says *Saved … (… rows)*.
   * **Download to this device**: on a laptop or phone that has the page open over the
     Wi-Fi. Not shown on the touchscreen itself, where a download would land on the Pi.
7. For a USB stick: tap **Eject** in the *USB stick* panel of the Data screen before you
   pull it out.

> **Note:** Downloading streams the file: the Pi writes the rows while your device
> receives them, and nothing is stored on the Pi. A large export can take a while to
> start; leave the page open until your browser shows the file as complete.

## What to export {#range}

| Choice | What goes into the file |
|---|---|
| **A run** | From the run's start to its end (or to now, while it is still open). Every row's *Run* column has the run's name. |
| **Last minutes** | The last *n* minutes up to now. Tap the button to type the number of minutes. |
| **Selection** | The range you selected on the Data screen or in a plot. Only offered when you opened Export with a selection. |
| **Everything** | From the first to the last sample stored on the Pi. This can be a very large file. |

Only channels that have data in the chosen range get a column or rows. A node that is
offline now, or a formula removed since, is still exported for the time it had data.

## Layout "Every 0.1 s" {#every-0-1-s}

The time is cut into slots of 100 ms (0.1 s). The file has **one row per slot in which at
least one exported channel stored a sample**, and the row is stamped in the middle of its
slot (…00.05, …00.15, …).

The columns are:

| Column | What it holds |
|---|---|
| `Timestamp` | Seconds since 1 January 1970 (Unix time), two decimals |
| `Time` | The same moment as readable date and time (UTC). Only with **Add readable date/time column** |
| `Run` | The name of the run the row belongs to; empty between runs |
| `Sequence`, `Step` | The sequence that was running and the line of its program; empty when none ran |
| one column per channel | Its label and unit, e.g. `Airspeed [m/s]` |

Each channel's cell is the **mean of that channel's good samples in the slot**: samples
whose status is *ok* or *simulated*. A cell is **empty** when the channel stored no good
sample in that slot (a slower sensor, a gap, or a sensor error). Empty is never 0.

The channels come in a fixed order: the tunnel's own values first (airspeed, setpoint, fan
output, dynamic pressure, air temperature, air density, lift, drag, moment and, with the
6-component balance, side force, roll and yaw), then the scaled sensors, then the formulas,
then the raw node values if you included them.

**How large it gets:** the size follows **time × channels**. 30 minutes are 18 000 rows as
soon as any channel writes 10 times a second, even if most other cells in those rows are
empty. The preview shows the estimate before you save.

## Layout "Every sample" {#every-sample}

**One row per stored sample, nothing averaged.** A pressure sensor that delivers 100 values
a second gives 100 rows a second. The file always has the same ten columns:

| Column | What it holds |
|---|---|
| `Timestamp` | Seconds since 1 January 1970, six decimals (microseconds) |
| `Time` | Readable date and time (UTC), only with **Add readable date/time column** |
| `Run`, `Sequence`, `Step` | As in the other layout |
| `Channel` | The channel's label, e.g. `Lift` |
| `Key` | The channel's unique name, e.g. `lift` or `balance.lift_front.raw` |
| `Unit` | e.g. `N` |
| `Value` | The value exactly as stored, not rounded |
| `Status` | `ok`, `simulated`, `stale`, `sensor error`, `out of range`, `saturated`, `timeout` or `not computable` |

Samples with a bad status are included, with their status, so you can see what happened.
There are **no rows for gaps**: if a sensor sent nothing for two seconds, the file simply
has no rows for it in that time.

**How large it gets:** the size follows **the number of samples stored**, not the time.
While the tunnel is idle (fan off, no run open, no sequence running) for more than 10
minutes, the Pi stores only one mean per second for each channel, so long idle periods are
small. The preview counts the rows (up to 2 million) before you save.

> **Tip:** Use *Every 0.1 s* for results and plots. Use *Every sample* to see fast
> changes, noise or dropouts that the 0.1 s means hide, or to do your own averaging.

## Raw node values {#raw}

Without the tick, the file holds values in physical units: airspeed, forces, scaled
sensors, formulas. **Include raw node values** adds what the nodes measured before any
calibration, such as the pressure sensor's raw Δp and the load cells' counts.

* In *Every 0.1 s* they are extra columns.
* In *Every sample* they decide which channels' samples are included: with the tick, the
  rows of the raw node channels are added.

You need them only to check a calibration or to calculate something yourself from the raw
readings.

## Open the file in MATLAB or Python {#matlab-python}

The separator follows the decimal separator chosen under [System](app:system) → *Display*:
with `12.5` the file uses commas between columns, with `12,5` semicolons and decimal commas
(as spreadsheets set to German expect).

**Every 0.1 s** in MATLAB:

```matlab
T = readtable('windtunnel_2026-12-11_1405_polar.csv', 'VariableNamingRule', 'preserve');
% with 12,5 add: 'Delimiter', ';', 'DecimalSeparator', ','
t = datetime(T.Timestamp, 'ConvertFrom', 'posixtime');
plot(t, T.("Lift [N]"))
```

**Every sample**: pick one channel by its `Key`, or turn the rows into columns:

```matlab
T = readtable('windtunnel_2026-12-11_1405_samples.csv');
lift = T(strcmp(T.Key, 'lift') & strcmp(T.Status, 'ok'), :);
```

```python
import pandas as pd
df = pd.read_csv("windtunnel_2026-12-11_1405_samples.csv")   # with 12,5: sep=";", decimal=","
lift = df[(df.Key == "lift") & (df.Status == "ok")]
wide = df.pivot_table(index="Timestamp", columns="Key", values="Value")
```

The wide table from `pivot_table` has a row for every time stamp of any channel, so most
cells are empty (NaN): the channels were not sampled at the same moments.

## File names {#file-names}

`windtunnel_<date>_<time>[_<run>][_samples].csv`, for example
`windtunnel_2026-12-11_1405_polar-naca-0012.csv`:

* the date and time (Pi's clock) where the exported range **starts**;
* the run's name in small letters with dashes, when you export a run;
* `_samples` for the *Every sample* layout.

On a USB stick an export never replaces an earlier file: a second file with the same name
gets `_2`, `_3` and so on.

## If something goes wrong {#problems}

| What you see | What to do |
|---|---|
| *No USB stick found* | Plug the stick into the touchscreen's USB port. Use a stick formatted as FAT32, exFAT or NTFS. |
| *This stick is formatted as …* | The Pi cannot write that format (e.g. a Mac's APFS). Format the stick as exFAT on a computer. |
| *The export is larger than 4 GB …* | A FAT32 stick cannot hold files above 4 GB. Export a shorter range, use *Every 0.1 s*, or use a stick formatted as exFAT. |
| *No runs yet* | Choose *Last minutes* or *Everything*, or save a range as a run on the Data screen. |
| A column is mostly empty | That channel samples less often than every 0.1 s, or the sensor was offline. Check its status in the *Every sample* layout. |
| *Download to this device* is missing | You are on the touchscreen. Save to a USB stick, or open the page on a laptop. |
