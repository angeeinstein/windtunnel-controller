# Zero and tare

Before measuring, the sensors need to know what "nothing" reads. **Zero airspeed** stores
what the pitot sensor reads in still air, so that still air shows 0 m/s. **Tare balance**
stores what each load cell reads with the model mounted and no wind, so that only the
wind's forces are left. Both take 2 seconds and need the fan stopped. The **air
temperature** you type in (or a sensor measures) sets the air density, and with it the
airspeed.

## Zero the airspeed {#zero}

1. Stop the fan and wait until the air in the tunnel is still: the airspeed must read below
   1.5 m/s.
2. On the [Tunnel](app:tunnel) screen, in *Measurement*, tap **Zero airspeed**.
3. Read the question and tap **Zero now**.
4. For 2 s the button says *Zeroing…*; the fan cannot be started meanwhile. Then a message
   says *Airspeed zeroed*.

The airspeed now reads about 0 m/s, with a little noise around it. The stored offset is
shown under System → *Calibration* → *Airspeed* → *Zero offset*.

## Tare the balance {#tare}

1. Stop the fan and wait for still air.
2. Make sure nothing touches the model or the balance: no hand, no cable pulling on it.
3. Tap **Tare balance** (Tunnel screen, *Measurement*).
4. Tap **Tare now**. For 2 s the button says *Taring…*, then *Balance tared*.

Lift, drag and the moment now read about 0. The balance can also be tared on the
[Model](app:model) screen (when it asks for it) and under System → *Calibration* → *Force
balance* → **Tare**.

> **Note:** The tare takes out the model's weight with the model as it is now. It is not a
> calibration: calibrating the balance with known weights is a different task, see
> [Quick calibration of the force balance](help:balance/quick-calibration).

## When to zero and tare again {#when}

| Zero the airspeed | Tare the balance |
|---|---|
| At the start of each session. | At the start of each session. |
| When the airspeed does not read about 0 with the fan stopped and the air still. | When the forces do not read about 0 with the fan stopped. |
| After the tubes were unplugged or changed (a changed tube also needs a new calibration). | After mounting another model: the Model screen then says *A different model is mounted* and offers **Tare balance**. |
| | After the balance was set up again or calibrated standing another way than it is mounted: the screens ask for it. |

Redoing them costs only a few seconds, and doing it once too often does no harm. A run
keeps its data as it was recorded; a new zero or tare applies from then on.

## The air temperature {#air-temperature}

The airspeed comes from the pressure and the **air density**, and the density depends on
the air temperature and the ambient pressure. Every 6 °C the temperature is off changes the
airspeed by about 1 %.

By default the temperature is **typed in** (20 °C until someone changes it), because the
pitot sensor's own temperature is that of its warm box, not of the air. To change it:

1. Read the air temperature in the room from a thermometer.
2. Open [Channels](app:channels). In *Constants*, at *Air temperature (typed in)*, tap
   **Change**.
3. Type the temperature in °C and confirm. A message says *Saved*.

Anyone can change it, without the admin PIN. The typed-in **ambient pressure** (975 hPa
unless it was changed) is changed the same way.

If a temperature sensor in the airstream (a BME280 on a node) is chosen for it (Channels →
*Air density*), the Pi uses its reading instead. When that sensor gives no fresh, plausible
value (between −30 and 70 °C), the typed-in temperature is used and a warning says so (see
[Alarms and warnings](help:tunnel/alarms)). So keep the typed-in value about right even then.

> **Note:** While the fan holds an airspeed (airspeed mode), the temperature and the
> pressure cannot be changed: the airspeed would jump. Stop the fan or switch to fan power
> first.

## If something goes wrong {#problems}

| What you see | What to do |
|---|---|
| *Stop the fan and wait for still air first* | The fan runs, or the airspeed still reads above 1.5 m/s. Stop the fan and wait. |
| *There is still flow in the tunnel. Wait until the air is still.* | The air is still moving (above 1.5 m/s; before the very first zero, 3 m/s). Wait a little longer. |
| *Set the motors to 0 % first and wait for still air.* | A motor on a node runs. Set it to 0 %. |
| *No pitot data. Check the Pitot node.* | The pitot node is offline. Look at the [Nodes](app:nodes) screen. |
| *No data from the load cell … Check the force-balance node.* | The force-balance node is offline, or a cell sends nothing. |
| *A cell of the force balance has no channel …* | The balance is not set up yet. Ask the person in charge (balance setup, admin PIN). |
| *… is already in progress.* | Another zero, tare or calibration measures still air. Try again when it is done. |
| The airspeed reads clearly negative in still air after zeroing | The tubes may be swapped. Check them, then zero again. |
| *The fan controller holds an airspeed made from this …* | You tried to change the temperature or pressure while airspeed mode runs. Stop the fan or switch to fan power first. |
