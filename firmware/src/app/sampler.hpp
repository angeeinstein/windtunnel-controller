// Per-channel sample rings and the link_tx task, which every batch_ms sends
// queued events, log lines and `data` batches.
#pragma once

#include <cstdint>
#include <string>

#include "sample.hpp"

namespace wt::sampler {

void init();
// Only from components::apply / stop_all. Rings of other channels stay where they are.
SampleRing* add_channel(const std::string& name, size_t capacity);
void remove_channels(const std::string& component);  // all "<component>.*" channels
void clear_channels();
void set_batch_ms(uint32_t ms);
// A new session starts: seq restarts at 0, older samples are dropped.
void session_start();
// A ring is filling up: send a batch now.
void notify();

}  // namespace wt::sampler
