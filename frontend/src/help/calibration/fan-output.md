# The fan output and the drive

The tunnel computer does not switch the fan itself: it sends a **setpoint of 0 to 10 V** to the
fan's drive cabinet (an INVENT DC motor controller), through a small module that turns the
Pi's PWM signal into a voltage. The drive then runs the fan. This page says how to set the
drive to follow that setpoint, and how to measure the voltage with a multimeter so that
*x % fan power* really gives *x % of 10 V*.

## Set the drive to the external setpoint {#external-setpoint}

The drive follows the tunnel computer only when its setpoint comes from outside. On the drive
cabinet:

1. Make sure the **NOT-AUS** (emergency stop) button is released, and the main switch is on.
2. Set the **setpoint source** switch to **external**. The setpoint then comes from the **BNC**
   socket on the left side, where the cable from the PWM module plugs in. (*Manual* would take
   it from the 10-turn potentiometer on the panel instead.)
3. Choose the armature voltage, the control mode and the direction as usual for the tunnel.
4. Press **Ein** (drive on). The fan stays still while the setpoint is 0 V.

From then on the [Tunnel](app:tunnel) screen starts and stops the fan. **STOP** sets the
setpoint to 0 V; the drive itself (on/off, direction, the emergency stop, its current limit)
stays on the cabinet.

> **Warning:** The software is not a safety device. In danger, press the **NOT-AUS** on the
> drive cabinet. See [STOP and what stops by itself](help:tunnel/stop-and-safety).

If the fan does not turn although the Tunnel screen says it runs, the drive is probably still
on its manual setpoint: after 10 s above 40 % with no airflow, the software stops the fan in
airspeed mode (and only warns in fan power mode).

## Why measure the output voltage {#why}

The PWM module's output is set with a potentiometer and is not exactly linear: 50 % PWM need
not give 5.00 V, and the module may reach 10 V before 100 %. Without a correction, *x % fan
power* means *x % PWM*. With the correction measured once, the tunnel computer sets the PWM so
that **x % fan power gives x % of 10 V** at the drive.

Measure it **before** the [automatic controller tuning](help:calibration/controller-tuning):
the tuning's fan curve is in % of fan power, and a later correction changes which power gives
which airspeed.

## Measure the output voltage {#measure}

You need a multimeter (DC volts) and the admin PIN.

1. Connect the multimeter to the setpoint: at the BNC input of the drive cabinet, or at the
   PWM module's output. With the BNC unplugged and the drive off, the fan does not turn while
   you measure.
2. Open [System](app:system) → *Calibration*. In the **Fan** panel tap
   **Measure output voltage** (admin PIN).
3. Tap **Fan 20 %**. Wait until the button below reads **Enter the voltage at 20 %** (while
   the output is still changing it says *Wait: the fan is reaching …*).
4. Read the multimeter, tap **Enter the voltage at 20 %**, type the voltage, then **Set**. The table
   shows it beside the voltage it should be (2.00 V).
5. Repeat with **Fan 40 %**, **Fan 60 %** and **Fan 80 %**. Two points are enough; four over the
   range are better.
6. Tap **Save correction**. The fan is stopped first, then the correction is saved.

The Fan panel then says *corrected (measured …): x % fan power gives x % of 10 V*. Closing the
dialog stops the fan if the dialog started it.

To go back to the plain PWM, open the dialog again and tap **Remove correction**.

## What the numbers tell you {#reading}

| What you see | What it means |
|---|---|
| The voltages are close to *Should be* | The module is set well; the correction changes little. |
| The voltages are all a little high or low | The module's gain is off; the correction takes care of it. |
| 80 % already gives about 10 V | The module saturates early: above that, more fan power changes nothing. The correction spreads the range over 0–100 %. |
| The voltage does not change | The module or its cable: check the wiring and the Pi's PWM output. |

Measuring at 85 % and at 100 % also tells why the tunnel's airspeed stops rising near the top
(about 20 m/s at about 85 % with the old setup): the module reaching 10 V early, or the drive
at its current limit (the lamp *Stromgrenze erreicht* on the cabinet).

## After a correction {#after}

If the fan curve was already measured by a tuning, the Fan panel warns: *The output voltage
correction was changed after the fan curve was measured, so the curve is out of date*. Run the
[automatic tuning](help:calibration/controller-tuning) again and apply its report. A tuning
report made before the correction can no longer be applied.

## If something goes wrong {#problems}

| What you see | What to do |
|---|---|
| *The voltage must rise with the fan power* | A voltage was mistyped, or two points are the same. Remove the wrong row with its bin and enter it again. |
| *Save correction* is grey | Enter at least two points. |
| The fan buttons are grey | A sequence is running. Wait until it ends. |
| *Stop the fan first* | The correction changes the output at once, so it is saved only with the fan stopped. **Save correction** does this itself. |
| The fan does not turn although the output rises | The drive is not on external setpoint, is off, or the BNC is unplugged. |
