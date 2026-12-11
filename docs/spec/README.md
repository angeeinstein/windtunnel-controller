# Specifications (rewrite)

| Spec | Scope | Status |
|---|---|---|
| [network-and-time.md](network-and-time.md) | Pi access point, addressing, update uplink, time sync and RTC | implemented |
| [node-protocol.md](node-protocol.md) | Node ↔ backend protocol v1: link, messages, config model, data, commands, actuators, OTA | implemented |
| [node-firmware.md](node-firmware.md) | Generic ESP-IDF node firmware: architecture, drivers, flash layout, onboarding | implemented |
| [deployment.md](deployment.md) | Ansible-based provisioning, `./windtunnel` CLI, root agent, build artifacts, update and rollback flow (Outpost model) | implemented |
| [backend.md](backend.md) | Run modes (hardware/demo/dev), process layout, channels, derivations, storage, controller and watchdogs, UI WebSocket, REST API, auth, export, testing | implemented |
| [conventions.md](conventions.md) | Fixed interfaces between the parts: repository and installed layout, config.toml, service, node provisioning keys, agent protocol | agreed |
| frontend | Follows the accepted [UI mockup](../mockup/README.md) (D40); live data via the UI WebSocket in [backend.md §10](backend.md#10-live-ui-websocket-apiuiws). The in-app help (D66): Markdown articles in `frontend/src/help/`, bundled; a ? button on each screen and larger dialog; rules for authors in [frontend/src/help/README.md](../../frontend/src/help/README.md) | mockup accepted |

## Cross-cutting principle: modularity (D30)

The system should accept **new kinds of sensors, actuators and data sources**
without redesign, where that is reasonably cheap. It is not meant to be a
universal DAQ framework. The extension points are:

1. **Everything becomes a channel.** All measured or commanded quantities are *channels*. A channel has an ID, a unit, a direction (in/out), timestamped samples with a status, and metadata describing its source. Logging, plots, export, derived quantities, calibration and control only ever deal with channels, never with specific devices.
2. **Channel sources are pluggable.** A channel can come from any of these:
   * **Node drivers** on the generic firmware ([node-firmware](node-firmware.md)). A new sensor or actuator = a new driver class plus its catalogue entry. The UI configures it generically from that catalogue.
   * **Backend source adapters**: Python plugins inside the backend, for instruments that are not ESP32 nodes. Examples:
     * a laser Doppler anemometer or a commercial instrument connected to the Pi by USB serial or Ethernet;
     * a TCP or UDP stream from another PC;
     * a file import for post-processed data.

     An adapter implements a small interface (start, stop, describe channels, push samples) and appears in the UI like a node.
   * **Derived channels**, computed on the backend from other channels: airspeed from Δp with calibration and density, forces from load cells, coefficients. They use a safe expression evaluator, or a named built-in function where the physics deserves tests (airspeed).
   * Generic node drivers can also bridge simple instruments without new code. For example, a later `uart_lines` driver could parse an instrument's serial text output, and `adc` covers analog outputs.
3. **Setpoint axes are pluggable.** Controllable quantities, such as *airspeed* (fan via the Pi's 0–10 V output) and *angle of attack* (servo or stepper on a node), are *axes*. An axis has a target, limits and an owner/controller. Sequences, the UI and logging handle any set of axes, so a new actuator becomes a new axis, not a new feature.
4. **Calibrations are data.** Each calibration (pitot curve, balance matrix) is a versioned record attached to a channel or derived channel, with its date, its method and the measurement points behind it.
5. **Protocols and schemas are versioned.** These include the node protocol, the config schema, the driver versions and the export format. New capabilities are added as new versions; existing ones keep working.
