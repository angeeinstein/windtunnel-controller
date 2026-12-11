# Plots

Plots show values over time: live while you measure, or any time back in the recording. The
[Tunnel](app:tunnel) screen has two (*Airspeed* and *Forces*); the **Plot** dialog shows
any channels you choose on a large chart, with the mean, spread, minimum and maximum of
what is visible. This page explains how to move through time, zoom, read values, and what
the statistics mean.

![The Plot dialog: channels to choose at the top, the chart, and the statistics of the visible range below](img/plot-dialog.webp "The Plot dialog")

## The plots on the Tunnel screen {#tunnel}

* **Airspeed**: the measured airspeed, the setpoint of the airspeed controller (dashed:
  where the controller is taking the airspeed, ramping to your target) and the fan power
  in % (on its own axis on the right).
* **Forces**: lift and drag.

Each value with its own unit gets its own axis: the first on the left, the others on the
right. The legend above the chart names each line and its unit. Where a sensor sent
nothing, the line has a gap: a gap is never drawn as 0.

## Live and paused {#live}

A plot normally follows the time: the badge says **LIVE**, and the newest values come in
at the right. As soon as you move or zoom into the past, it stops following and the badge
says **PAUSED · back to live**. Tap the badge (or double-tap the chart) to follow the time
again.

The buttons **30 s**, **2 min**, **10 min** and **1 h** choose how much time is shown.

## Move, zoom and read values {#gestures}

| To | On the touchscreen or a phone | With a mouse |
|---|---|---|
| Go back or forward in time | Drag sideways | Drag sideways |
| Zoom in or out | Two fingers apart or together, or the magnifier buttons | Mouse wheel over the chart, or the magnifier buttons |
| Read the values at a moment | Tap that moment | Point at it |
| Back to live | Double-tap, or tap **PAUSED · back to live** | Double-click, or click the badge |

* A **vertical swipe** scrolls the page, not the chart: time runs only sideways.
* The **readout** shows the time and each line's value at that moment, in its colour.
* You can zoom from 2 seconds up to 24 hours. Older data is loaded from the Pi as you go
  back; long ranges are drawn from summaries, so they stay quick.
* With many samples per pixel, the chart draws the range between the lowest and highest
  value as a thin band, so short peaks stay visible.

## The Plot dialog {#dialog}

Open it:

* the **expand** button at the top right of a plot (it opens with that plot's channels
  and time range);
* a tap on a **value card** on the Tunnel screen (that channel, the last 2 minutes);
* **Open** in a run's row on the [Data](app:data) screen (the run's airspeed, setpoint,
  lift and drag, over the run);
* **Open in plot** for a selected range on the Data screen.

In the dialog:

1. **Choose channels** with the tick boxes at the top: every channel the tunnel has, the
   flow and control values first, then the forces and coefficients, then the rest.
2. Move and zoom the chart as above.
3. Read the **statistics** below the chart (see [Statistics](#statistics)).
4. **Plot only** hides the channel list and the statistics and gives the chart the whole
   dialog: useful on a phone or to look closely. **Channels and statistics** brings them
   back.
5. **Export visible range** opens the [export](help:measuring/data-export) with exactly the
   time range you see.
6. **Close** when you are done.

## Statistics of the visible range {#statistics}

Below the chart, for each channel: **Mean**, **Std. dev.** (standard deviation, the
spread), **Min**, **Max** and the number of **Samples**, over the time range you see now.
Zoom or move the chart to choose the range: for example zoom to the 30 s where the
airspeed was steady, and read the mean lift there.

Where the numbers come from:

* **Values received live** while this page was open: the page has every sample and
  calculates the statistics itself, at once.
* **Older values** (before you opened the page, or loaded when you go back in time) the
  page has only as summaries, whose spread is far smaller than that of the real samples.
  For those, the page asks the Pi to calculate the statistics over every stored sample.
  Meanwhile the table shows **…**; while you keep moving, it asks again at most every 5 s.
* **—** means there is no data in the range, or the Pi could not answer.

> **Note:** While the tunnel was idle for more than 10 minutes, only one mean per second
> was stored (see [Runs](help:measuring/runs#recording)). Statistics over such a stretch
> have fewer samples and a smaller spread than at full rate.

## Value cards {#value-cards}

The cards beside the plots on the Tunnel screen show, for each main value:

* the **mean of the last 5 s**, large;
* **±** the spread (standard deviation) over the same 5 s, and how many samples a second
  arrive (*Hz*);
* *no data* and **—** when nothing fresh arrives.

A pill on a card says when to be careful: *low confidence* (airspeed below 3 m/s),
*node offline*, *needs flow*, *nominal* (balance not calibrated with weights) or *rough*
(the moment). See [Other signs on the screens](help:tunnel/alarms#other-signs).

Tap a card to open its Plot dialog.

## If something looks wrong {#problems}

| What you see | What to do |
|---|---|
| The plot does not move | It is paused: tap **PAUSED · back to live**. |
| The line has gaps | The sensor sent nothing then (node offline, Wi-Fi gap). Check the [Nodes](app:nodes) screen. |
| The statistics show **…** for a long time | The Pi is calculating over many samples. Hold the chart still for a few seconds. |
| A line is flat at the bottom | Its value is much smaller than the others with the same unit. Open the Plot dialog and show it alone. |
| The swipe scrolls the page instead of the chart | Drag sideways, not up or down. |
