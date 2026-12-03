// Task layout (node-firmware.md "Tasks and timing"). On the dual-core chips
// (ESP32, ESP32-S3) the network runs on core 0, acquisition and actuation on
// core 1. The single-core chips (ESP32-S2, C3, C5, C6) run everything on
// core 0; the priorities below then decide, and the WiFi and lwIP tasks
// (priority 18 and up) still come first. This is the only place that knows
// the number of cores.
#pragma once

#include "freertos/FreeRTOS.h"

namespace wt::tasks {

constexpr BaseType_t kCoreNet = 0;
constexpr BaseType_t kCoreAcq = configNUMBER_OF_CORES > 1 ? 1 : 0;

constexpr UBaseType_t kPrioAcq = 12;      // acq_<component>, acq_poll
constexpr UBaseType_t kPrioActuate = 11;  // actuate (100 Hz)
constexpr UBaseType_t kPrioLinkTx = 7;    // batcher + sender
constexpr UBaseType_t kPrioWorker = 6;    // commands, config apply
constexpr UBaseType_t kPrioLink = 5;      // connection supervisor
constexpr UBaseType_t kPrioOta = 4;
constexpr UBaseType_t kPrioStatus = 3;    // LED + state

}  // namespace wt::tasks
