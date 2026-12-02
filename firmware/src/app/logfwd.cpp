#include "logfwd.hpp"

#include <atomic>
#include <cstdarg>
#include <cstdio>
#include <cstring>

#include "cJSON.h"
#include "clock.hpp"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "link.hpp"

namespace wt::logfwd {
namespace {

constexpr int kMaxPerSecond = 10;
const char* const kNames[] = {"none", "error", "warn", "info", "debug", "verbose"};

struct Line {
  int level;  // 1..5
  char text[140];
};

QueueHandle_t g_q;
vprintf_like_t g_orig = nullptr;
std::atomic<int> g_level{2};  // warn
std::atomic<uint32_t> g_dropped{0};
int64_t g_window = 0;
int g_sent_in_window = 0;

int level_of(char c) {
  switch (c) {
    case 'E': return 1;
    case 'W': return 2;
    case 'I': return 3;
    case 'D': return 4;
    case 'V': return 5;
    default: return 0;
  }
}

int hook(const char* fmt, va_list ap) {
  va_list copy;
  va_copy(copy, ap);
  int r = g_orig ? g_orig(fmt, ap) : vprintf(fmt, ap);
  // ESP_LOGx formats start with the level letter: "W (%lu) %s: ..."
  int lv = level_of(fmt[0]);
  if (lv > 0 && lv <= g_level && fmt[1] == ' ') {
    Line l;
    l.level = lv;
    vsnprintf(l.text, sizeof l.text, fmt, copy);
    size_t n = std::strlen(l.text);
    while (n > 0 && (l.text[n - 1] == '\n' || l.text[n - 1] == '\r')) l.text[--n] = 0;
    if (xQueueSend(g_q, &l, 0) != pdTRUE) ++g_dropped;
  }
  va_end(copy);
  return r;
}

}  // namespace

void init() {
  g_q = xQueueCreate(16, sizeof(Line));
  g_orig = esp_log_set_vprintf(hook);
}

bool set_level(const char* s) {
  for (int i = 0; i < 6; ++i) {
    if (std::strcmp(s, kNames[i]) == 0) {
      g_level = i;
      return true;
    }
  }
  return false;
}

const char* level() { return kNames[g_level]; }

void flush() {
  int64_t now = clock::mono_us();
  if (now - g_window >= 1000000) {
    g_window = now;
    g_sent_in_window = 0;
  }
  Line l;
  while (xQueueReceive(g_q, &l, 0) == pdTRUE) {
    if (!link::in_session() || g_sent_in_window >= kMaxPerSecond) {
      ++g_dropped;
      continue;
    }
    ++g_sent_in_window;
    // "W (1234) tag: message"
    const char* tag = "";
    const char* msg = l.text;
    std::string tag_s;
    const char* close = std::strstr(l.text, ") ");
    if (close) {
      const char* colon = std::strstr(close + 2, ": ");
      if (colon) {
        tag_s.assign(close + 2, colon - (close + 2));
        tag = tag_s.c_str();
        msg = colon + 2;
      }
    }
    cJSON* d = cJSON_CreateObject();
    cJSON_AddStringToObject(d, "level", kNames[l.level]);
    cJSON_AddStringToObject(d, "tag", tag);
    cJSON_AddStringToObject(d, "msg", msg);
    uint32_t dropped = g_dropped.exchange(0);
    if (dropped) cJSON_AddNumberToObject(d, "dropped", dropped);
    link::post_event("log", d);
  }
}

}  // namespace wt::logfwd
