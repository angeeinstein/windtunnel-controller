// Watchdog for tasks that may block longer than the ESP-IDF task watchdog's
// 10 s allows: `link` (connecting, waiting for welcome, closing a
// connection) and `link_rx` (commands and config changes). Each such task
// has its own timeout.
//
// While a watched task feeds its Watch in time, a timer feeds an ESP-IDF
// task watchdog user of the same name once a second. Once the task is late,
// the timer logs it and stops feeding that user, and the task watchdog
// resets the node within 10 s (reset reason `task_wdt`, the panic output
// names the task). The boot-loop guard counts that reset as a crash.
#pragma once

#include <atomic>
#include <cstdint>

#include "esp_task_wdt.h"

namespace wt::watchdog {

class Watch {
 public:
  // `name` must stay valid for ever (a string literal). The first feed is
  // due `timeout_s` from now. A Watch is never destroyed.
  Watch(const char* name, int timeout_s);
  Watch(const Watch&) = delete;
  Watch& operator=(const Watch&) = delete;

  // The task is alive: the next feed is due within the timeout.
  void feed() { allow(timeout_s_); }
  // Before a step that may legitimately block longer than the timeout: the
  // next feed is due within `seconds` instead.
  void allow(int seconds);

  // From the watchdog's timer, once a second.
  void tick(int64_t now_us);

 private:
  const char* name_;
  int timeout_s_;
  esp_task_wdt_user_handle_t user_ = nullptr;
  std::atomic<int64_t> deadline_us_{0};
  bool late_ = false;  // timer only
};

}  // namespace wt::watchdog
