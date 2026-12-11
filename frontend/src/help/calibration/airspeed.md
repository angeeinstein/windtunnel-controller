# Airspeed: zero, calibration and air density

The airspeed comes from a Prandtl (pitot) tube in the test section. Its two tubes lead to a
differential pressure sensor (an SDP811) on the pitot node. The tunnel computer turns the
sensor's reading into the real pressure difference with a **calibration curve**, and that
into the airspeed with the **air density**. This page says how to zero the sensor, how to make
a new calibration against a reference instrument, and where the air density comes from.

## How the airspeed is worked out {#how}

1. The sensor reads **s**, in Pa. The **zero** (its reading in still air) is taken off.
2. The calibration curve gives the real dynamic pressure: Δp_true = a · s + b · s². Above the
   highest calibration point the curve goes on as a straight line.
3. The airspeed: v = √(2 · Δp_true / ρ), with ρ the air density.

The calibration is needed because the SDP8xx is a *flow-through* sensor: a tiny flow of air
through it and the tubes means it sees only part of the real pressure, about 1/18 in this
tunnel. How much depends on the tubing. **After changing the tubes or the Prandtl tube, make a
new calibration.**

## Zero the airspeed {#zero}

The zero is the sensor's reading with no flow. It is part of normal use and needs no PIN.

1. Stop the fan and wait until the air in the tunnel is still.
2. On the [Tunnel](app:tunnel) screen, under **Measurement**, tap **Zero airspeed**.
3. Confirm with **Zero now**. The tunnel computer holds the fan off and averages the pitot
   reading for 2 seconds. *Airspeed zeroed* confirms it.

The new zero shows on the Calibration screen as *Zero offset*. Zero is refused while the fan
runs or the air still moves (more than 1.5 m/s; before the very first zero up to 3 m/s, as the
sensor's own offset can read that much).

> **Note:** If zero is refused although the fan is off and the air still, the airspeed may
> read negative: the two tubes are swapped at the sensor. Swap them back.

## Make a new calibration {#calibrate}

You need a reference: a handheld differential pressure meter (the institute's is a
**PCE-PDA**, in Pa) with its own Prandtl tube, held next to the tunnel's Prandtl tube. You also
need the admin PIN and the drive on external setpoint.

1. Zero the airspeed first (above): the calibration is fitted to the readings after the zero.
2. Open [System](app:system) → *Calibration*. In the **Airspeed** panel tap
   **New calibration** (admin PIN).
3. Set a steady airspeed: tap one of **Fan 20 %** to **Fan 80 %** in the dialog (or set it on
   the Tunnel screen). Wait until the reading is steady.
4. Hold the reference instrument's Prandtl tube next to the tunnel's, and read it.
5. Tap **Capture point (average 5 s)**. When the keypad *Reference reading* opens, type the
   value the handheld instrument shows, in Pa, and tap **Set**. The point appears in the table.
6. Repeat at other fan powers over the whole range. **8 to 15 points** are recommended, at least
   3. From 3 points on, the note under the table shows the fitted curve and its largest
   residual.
7. Enter the **Reference instrument** and the **Tubing** (for example *PCE-PDA, own Prandtl
   tube side by side* and the tube lengths): they are shown with the calibration.
8. Tap **Save calibration**. The message gives the largest residual in Pa.

Closing the dialog (after saving, or with **Cancel**) stops the fan if you set it with the
dialog's **Fan … %** buttons. A fan set only on the Tunnel screen keeps running: stop it there,
or with **Stop** in the dialog.

A wrong point is removed with its **×** in the table before saving.

## Read the Airspeed panel {#panel}

The **Airspeed** panel on the Calibration screen shows the calibration in use:

* The **chart**: the measured points, the fitted curve, the old factor 17.5 of the previous
  software (dashed) and a line at the reading **now**.
* The **formulas** with the numbers of the curve.
* **Calibrated** (date and note), **Reference**, **Tubing**.
* **Accuracy:** the largest difference of the measured points from the curve, as airspeed,
  above 3 m/s.
* **Zero offset:** the zero in Pa.

If the airspeed is now taken from another pressure sensor than the calibration was made with,
the panel says so: make a new calibration.

## How accurate it is {#accuracy}

Above about 3 m/s the curve fits the points within a few tenths of a m/s (the Accuracy line
says how close). Below 3 m/s a pitot tube is poor: 2 Pa is already about 1.8 m/s, so a small
error in the pressure is a large one in the airspeed. The airspeed card is then marked
*low confidence*.

The reference had its own Prandtl tube beside the tunnel's, not on the same tube, so position
and flow differences add a little scatter.

## The air density {#density}

ρ = p / (R · T) for dry air: from the ambient pressure p, the air temperature T and, if
measured, the humidity (moist air is slightly lighter). Each of the three is either measured
by a sensor or typed in:

| Value | Typed in (default) | Measured |
|---|---|---|
| Ambient pressure | a value in hPa (800 to 1100) | a pressure sensor; a reading outside 500–1200 hPa is not used |
| Air temperature | a value in °C (−30 to 70), 20 °C at first | a sensor in the airstream (a BME280, for example) |
| Humidity | dry air | a humidity sensor; a reading outside 0–100 % is not used |

**Change a typed-in value** (anyone can): on the [Channels](app:channels) screen, under
**Constants**, tap **Change** next to *Ambient pressure (typed in)* or *Air temperature
(typed in)*. Use the day's pressure at the tunnel (not the sea-level value of a weather report) and the
temperature of a thermometer in the room.

**Choose a sensor** (admin PIN): on the Channels screen tap the **Air density** channel. Under
*Ambient pressure*, *Air temperature* and *Humidity*, choose the channel under **Measured by**,
then **Save**.

Good to know:

* The temperature of the SDP811 is that of its warm sensor box, not of the air: do not use it
  as the air temperature.
* A temperature sensor that gives no fresh, plausible value is replaced by the typed-in
  temperature, with a warning, until it is back. A pressure sensor that does not report is
  replaced by the typed-in pressure.
* While the fan holds an airspeed, the typed-in pressure and temperature and their sensors
  cannot be changed: the airspeed would jump.
* A temperature 3 °C off changes the airspeed by about 0.5 %.

## If something goes wrong {#problems}

| What you see | What to do |
|---|---|
| *Stop the fan and wait for still air first* / *There is still flow in the tunnel* | Wait until the fan has run down and the air is still, then zero again. |
| Zero refused with the fan off | The tubes may be swapped (the airspeed reads negative). Swap them. |
| The airspeed reads a little above 0 with the fan off | Zero it. |
| *Capture at least 3 points* | Capture more points over the whole range. |
| *This curve does not rise over the whole measured range* | A point is probably wrong (a mistyped reference value). Remove it, and capture more points over the whole range. |
| *The sensors were changed after the points were captured* | The pitot sensor was changed meanwhile. Start the calibration again. |
| *This calibration was made with another pressure sensor* | Make a new calibration with the sensor in use. |
| The fan buttons in the dialog are grey | A sequence is running. Wait until it ends. |
| *There is no airspeed reading* elsewhere | Check that the pitot node is online on [Nodes](app:nodes). |
