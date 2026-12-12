# Fan drive: INVENT "Gleichstrommotorregelung A 1207 SM"

Summary of the scanned manual
[`drive-controller-manual-INVENT-A1207SM.pdf`](drive-controller-manual-INVENT-A1207SM.pdf)
(11 pages, German). The document details:

* **Manufacturer:** INVENT GmbH, Erlangen-Tennenlohe.
* **Manual date:** January 1987.
* **Built for:** the Universität Erlangen Elektronikwerkstatt, order E1208, Lehrstuhl SM. Its VDE test sheet is page 1.

Numbers in parentheses, e.g. (7), are the item numbers used in the manual.

## What it is

* A thyristor **DC motor controller**. The wind tunnel fan is a separately excited DC motor (armature A1/A2 plus field winding F1/F2).
* **Mains:** 3-phase 380 V / 63 A with neutral and PE, through a plug on the right side wall (1). The main switch (2) is on the right side.
* **DC outputs** on the left side. Only **one** may be used at a time:
  * socket 32 A (3), 250 V;
  * socket 63 A (4), 250 V;
  * fixed connection 460 V (8).

  The two sockets are interlocked by a pilot contact and contactors. The 460 V connection is enabled by a limit switch and a contactor.
* **Armature voltage:** 250 V or 460 V, selected by toggle switch (9).
* **Meters:** armature voltage (21) and armature current (22) on the control panel.

## Speed control inputs (left side)

| Item | Connector | Function |
|---|---|---|
| (5) | 3-pin coupling ("Drehzahlüberwachung") | External speed monitoring. **This input must always be connected**, otherwise the controller is not enabled. The supplied plug bridges pins 1–3 (drawing on page 8). |
| (6) | 5-pin DIN socket, 270° | **Tacho** input. Required when the drive runs in tacho mode, otherwise there is no controller enable. Pins: 1 = tacho −, 2 = tacho +, 3 = shield, 4 = +Ub, 5 = switching voltage. **Scaling: 10 V per 1000 rpm.** |
| (7) | **BNC** | **External setpoint, 0 V to 10 V.** This is where our PWM→0‑10 V module connects. |

## Operating modes (control panel)

* **Control mode switch (10):** *armature-voltage control* (Ankerspannungsregelung) or *tacho control* (Tachoregelung, a closed speed loop using the tacho generator).
* **Setpoint source switch (11):** *manual* (10-turn potentiometer (24) with counter dial) or *external* (BNC (7)).
* **Direction:** buttons (13)/(14). Direction can only change while the "Drehzahl Null" (zero speed) lamp (26) is lit.
* **Drive on/off:** buttons (17)/(18).
* **Current limit:** a recessed potentiometer (27), one per output type. Full scale (8) is 80 % of the selected output's rating. When the lamp (23) "Stromgrenze erreicht" (current limit reached) is lit, current and speed **cannot increase further**, whatever the setpoint.

## Start-up procedure (manual §2, condensed)

1. Connect the mains plug, then connect the motor to (3), (4) or (8).
2. Turn the main switch (2) on.
3. Make sure the **NOT-AUS** (emergency stop) button (20) is released; unlock it with the key if needed.
4. Select the armature voltage (9), the control mode (10) and the setpoint source (11).
5. Set the setpoint to zero.
6. Select the direction.
7. Press **Ein** (17).
8. Raise the setpoint. In external mode this means raising the voltage on the BNC input.

## Shutdown (manual §3)

Set the **setpoint to 0** first (potentiometer to zero, or **0 V on the BNC input** in external mode). Then press drive off (18), direction off (12), sockets off (16), and finally the main switch.

## Protection (manual §5, §7)

* **NOT-AUS (20):** removes power from the whole unit up to the main switch. It can be locked with a key switch.
* **Over-temperature:** a thermal contact on the converter shuts the drive off. It can be restarted after about 10 minutes of cooling.
* **Field loss:** if the field circuit is interrupted, the drive shuts off immediately (relay K6 "Feldüberwachung" → K4 → "Störung" fault lamp).
* **Bu3:** a potential-free contact (K2, pins 13/17) labelled "Freigabe für Heizung/Kühlung" (enable for heating/cooling).

## Implications for the controller software

* **Our only interface is the 0–10 V setpoint on the BNC input.** On/off, direction, emergency stop and current limit all stay on the cabinet, and the hard safety functions are all in the cabinet. Our "stop" = drive the setpoint to 0 V, which is exactly the first step of the manual's own shutdown procedure.
* **The operating mode matters for control.**
  * In **tacho mode** the cabinet already holds the fan *speed* constant, so our PID is an outer airspeed loop around a speed-controlled fan. This is the easiest case.
  * In **armature-voltage mode** the speed sags with load and temperature, so our loop has to do more work.
  * → **Find out which mode is used, and whether a tacho is fitted.**
* **Acceleration is limited by the current limit (27).** If the lamp (23) lights, the airspeed cannot follow the setpoint. Our PID must handle saturation (anti-windup). The cabinet's ramp time is not documented, so we need to identify the plant from a step response.
* **Possible additional measurements (optional, later):**
  * **Fan speed from the tacho signal** (10 V per 1000 rpm), which gives RPM logging and better diagnostics. It must be tapped with an **isolated**, high-impedance measurement so that the drive's own speed loop is not disturbed.
    The node firmware has two ways to measure it: the tacho voltage, isolated (an isolation amplifier) and divided down to the ADS1115's range, into an `ads1115` input, then scaled to rpm on the Channels screen (a scaled sensor; 10 V at the tacho = 1000 rpm); or, without touching the cabinet, a hall or optical sensor on the fan shaft read by the `pulse_counter` driver, which reports rpm directly (wiring in [firmware/README.md](../../firmware/README.md#wiring-a-pulse-sensor)).
  * The status lamps (drive on, zero speed, current limit, fault) could be read through optocouplers.

  Both require work inside a 380 V cabinet, so they should only be done by a qualified electrician.
* **Galvanic isolation.** The BNC reference is the cabinet's control electronics ground. The fan node at the cabinet (D70) keeps the Pi isolated: it runs on its own supply and is linked to the Pi only by Wi-Fi, so neither a PWM→0‑10 V module nor a GP8403 converter connects the Pi to that ground. Do not power the fan node from the Pi or from anything grounded to it.
* The **input impedance** of the BNC setpoint input is not documented. Measure it, or check that the module's output can drive it.
