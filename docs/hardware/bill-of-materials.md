# Bill of materials (current setup)

This is transcribed from [`data/Windkanal_Einkauf.xlsx`](data/Windkanal_Einkauf.xlsx).
Prices are as recorded in the sheet (EUR). The links are in the spreadsheet.

| Part | Price | Qty | Supplier | Notes |
|---|---:|---:|---|---|
| 15.6" touchscreen monitor (Missun, portable, USB-C) | 155.17 | 1 | Amazon | Operator display; 1080p per the old README |
| Raspberry Pi 5, 8 GB | 98.02 | 1 | Reichelt | Controller |
| NVMe shield for Raspberry Pi 5 | 13.04 | 1 | Amazon | |
| 256 GB NVMe SSD (Intenso Premium, PCIe Gen3x4) | 24.74 | 1 | Amazon | System + data storage (the Pi boots from SSD) |
| Mini HDMI cable | 13.10 | 1 | Amazon | The Pi 5 has **micro**-HDMI: the cable needs micro-HDMI on the Pi's end (or an adapter). |
| Raspberry Pi cooler | 11.09 | 1 | Amazon | |
| USB panel feed-through | 18.14 | 1 | Amazon | |
| USB A–A cable | 6.04 | 1 | Amazon | |
| USB-C cable | 8.34 | 1 | Amazon | |
| Bambu Lab PLA Matte (charcoal) | 25.99 | 1 | 3D Jake | Printed parts (see `/cad`) |
| ESP32 DevKitC (ESP-WROOM-32) | 18.14 | 1 | Amazon | Sensor nodes |
| Sensirion differential pressure sensor 0–500 Pa (SDP811-500Pa) | 39.05 | 1 | RS | Airspeed (pitot) |

Not in the sheet, but part of the system:

* PWM→0‑10 V converter module (JZK 3-pack, Amazon B0BTHWDMG7).
* 3× HX711 load-cell boards with cheap load cells (generic Amazon parts) in a force balance built by another student.
* External WLAN router (isolated, no internet).
* INVENT A 1207 SM drive cabinet and DC fan motor (existing institute equipment).

Alternatives considered in the sheet:

* PoE + NVMe HAT (small SSDs only)
* 128 GB / 256 GB compact SSDs
* PoE + NVMe HAT with case and cooler
* 256 GB microSD card
* XGZP6847A pressure sensor (−1…1 kPa, AliExpress)
