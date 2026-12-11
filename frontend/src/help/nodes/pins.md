# Choosing pins

Every sensor and output is wired to GPIO pins of the node's ESP32 board, and the same pin
numbers are chosen in [Configure](help:nodes/configuring#pins). Not every pin can be used: some
belong to the flash memory, some decide how the chip starts, some are the USB port. The node
knows the rules for its chip and offers only the pins that work; this page explains them and
lists good pins for the two boards the tunnel uses.

## What the setup checks {#rules}

The rules come with the node's firmware, one table per chip. In *Configure* a pin that is
**refused** is not in the list at all; a pin with a **remark** is in the list, with the remark
in brackets, and a yellow box under the component says what it means.

| Kind of pin | What it means | In the list |
|---|---|---|
| **Flash and PSRAM pins** | Wired to the memory inside the module. Using them stops the node. | Refused. Pins that only some variants use (octal PSRAM on the S3, PSRAM on the S2) are refused on all, so one configuration works on every board with that chip. On the classic ESP32, GPIO 16 and 17 (used by WROVER and PICO modules) are allowed, with a remark. |
| **Boot-mode pin** (ESP32 GPIO 0) | Held low while the node starts, it puts the chip into its download mode, so the node does not start. | Refused as an input; for outputs and I²C allowed, with the remark *strapping pin*. |
| **Flash-voltage pin** (ESP32 GPIO 12, S3 GPIO 45) | Held high while the node starts (by a device or a pull-up), it selects 1.8 V for the flash, and the node does not start. | Refused as an input and for I²C; as an output allowed, with the remark. |
| **Strapping pins** | Read by the chip when it starts. A pull-up or pull-down wired to them can stop the node from booting. | Allowed, remark *strapping pin*. |
| **USB pins** (S3 GPIO 19, 20; C3, C5, C6 too) | The chip's own USB port, which the node is flashed and logs through. A device on them cuts that connection. | Refused on the S3, C3, C5, C6; a remark on the S2. |
| **Serial console** (ESP32 GPIO 1, 3; S3 GPIO 43, 44) | Where the node writes its log over the USB serial chip. A device there disturbs it and flashing. | Allowed, remark *USB serial console* / *serial console*. |
| **1.8 V pins** (S3 GPIO 47, 48) | On S3 modules with 1.8 V memory (the "V" parts, such as R16V) these pins run at 1.8 V: a 3.3 V device can damage them. | Allowed, remark. |
| **Input-only pins** (ESP32 GPIO 34–39, S2 GPIO 46) | Cannot drive anything. They also have no internal pull resistors. | Refused for outputs and I²C. Inputs that need a pull resistor (digital input, pulse counter, HX711's DOUT) get an external one. |
| **Analog inputs** | The ADC component needs a pin with an ADC1 channel (ADC2 does not work while Wi-Fi is on). | Only ADC1 pins are offered. |
| **Pins that do not exist** | Gaps in the numbering, or pins the module does not bring out (ESP32 GPIO 37, 38). | Not offered. |
| **Status LED** (ESP32 GPIO 2, S2 18, S3 38, C3 and C6 8, C5 27) | The node's own LED ([below](#status-led)); the pin is the one its firmware was built with. | Allowed, remark *status LED*. |

The dialog also marks a GPIO used twice. The node itself refuses more servos and PWM outputs,
LED strips or I²C buses than its chip has: see [Limits per chip](#limits).

## ESP32 (DevKitC, ESP32-WROOM-32) {#esp32}

The tunnel's pitot, force-balance and AoA servo nodes, and their built-in templates, are
classic ESP32 boards with the **ESP32-WROOM-32** module (the label on the metal can).

| Use | Pins |
|---|---|
| **Good for anything** (inputs, outputs, I²C) | 4, 13, 14, 18, 19, 21, 22, 23, 25, 26, 27, 32, 33 |
| Also fine on a WROOM-32 | 16, 17 (a WROVER module or a PICO board uses them for its memory) |
| **Inputs only**, no pull resistors | 34, 35, 36, 39 (not 36 and 39 for the pulse counter) |
| Analog (ADC1) | 32, 33, 34, 35, 36, 39 |
| Avoid | 0, 2, 5, 12, 15 (strapping; 2 is also the status LED), 1, 3 (serial console) |
| Refused | 6–11 (flash), 37, 38 (not on the module), 20, 24, 28–31 (do not exist) |

For an I²C bus, SDA 21 and SCL 22 are a common choice. The pitot template uses SDA 16 and SCL
5; GPIO 5 is a strapping pin, which works there, but new wiring should avoid it.

> **Warning:** The templates need GPIO 16 and 17. Check that the module says **WROOM-32**: a
> WROVER uses these pins for its memory.

## ESP32-S3 (DevKitC-1) {#esp32-s3}

The 6-component balance node is an ESP32-S3-DevKitC-1 (its module ESP32-S3-N16R8).

| Use | Pins |
|---|---|
| **Good for anything** | 1, 2, 4–18, 21, 38–42 |
| Analog (ADC1) | 1–10 |
| Avoid | 0, 3, 45, 46 (strapping; 0 and 45 are refused as inputs), 43, 44 (serial console), 47, 48 (1.8 V on some modules) |
| Refused | 19, 20 (USB), 26–37 (flash and PSRAM), 22–25 (do not exist) |

GPIO 38 is the board's RGB status LED (from board version 1.1; GPIO 48 on version 1.0). A
component on it switches the status LED off while the configuration runs. The 6-component
balance uses 11–18 and 39–42 for its six HX711s.

## Other chips {#other-chips}

Nodes can also be an ESP32-S2, C3, C5 or C6 board. The rules in short:

| Chip | Refused | Refused as input | Remarks |
|---|---|---|---|
| ESP32-S2 | 26–32 (flash, PSRAM) | 0, 45 | 0, 45, 46 strapping; 43, 44 console; 19, 20 USB; 46 input-only |
| ESP32-C3 | 11–17 (flash), 18, 19 (USB) | 9 | 2, 8, 9 strapping; 20, 21 console |
| ESP32-C5 | 15–22 (flash, PSRAM), 13, 14 (USB) | 28 | 2, 3, 7, 25–28 strapping; 11, 12 console |
| ESP32-C6 | 24–30 (flash), 12, 13 (USB) | 9 | 4, 5, 8, 9, 15 strapping; 16, 17 console |

## Limits per chip {#limits}

| Chip | I²C buses | Servos and PWM outputs together | RGB LED strips | ADC1 pins | Status LED |
|---|---|---|---|---|---|
| ESP32 | 2 | 8 | 8 | 32–36, 39 | plain LED, GPIO 2 |
| ESP32-S2 | 2 | 8 | 4 | 1–10 | RGB, GPIO 18 |
| ESP32-S3 | 2 | 8 | 4 | 1–10 | RGB, GPIO 38 |
| ESP32-C3 | 1 | 6 | 2 | 0–4 | RGB, GPIO 8 |
| ESP32-C5 | 1 | 6 | 2 | 1–6 | RGB, GPIO 27 |
| ESP32-C6 | 1 | 6 | 2 | 0–6 | RGB, GPIO 8 |

Servos and PWM outputs also share 4 timers: at most 4 different PWM frequencies on a node (all
servos run at 50 Hz and share one). An RGB status LED takes one of the RGB LED strip channels,
unless a component uses its pin.

## The status LED {#status-led}

The status LED shows what the node is doing ([what the patterns mean](help:nodes/adding-a-node#led)).
A component may use its pin: the node then switches the LED off while that configuration runs
and gives the pin to the component. The pin lists in *Configure* mark it *(status LED)*, and
after sending, the node's card says so under the component. On
the S3, C3, C5 and C6 DevKits the status LED is an RGB LED, which can itself become an
`rgb_led` component on that pin ([RGB LEDs](help:nodes/drivers#rgb-led)).

## Wiring tips {#tips}

* **3.3 V only.** No pin takes more than 3.3 V. Sensors with 5 V outputs need a voltage
  divider, a level shifter or an optocoupler; HX711 boards go on 3.3 V.
* Wire first, write down each GPIO, then choose the same numbers in *Configure*.
* Keep long signal wires away from motor and fan power cables.
* A pin chosen for a pull-up input that has no internal pull resistor needs an external
  resistor (about 10 kΩ) to 3.3 V.
