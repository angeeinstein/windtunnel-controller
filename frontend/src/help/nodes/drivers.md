# Sensors and outputs (drivers)

A **driver** is the part of the node firmware that knows one kind of sensor or output. When
you add a component in [Configure](help:nodes/configuring#add-component), you choose its
driver. This page says, for each driver, what it is for, how to wire it, what its settings
mean (with their defaults) and which channels it gives.

Every node sends **raw values**: counts, millivolts, the sensor's own pascals. Zero, tare and
calibration are applied on the Pi, so a sensor can be swapped without touching the node.

## Before you wire anything {#basics}

* The ESP32's pins take **3.3 V at most**. Power sensors from the node's 3.3 V wherever
  they allow it. A 5 V signal on a pin can damage the chip.
* Connect the ground (GND) of everything that talks to the node: sensors, servo supplies, LED
  supplies.
* Note which GPIO each wire goes to, and choose the same numbers in *Configure*. Which pins
  to use: [Choosing pins](help:nodes/pins).

## Channels and their names {#channels}

Each component gives channels named `<node>.<component>.<channel>`: `pitot.sdp.dp` is the
`dp` channel of the component `sdp` on the node *pitot*. The first part is the node's short
name from its template (`pitot`, `balance`, `aoa`, `node`; a second one gets a number), not
the name you gave it, so renaming a node changes no channel. The node's card lists each
component's channels with their units, and the [Channels](app:channels) screen shows them
under *From the nodes*.

An output has two channels: the one you set (`angle`, `duty`, `state`) and one ending in
`_cmd` that the node sends back: what it is really driving now, after its limits and rate
limits.

## When a sensor fails {#errors}

A sensor that cannot be read sends no values (the screens show —) and the component reports
why in plain words, in amber on the node's card. The node keeps running and tries again: an
I²C sensor after 10 bad readings in a row is tried once a second until it answers. Typical
messages:

| Message | Meaning |
|---|---|
| *no ADS1115 answers at 0x48 (is it plugged in?)* | Nothing at that address on the bus: wiring, power or the address setting. |
| *the I2C bus is stuck or busy (check the wiring and pull-ups)* | SDA or SCL is held low: a short, a missing pull-up, a device that hangs. |
| *no data-ready from the HX711 within 300 ms (check wiring and power)* | The HX711 sends nothing: see [HX711](#hx711). |

## I²C bus (`i2c_bus`) {#i2c-bus}

Two wires, SDA (data) and SCL (clock), that several sensors share: the SDP8xx, ADS1115, BME280
and AS5600 are all I²C devices, and so is the GP8403 0–10 V output. Add the bus first, then each device with this bus as its
**bus**.

| Bus pin | Wire to |
|---|---|
| **SDA pin** | SDA of every device on the bus |
| **SCL pin** | SCL of every device on the bus |
| 3.3 V, GND | VCC (VDD, VIN) and GND of every device |

| Setting | Default | Meaning |
|---|---|---|
| freq hz | 400000 | The clock in Hz, 10 000 to 1 000 000. The pitot template uses 100 000. |
| pullup | on | Switches on the ESP32's weak internal pull-ups. |

* **Pull-ups:** I²C needs a pull-up resistor from SDA and from SCL to 3.3 V. The internal ones
  are weak; external 2.2–10 kΩ are recommended, and on a long cable at 400 kHz they matter.
  Many sensor boards have them already; the SDP811 has none. The pull-ups go to **3.3 V**,
  never 5 V.
* **Scan** on the bus's row of the node card asks the bus which addresses answer. A window
  lists them (*0x26 · maybe Sensirion SDP8xx/SDP3x…*, from the sensors that can use that
  address), or says that no device answered.
* Each address belongs to one device on a bus. Two devices with the same address need
  different address settings (where the chip has them) or two buses. The inputs of one ADS1115
  and the two outputs of one GP8403 share their chip's address.
* The ESP32, S2 and S3 have 2 I²C buses, the C3, C5 and C6 one.
* All devices on one bus together may keep it busy at most 60 % of the time; a GP8403 output
  counts as 100 writes a second. If the node refuses a configuration for this (the message is at
  the bus's *freq hz*), raise *freq hz*, lower the sensors' *rate hz* or *avg*, or move devices
  to the other bus.

## Differential pressure, SDP8xx / SDP3x (`sdp8xx`) {#sdp8xx}

Sensirion's differential-pressure sensors, such as the SDP811 of the pitot tube. It gives the
pressure difference between its two ports in pascals: the pitot's dynamic pressure.

| Sensor | Wire to |
|---|---|
| VDD | 3.3 V |
| GND | GND |
| SDA, SCL | the bus's SDA and SCL |

| Setting | Default | Meaning |
|---|---|---|
| bus | — | The `i2c_bus` it is on. |
| address | 0x25 (37) | `0x25` or `0x26` (38), as the sensor type has it. The tunnel's SDP811 is at `0x26`. |
| rate hz | 100 | Readings per second, 1–500. |
| averaging | on | Each reading is the mean of all the sensor's own measurements since the one before. |

Channels: `dp` (Pa), `temp` (°C).

* `dp` is the raw reading. Its zero and the pitot curve are applied on the Pi
  ([Calibration](app:calibration)).
* If the airspeed reads negative, the two tubes are swapped.
* `temp` is the temperature inside the sensor's box, which warms up: not the air's. Use a
  BME280 in the airstream or the typed-in temperature for the air density.

## 16-bit ADC, ADS1115 (`ads1115`) {#ads1115}

An analog-to-digital converter on I²C with four inputs, for analog sensors such as the
XGZP6847A pressure sensors. **One component per input**: four inputs of one chip are four
`ads1115` components with the same address.

| ADS1115 | Wire to |
|---|---|
| VDD | 3.3 V |
| GND | GND |
| SDA, SCL | the bus's SDA and SCL |
| ADDR | GND for 0x48, VDD for 0x49, SDA for 0x4A, SCL for 0x4B |
| A0–A3 | the sensors' outputs |

| Setting | Default | Meaning |
|---|---|---|
| bus | — | The `i2c_bus` it is on. |
| address | 0x48 (72) | Set by the ADDR pin (table above). Several ADS1115 on one bus need different addresses. |
| input | a0 | What is measured: `a0` … `a3` against GND, or the difference `a0-a1`, `a0-a3`, `a1-a3`, `a2-a3`. |
| range v | 4.096 | Full scale in volts (± for a difference): 6.144, 4.096, 2.048, 1.024, 0.512 or 0.256. Choose the smallest that the signal never exceeds. |
| rate hz | 10 | Samples per second, 1–250. |
| avg | 1 | Each sample is the mean of this many conversions, 1–64. |

Channel: `mv` (mV). Turn it into a pressure or force with a
[scaled sensor](help:channels/scaled-sensors).

> **Warning:** No input may go above the ADS1115's own supply, whatever *range v* says: at
> 3.3 V that is 3.3 V. A sensor on 5 V with 0.5–4.5 V output (the XGZP6847A) needs a voltage
> divider in front of each input, for example 10 kΩ from the sensor to the input and 20 kΩ
> from the input to GND (0.33–3.0 V, read with *range v* 4.096). Running the ADS1115 itself
> on 5 V needs an I²C level shifter to the ESP32.

* The inputs of one chip are converted one after the other. If they together need more than
  the chip can do, the node refuses the configuration and says so: lower *rate hz* or *avg*.
  At 400 kHz that is about four inputs at 100 Hz, or eight at 10 Hz.
* A value at the very end of the range is flagged: the signal is beyond *range v*.

## Air pressure, temperature, humidity, BME280 (`bme280`) {#bme280}

Bosch's BME280 measures the ambient pressure, the temperature and the humidity, for the air
density. A BMP280 works too, without humidity (the card then says *BMP280: no humidity
sensor*).

| BME280 | Wire to |
|---|---|
| VCC (VIN) | 3.3 V |
| GND | GND |
| SDA, SCL | the bus's SDA and SCL |
| SDO | GND for 0x76, VDD for 0x77 |

| Setting | Default | Meaning |
|---|---|---|
| bus | — | The `i2c_bus` it is on. |
| address | 0x76 (118) | `0x76` (SDO to GND) or `0x77` (119, SDO to VDD). |
| rate hz | 10 | Readings per second, 1–50. |
| filter | 4 | Smooths the pressure against gusts and door slams: 0 (off), 2, 4, 8, 16. |

Channels: `pressure` (hPa), `temp` (°C), `humidity` (%). Choose them for the air density in
[Channels → Air density](help:channels/channels#air-density). Put the sensor in the air of
the tunnel, not in a warm box.

## Magnetic angle, AS5600 (`as5600`) {#as5600}

Measures the angle of a magnet turning above the chip: the model's real angle of attack,
shown beside the AoA that was set.

| AS5600 | Wire to |
|---|---|
| VCC | 3.3 V |
| GND | GND |
| SDA, SCL | the bus's SDA and SCL |

| Setting | Default | Meaning |
|---|---|---|
| bus | — | The `i2c_bus` it is on. |
| address | 0x36 (54) | `0x36` for the AS5600, `0x40` (64) for the AS5600L. |
| rate hz | 50 | Readings per second, 1–200. |
| zero deg | 0 | The reading that counts as 0°: set it to `raw` with the model at 0°. |
| invert | off | Count the other way round. |
| avg | 1 | Mean of this many readings per sample, 1–64. |

Channels: `angle` (°, −180 to 180, after the zero and the direction) and `raw` (°, 0–360, the
sensor's own reading).

* The magnet must be diametrically magnetised (north and south side by side), centred over
  the chip, about 0.5–3 mm away. *no magnet*, *magnet too far* and *magnet too close* say
  what is wrong.
* To zero it: set the model to 0°, read `raw` on the card or the Channels screen, enter that
  as *zero deg*, send. If the angle grows the wrong way, switch *invert*.
* Higher *avg* holds up the other I²C sensors: at most about 3 at 100 kHz or 11 at 400 kHz.
* To show it beside the AoA, choose `angle` as *Model angle, measured* on the
  [Channels](help:channels/channels#roles) screen.

## Load cell, HX711 (`hx711`) {#hx711}

The HX711 board amplifies a load cell's bridge and converts it to a number: one component per
load cell. The force balances use one per cell.

![Wiring: the load cell's four wires to E+, E−, A−, A+ of the HX711; the HX711's VCC, GND, DT and SCK to the ESP32](img/hx711-wiring.svg "A load cell on an HX711, and the HX711 on the node")

| HX711 | Wire to |
|---|---|
| VCC (and VDD, if the board has both) | **3.3 V**, not 5 V |
| GND | GND |
| DT (DOUT) | the GPIO chosen as **DOUT pin** |
| SCK | the GPIO chosen as **SCK pin** |
| E+, E−, A−, A+ | the load cell: on the tunnel's cells red E+, black E−, white A−, green A+ |

| Setting | Default | Meaning |
|---|---|---|
| gain | 128 | 128 or 64: the cell on channel A (A+, A−); 32: channel B (B+, B−). |
| avg | 1 | Each sample is the mean of this many conversions, 1–64. The data rate is then *rate hz* / *avg*. |
| rate hz | 10 | **What the board's RATE pin is set to**: 10 or 80 conversions per second. |

Channel: `raw` (counts). Tare and calibration are on the Pi
([Force balance](help:balance/quick-calibration)).

> **Warning:** HX711 boards go on **3.3 V**. At 5 V their DT pin drives 5 V into the ESP32.

* **The RATE pin:** the HX711 converts 10 or 80 times a second, set by its RATE pin, not by
  the node. Generic boards have RATE to GND: 10 per second; 80 needs a change on the board.
  *rate hz* must match the board: the node waits for each reading according to it (at least
  100 ms, or three conversions). Set to 80 on a 10 Hz board, the readings time out.
* The DOUT pin uses the ESP32's internal pull-up, so a missing board shows a timeout instead
  of a reading of 0. Pins without one (ESP32 GPIO 34–39, ESP32-S2 GPIO 46) get a warning: fit
  a 10 kΩ pull-up from DOUT to 3.3 V or use another pin.
* Each HX711 needs its own DOUT and its own SCK pin.
* A reading at the end of the range is flagged as saturated: the cell is overloaded or wired
  wrong.
* Servos draw current in spikes that disturb the HX711: give a servo on the same node its own
  supply.

## Analog input (`adc`) {#adc}

The chip's own analog input, for a slow voltage up to about 3.1 V. Only pins with an ADC1
channel are offered (on the ESP32 GPIO 32–36 and 39, on the S3 GPIO 1–10). For precise
measurements the [ADS1115](#ads1115) is better.

| Setting | Default | Meaning |
|---|---|---|
| atten | 12 | Input range: 0 dB about 0.95 V, 2.5 dB about 1.25 V, 6 dB about 1.75 V, 12 dB about 3.1 V. |
| rate hz | 10 | Samples per second, 1–1000. |
| avg | 4 | Mean of this many conversions per sample, 1–64. |

Channels: `raw` (counts, 12 bit: 0–4095; 0–8191 on the S2) and `mv` (mV, with the chip's own
calibration). The highest raw value is flagged: the input is above the range.

## Pulse counter: rotation speed (`pulse_counter`) {#pulse-counter}

Turns pulses on one pin into a speed in rpm: the fan's shaft with a hall or optical sensor, a
vane anemometer, a flow meter. For up to about 20 000 pulses per second.

| Setting | Default | Meaning |
|---|---|---|
| edge | rising | Which edge of a pulse counts. |
| pull | up | Internal pull resistor: up (for an open-collector hall sensor such as the A3144), down, none. |
| pulses per rev | 1 | Pulses per revolution: magnets or marks on the shaft. |
| min gap us | 20 | Glitch filter: an edge sooner than this many µs after the last one does not count. |
| timeout ms | 2000 | No pulse for this long reads as 0 rpm. Must be longer than *min gap us*. |
| rate hz | 10 | Samples per second, 1–100. |

Channel: `rpm`.

| Sensor | How to wire it |
|---|---|
| Hall switch with open-collector output (A3144) | Power it from 5 V (it needs at least 4.5 V), its output straight to the pin, *pull* up. Its output only pulls to GND, so no 5 V reaches the pin. One magnet: *pulses per rev* 1; two opposite each other: 2. |
| Optical module (TCRT5000 with comparator), slotted sensor | Power it from **3.3 V**, so its output stays at 3.3 V. *pulses per rev*: marks or slots on the disc. |
| Sensor with a 5–24 V output | A voltage divider (for 12 V: 10 kΩ to the pin, 3.3 kΩ from the pin to GND) or, near the fan's drive, an optocoupler (PC817; then *pull* up and *edge* falling). |

* The slowest speed it reads is one pulse per *timeout ms*: 30 rpm with one magnet and 2 s.
* Keep the wire away from the motor's power cables, or use shielded cable. A long cable may
  need an external 4.7–10 kΩ pull-up to 3.3 V and 1–10 nF from the pin to GND.
* If the reading jumps above the real speed, raise *min gap us*, but keep it below the time
  between two real pulses at the highest speed.
* Too many edges (electrical noise, or more than 20 000 per second) pause the input for 1 s,
  then longer, with *too many edges on GPIO …*. Only better wiring helps then.
* Not on GPIO 36 or 39 of the ESP32 (false pulses while Wi-Fi runs), and on pins without
  pull resistors (ESP32 GPIO 34–39) only with *pull* none and an external resistor.

## Digital input (`gpio_in`) {#gpio-in}

Reads a switch, a button, a limit switch: 1 or 0.

| Setting | Default | Meaning |
|---|---|---|
| pull | none | Internal pull resistor: none, up, down. With *up*, wire the switch from the pin to GND. |
| invert | off | Report 1 for a low level. |
| debounce ms | 10 | A level must be stable this long to count. |
| poll hz | 100 | How often the pin is read, 1–1000. |
| report ms | 1000 | The state is repeated at least this often; changes are sent at once. |

Channel: `state` (0 or 1). On pins without internal pull resistors (ESP32 GPIO 34–39, S2
GPIO 46) only *pull* none works: fit an external resistor.

## Digital output (`gpio_out`) {#gpio-out}

Switches something on and off: a relay board, a MOSFET, an LED with its resistor. A pin gives
at most a few milliamps at 3.3 V: anything bigger goes through a relay or a transistor.

| Setting | Default | Meaning |
|---|---|---|
| initial | off | The level after the node starts, before the first command. |
| invert | off | Drive the pin low for *on* (for boards that switch on a low level). |
| open drain | off | The pin only pulls low; a resistor pulls it high. |

Channels: `state` (the output: 0 or 1) and `state_cmd` (what the node drives). On the screens:
a switch. [Outputs on a node](help:nodes/outputs).

## PWM output, dimmable (`pwm_out`) {#pwm-out}

A pin switched on and off quickly, with an adjustable share of *on* time (the duty, 0–100 %):
to dim an LED strip through a MOSFET, or anything else driven by a duty cycle.

| Setting | Default | Meaning |
|---|---|---|
| freq hz | 1000 | PWM frequency, 1–40 000 Hz. LEDs: 1000 or more avoids flicker; above 20 000 is silent. |
| invert | off | Drive the pin low for 100 %. |
| initial | 0 | Duty in % after the node starts, before the first command. |
| max rate pct s | 0 | Fade: the largest change in % per second (0: at once). |

Channels: `duty` (%) and `duty_cmd` (%). On the screens: a slider.

* A pin cannot drive a strip itself: the strip goes through a MOSFET, whose gate the pin
  drives, with the grounds connected.
* Servos and PWM outputs together: at most 8 (ESP32, S2, S3) or 6 (C3, C5, C6), and at most 4
  different frequencies (all servos share 50 Hz). The S2, S3 and C3 go down to 5 Hz, the
  others to 1 Hz.

## 0–10 V output, GP8403 (`gp8403`) {#gp8403}

A clean, steady voltage of 0–10 V (or 0–5 V), set over the I²C bus: for example the setpoint
input of the fan's drive, which expects 0–10 V for 0 to full speed. The GP8403 chip has two
outputs; a board such as the DFRobot DFR0971 *Gravity: 2-Channel I2C DAC Module (0-10V)* carries
it. Add one component for each output you use.

| DAC board | Wire to |
|---|---|
| VCC | 3.3 V of the node (the board makes the higher voltage for the 10 V range itself) |
| GND | GND |
| SDA, SCL | the bus's SDA and SCL |
| VOUT0 or VOUT1, and GND | the input it drives and that input's 0 V. On the tunnel: the drive cabinet's BNC socket, VOUT to the centre pin, GND to the shield. |

| Setting | Default | Meaning |
|---|---|---|
| bus | — | The `i2c_bus` it is on. |
| address | 0x58 (88) | Set by the A0, A1, A2 switches on the board: `0x58` with all off, up to `0x5F` (95) with all on. |
| output | 0 | Which output: 0 (VOUT0) or 1 (VOUT1). |
| range v | 10 | 10 for 0–10 V, 5 for 0–5 V. |
| initial | 0 | Level in % after the node starts, before the first command. |
| max rate pct s | 0 | Fade: the largest change in % per second (0: at once). |

Channels: `level` (% of the range: 100 % is 10 V at range 10, 5 V at range 5) and `level_cmd`
(%, what the chip took). On the screens: a slider, unless it drives the fan, which is run from
the Tunnel screen: see [The fan output and the drive](help:calibration/fan-output). The level is
set in steps of 0.025 % (2.4 mV at 10 V).

* **Both outputs of one board have the same range**: the chip has one range setting for the two.
  The node refuses two outputs of one board with different ranges, or the same output twice.
* Connect the board's GND to the 0 V of the input it drives. Without it the voltage has nothing
  to refer to, and the drive sees noise. A shielded cable helps beside motor wiring.
* The output is a signal, not a supply: it drives inputs such as a drive's setpoint input, not a
  load that draws current.
* If the board is unplugged or the bus fails, the component says so in amber and `level_cmd`
  shows —. The node tries again five times a second, and sets the level again once the board
  answers.
* The node writes the level and the range to the board again once a second, so a board that
  lost power for a moment is set again.
* *If no command arrives* ([failsafe](help:nodes/outputs#failsafe)): *disable* gives 0 V at once;
  a value goes there at the fade's speed (at once with *max rate pct s* 0). **Drives the fan**
  sets what the fan needs: start at 0 %, no fade, 0 % when no command arrives.
* When you remove the component or change its settings, the node sets the output to 0 V first.
  So it does before it restarts when it is told to (a restart from the Pi, a firmware update).
  If the board does not answer then, the node remembers that output and tries again at every
  start and every change of its setup. Meanwhile its card shows *GP8403 at 0x58, output 0 …
  could not be set to 0 V: it may still give a voltage*: check the board's wiring and power.

* **When the node restarts by itself** (a crash, or a power dip of the node alone) the board
  keeps its voltage. So the first thing the node does when it starts, before Wi-Fi, is to set
  every GP8403 output of its stored setup to 0 V: also in safe mode, and also when it will not
  run that setup. That is about half a second after the restart, or 1–2 s after a crash.
* After a stop, the tunnel computer checks that the fan node reports its output at 0 % within
  2 s. If it does not, it raises an alarm: see [Fan output failed](help:tunnel/alarms#fan-output).

> **Warning:** The software is not a safety device. In danger, press the **NOT-AUS** on the drive
> cabinet. The voltage can stay as it was in a few cases: while the node hangs without
> restarting (its watchdog restarts it within 10 s), and when the board does not answer as the
> node starts (unplugged, or a stuck bus): the node then goes on starting without it.

## Servo (`servo_pwm`) {#servo-pwm}

A hobby servo, for example the one that turns the model, or a motor's ESC (see
[Outputs](help:nodes/outputs#motor)). The node sends a 50 Hz pulse whose width sets the angle.

| Servo wire | Wire to |
|---|---|
| Signal (usually yellow or white) | the GPIO chosen as **SIGNAL pin** |
| + (usually red) | the servo's own supply, not the node's 3.3 V |
| − (usually black or brown) | the supply's minus **and** the node's GND |

| Setting | Default | Meaning |
|---|---|---|
| min us | 1000 | Pulse width in µs at *min deg* (500–2500). |
| max us | 2000 | Pulse width in µs at *max deg* (500–2500). Must be more than *min us*. |
| min deg | −45 | The lowest angle allowed. |
| max deg | 45 | The highest angle allowed. Must be more than *min deg*. |
| max rate deg s | 30 | The fastest it may turn, in degrees per second (0: no limit). |

Channels: `angle` (°, set from the screens) and `angle_cmd` (°, where the node is sending it).

* The angle maps linearly onto the pulse: *min deg* at *min us*, *max deg* at *max us*. Check
  the servo's datasheet for its pulse range before widening it: a servo pushed past its end
  stalls and gets hot.
* The node keeps the limits and the rate limit itself, whatever it is sent.
* After the node starts, the servo gets no pulses until the first command (its position is
  not known); that first command is applied at once, later ones at *max rate deg s*.
* A servo that draws a lot of current at start-up can make the node lose power and restart.
  Give it its own supply.

## RGB LEDs, WS2812 (`rgb_led`) {#rgb-led}

Addressable RGB LEDs (WS2812, WS2812B, SK6812 RGB) on one data wire: a strip of up to 300
LEDs, all in the same colour. On the screens: one light with brightness, colour and
saturation.

| Strip | Wire to |
|---|---|
| DIN (data in) | the GPIO chosen as **DATA pin** |
| 5V | a 5 V supply big enough for the strip |
| GND | the supply's minus **and** the node's GND |

| Setting | Default | Meaning |
|---|---|---|
| count | 1 | Number of LEDs, 1–300. |
| order | grb | The colour order the LEDs expect (WS2812: grb). If red shows as green, change it. |
| limit pct | 100 | Brightness at 100 %: lower it to limit the current. |
| initial | 0 | Brightness in % after the node starts (white), before the first command. |

Channels: `level` (%), `hue` (°) and `sat` (%), each with its `_cmd`.

* Each LED draws up to about 60 mA at full white: 60 LEDs up to 3.6 A. A long strip needs its
  own 5 V supply. The node's 3.3 V data usually works; a level shifter such as a 74AHCT125
  helps when it does not.
* The board's own RGB LED (ESP32-S3-DevKitC-1: GPIO 38, or 48 on board version 1.0; C3 and
  C6 DevKits: GPIO 8) can be an `rgb_led` too: put the component on that pin. The status LED
  is then off.
* Each strip takes one of the chip's 8 (ESP32), 4 (S2, S3) or 2 (C3, C5, C6) RMT channels; an
  RGB status LED takes one of them as well.

## Simulated signal (`sim`) {#sim}

A sine, a step or noise, for tests without hardware. Every sample is flagged as simulated. Settings: *waveform* (sine, step, noise), *rate hz* (10), *amplitude* (1),
*offset* (0), *period s* (10), *noise* (0). Channel: `value`.
