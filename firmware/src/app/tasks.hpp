// Task layout (node-firmware.md "Tasks and timing"): network on core 0,
// acquisition and actuation on core 1.
#pragma once

#include "freertos/FreeRTOS.h"

namespace wt::tasks {

constexpr BaseType_t kCoreNet = 0;
constexpr BaseType_t kCoreAcq = 1;

constexpr UBaseType_t kPrioAcq = 12;      // acq_<component>, acq_poll
constexpr UBaseType_t kPrioActuate = 11;  // actuate (100 Hz)
constexpr UBaseType_t kPrioLinkTx = 7;    // batcher + sender
constexpr UBaseType_t kPrioWorker = 6;    // commands, config apply
constexpr UBaseType_t kPrioLink = 5;      // connection supervisor
constexpr UBaseType_t kPrioOta = 4;
constexpr UBaseType_t kPrioStatus = 3;    // LED + state

}  // namespace wt::tasks
