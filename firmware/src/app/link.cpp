#include "link.hpp"

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <cmath>
#include <cstdlib>
#include <cstring>

#include "actuate.hpp"
#include "catalog.hpp"
#include "clock.hpp"
#include "commands.hpp"
#include "components.hpp"
#include "config_service.hpp"
#include "device.hpp"
#include "esp_http_client.h"
#include "esp_log.h"
#include "esp_system.h"
#include "esp_task_wdt.h"
#include "esp_timer.h"
#include "esp_websocket_client.h"
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "json_fmt.hpp"
#include "json_limits.hpp"
#include "net.hpp"
#include "node_status.hpp"
#include "sampler.hpp"
#include "tasks.hpp"
#include "timesync.hpp"
#include "watchdog.hpp"
#include "ws_message.hpp"

namespace wt::link {
namespace {

const char* TAG = "link";

constexpr EventBits_t kConnected = BIT0;
constexpr EventBits_t kDisconnected = BIT1;
constexpr EventBits_t kWelcomed = BIT2;

constexpr int kProtocol = 1;
constexpr size_t kMaxRx = 20 * 1024;
constexpr int64_t kRxTimeoutUs = 15 * 1000000;     // no traffic for 15 s: close
constexpr int64_t kStagedTimeoutUs = 60 * 1000000;  // wifi.set must reach the server in 60 s
constexpr int kBackoffS[] = {1, 2, 5, 10};

// Sending. A message goes out as WebSocket frames of at most kFrameBytes, each
// written with the time left of the message's budget, so no send takes much
// longer than kSendBudgetUs (lock wait included): well within the 10 s task
// watchdog of link_tx and status. The WebSocket client closes the connection
// when a frame cannot be written in time; with the 16 KiB TCP send buffer
// (sdkconfig.defaults) that takes a WiFi stall of several seconds.
constexpr int kFrameBytes = 2048;                     // = the client's buffer_size
constexpr int64_t kSendBudgetUs = 6 * 1000000;        // per message, lock wait included
constexpr TickType_t kLockWait = pdMS_TO_TICKS(1000);  // for another sender to finish
// Data batches give way while the link is slow: when a send had to wait for
// room in the TCP buffer (longer than kSlowSendUs), data batches are skipped
// for kSlowHoldUs instead of queueing behind it. The server sees the skipped
// ones as gaps in `seq`. They wait only briefly for another sender, too.
constexpr int64_t kSlowSendUs = 200 * 1000;
constexpr int64_t kSlowHoldUs = 1000 * 1000;
constexpr TickType_t kDataLockWait = pdMS_TO_TICKS(100);

// Watchdog time limits (watchdog.hpp), well above the longest normal wait
// between two feeds: the link task waits up to 10 s to connect and 10 s for
// `welcome` (plus 2 s for mDNS), the command task a few seconds for a
// command, a config change or a reply. Both feed at least once a second
// while idle, also while WiFi is down.
constexpr int kLinkWatchS = 60;
constexpr int kRxWatchS = 60;
// Closing a connection may wait until TCP gives up: when WiFi or the server
// has gone, the close frame waits behind unacknowledged data.
constexpr int kCloseWatchS = 300;
watchdog::Watch* g_link_watch = nullptr;  // fed by the link task
watchdog::Watch* g_rx_watch = nullptr;    // fed by link_rx (commands)

EventGroupHandle_t g_events;
SemaphoreHandle_t g_mu;  // guards g_client and sending
esp_websocket_client_handle_t g_client = nullptr;
// Set (under g_mu) when a message was cut off part-way: the server would read
// the next frame as its continuation, so nothing more goes out on that connection.
bool g_broken = false;
std::atomic<int64_t> g_slow_until{0};  // mono us: data batches are skipped until then
// Number of the current connection (guarded by g_mu), 0 while there is none.
// Each connection gets a new one; a reply goes out only on the connection its
// command came from, since the server numbers commands per connection.
uint32_t g_conn = 0;
uint32_t g_conn_count = 0;  // link task only

struct Inbound {
  cJSON* msg;
  uint32_t conn;  // connection it arrived on
};
QueueHandle_t g_worker_q;  // Inbound messages for the worker
QueueHandle_t g_event_q;   // std::string* events for link_tx

Provisioning g_prov;
std::string g_server;  // "host:port" while connected
std::atomic<bool> g_session{false};
std::atomic<bool> g_adopted{false};
std::atomic<bool> g_reconnect{false};
std::atomic<int64_t> g_last_rx{0};
std::atomic<int64_t> g_staged_deadline{0};  // mono us, 0 = no staged credentials pending
// Set when a socket could not be created because none is free (ENFILE): the node
// cannot reach the server any more and restarts (link task).
std::atomic<bool> g_out_of_sockets{false};
MessageAssembler g_rx(kMaxRx);              // WebSocket task only

// ---- receive ----------------------------------------------------------------

void dispatch(const std::string& text, uint32_t conn) {
  // Checked before parsing: cJSON recurses once per nesting level on this
  // task's stack and allocates every value on the heap.
  json::Shape shape = json::shape(text.data(), text.size());
  if (!json::within_limits(shape)) {
    ESP_LOGW(TAG, "ignoring a message nested %d levels deep with up to %u values (limits: %d levels, %u values)",
             shape.depth, unsigned(shape.values), json::kMaxDepth, unsigned(json::kMaxValues));
    return;
  }
  cJSON* msg = cJSON_ParseWithLength(text.data(), text.size());
  if (!msg || !cJSON_IsObject(msg)) {
    cJSON_Delete(msg);
    ESP_LOGW(TAG, "ignoring a message that is not a JSON object (%u bytes)", unsigned(text.size()));
    return;
  }
  const cJSON* t = cJSON_GetObjectItemCaseSensitive(msg, "t");
  if (cJSON_IsString(t) && std::strcmp(t->valuestring, "set") == 0) {
    actuate::handle_set(cJSON_GetObjectItemCaseSensitive(msg, "v"));
    cJSON_Delete(msg);
    return;
  }
  Inbound in{msg, conn};
  if (xQueueSend(g_worker_q, &in, 0) != pdTRUE) {
    ESP_LOGW(TAG, "command queue full, dropping a message");
    cJSON_Delete(msg);
  }
}

// `arg` is the number of the connection whose client posts the event.
void on_ws_event(void* arg, esp_event_base_t, int32_t id, void* event_data) {
  auto* d = static_cast<esp_websocket_event_data_t*>(event_data);
  switch (id) {
    case WEBSOCKET_EVENT_CONNECTED:
      g_rx.reset();
      g_last_rx = clock::mono_us();
      xEventGroupSetBits(g_events, kConnected);
      break;
    case WEBSOCKET_EVENT_ERROR:
      if (d && d->error_handle.esp_transport_sock_errno == ENFILE) g_out_of_sockets = true;
      xEventGroupSetBits(g_events, kDisconnected);
      break;
    case WEBSOCKET_EVENT_DISCONNECTED:
    case WEBSOCKET_EVENT_CLOSED:
      xEventGroupSetBits(g_events, kDisconnected);
      break;
    case WEBSOCKET_EVENT_DATA: {
      g_last_rx = clock::mono_us();
      if (d->op_code != 0x1 && d->op_code != 0x0) break;  // pings etc. only count as traffic
      switch (g_rx.feed(d->op_code, d->data_ptr, size_t(d->data_len), size_t(d->payload_offset),
                        size_t(d->payload_len), d->fin)) {
        case MessageAssembler::Result::Complete:
          dispatch(g_rx.message(), uint32_t(reinterpret_cast<uintptr_t>(arg)));
          break;
        case MessageAssembler::Result::TooLarge:
          ESP_LOGW(TAG, "message larger than %u bytes, dropped", unsigned(kMaxRx));
          break;
        case MessageAssembler::Result::Incomplete:
          break;
      }
      break;
    }
    default:
      break;
  }
}

bool is_current(uint32_t conn) {
  xSemaphoreTake(g_mu, portMAX_DELAY);
  bool cur = conn != 0 && conn == g_conn;
  xSemaphoreGive(g_mu);
  return cur;
}

void worker_task(void*) {
  for (;;) {
    g_rx_watch->feed();
    Inbound in{};
    if (xQueueReceive(g_worker_q, &in, pdMS_TO_TICKS(1000)) != pdTRUE) continue;
    if (is_current(in.conn)) {
      commands::handle(in.msg, in.conn);
    } else {  // the server has given up on it with that connection
      ESP_LOGW(TAG, "dropping a message that arrived on a connection that has closed since");
    }
    cJSON_Delete(in.msg);
  }
}

// ---- connection -------------------------------------------------------------

struct Server {
  std::string host;
  int port = 80;
};

Server parse_server(const std::string& s) {
  Server srv;
  size_t colon = s.rfind(':');
  if (colon != std::string::npos && s.find(':') == colon) {
    srv.host = s.substr(0, colon);
    srv.port = std::atoi(s.c_str() + colon + 1);
    if (srv.port <= 0 || srv.port > 65535) srv.port = 80;
  } else {
    srv.host = s;
  }
  return srv;
}

// Discovery order (network-and-time.md): provisioned host, DHCP gateway,
// mDNS windtunnel.local. Returns an empty host when a candidate is unusable.
Server candidate(int index) {
  xSemaphoreTake(g_mu, portMAX_DELAY);
  Server prov = parse_server(g_prov.server);
  xSemaphoreGive(g_mu);
  switch (index % 3) {
    case 0:
      return prov;
    case 1: {
      Server gw;
      gw.host = net::gateway();
      gw.port = prov.port;
      if (gw.host == prov.host) gw.host.clear();
      return gw;
    }
    default: {
      Server m;
      m.port = prov.port;
      if (!net::resolve_mdns("windtunnel", &m.host, 2000)) {
        ESP_LOGI(TAG, "mDNS: windtunnel.local not found");
        m.host.clear();
      }
      return m;
    }
  }
}

std::string build_hello() {
  cJSON* h = cJSON_CreateObject();
  cJSON_AddStringToObject(h, "t", "hello");
  cJSON_AddNumberToObject(h, "proto", kProtocol);
  device::add_identity(h);
  xSemaphoreTake(g_mu, portMAX_DELAY);
  cJSON_AddStringToObject(h, "token", g_prov.token.c_str());
  xSemaphoreGive(g_mu);
  cJSON* enc = cJSON_AddArrayToObject(h, "encodings");
  cJSON_AddItemToArray(enc, cJSON_CreateString("json"));
  cJSON_AddStringToObject(h, "catalog_hash", catalog_hash().c_str());
  std::string ch = config_service::hash();
  if (ch.empty())
    cJSON_AddNullToObject(h, "config_hash");
  else
    cJSON_AddStringToObject(h, "config_hash", ch.c_str());
  cJSON_AddItemToObject(h, "config_warnings", config_service::warnings_json());
  cJSON_AddBoolToObject(h, "time_synced", timesync::synced());
  char* s = cJSON_PrintUnformatted(h);
  std::string out = s ? s : "";
  cJSON_free(s);
  cJSON_Delete(h);
  return out;
}

void end_session(const char* why) {
  bool had = g_session.exchange(false);
  if (had) ESP_LOGW(TAG, "link down: %s", why);
  actuate::link_changed(false);
  status::mark_dirty();
}

// Ends a connection in this order:
//  1. it stops being the current one (g_conn = 0, under g_mu): a `welcome` the
//     worker handles later cannot begin a session on it any more, and replies
//     for it are dropped;
//  2. the session ends: the actuators go to their link-down failsafe now;
//  3. the client is closed and destroyed. Closing can block for a long time
//     (the close frame waits behind unacknowledged data when WiFi is gone), so
//     nothing safety-related may wait for it.
// Link task only (it feeds the link task's watchdog).
void close_connection(const char* why) {
  xSemaphoreTake(g_mu, portMAX_DELAY);
  esp_websocket_client_handle_t c = g_client;
  g_client = nullptr;
  g_conn = 0;
  g_server.clear();
  xSemaphoreGive(g_mu);
  end_session(why);
  if (c) {
    g_link_watch->allow(kCloseWatchS);
    if (esp_websocket_client_is_connected(c)) esp_websocket_client_close(c, pdMS_TO_TICKS(1000));
    esp_websocket_client_destroy(c);
    g_link_watch->feed();
  }
}

enum class Probe { Server, NotServer, NoSockets };

// Asks host:port with one plain request that follows no redirect whether it is a
// wind tunnel server, before the WebSocket client is let near it. The client
// follows redirects without closing the connection it leaves: a router whose
// port 80 redirects to its login page (the gateway is a candidate) took one
// socket per redirect, until the node had none left and could not reach the
// server any more (1.0.8).
Probe probe(const Server& srv) {
  char url[128];
  std::snprintf(url, sizeof url, "http://%s:%d/api/nodes/probe", srv.host.c_str(), srv.port);
  esp_http_client_config_t cfg = {};
  cfg.url = url;
  cfg.timeout_ms = 3000;
  cfg.disable_auto_redirect = true;
  cfg.keep_alive_enable = false;
  cfg.buffer_size = 512;
  cfg.user_agent = "wt-node";
  esp_http_client_handle_t h = esp_http_client_init(&cfg);
  if (!h) return Probe::NotServer;
  Probe r = Probe::NotServer;
  if (esp_http_client_open(h, 0) == ESP_OK) {
    esp_http_client_fetch_headers(h);
    if (esp_http_client_get_status_code(h) == 200) {
      char body[96] = {};
      int n = esp_http_client_read_response(h, body, sizeof body - 1);
      if (n > 0 && std::strstr(body, "\"service\":\"windtunnel\"")) r = Probe::Server;
    }
  } else if (esp_http_client_get_errno(h) == ENFILE) {
    r = Probe::NoSockets;
  }
  esp_http_client_close(h);
  esp_http_client_cleanup(h);
  return r;
}

// Returns true when a session (welcome) was reached.
bool run_connection(const Server& srv) {
  char uri[128];
  std::snprintf(uri, sizeof uri, "ws://%s:%d/api/nodes/ws", srv.host.c_str(), srv.port);
  ESP_LOGI(TAG, "connecting to %s", uri);
  switch (probe(srv)) {
    case Probe::Server:
      break;
    case Probe::NoSockets:
      g_out_of_sockets = true;
      return false;
    case Probe::NotServer:
      ESP_LOGW(TAG, "cannot connect to %s:%d: no wind tunnel server answers there", srv.host.c_str(), srv.port);
      return false;
  }
  g_link_watch->feed();

  esp_websocket_client_config_t cfg = {};
  cfg.uri = uri;
  cfg.disable_auto_reconnect = true;  // reconnect and discovery are ours
  cfg.ping_interval_sec = 5;
  cfg.pingpong_timeout_sec = 15;
  cfg.network_timeout_ms = 5000;
  cfg.buffer_size = kFrameBytes;
  cfg.task_stack = 6144;
  cfg.task_prio = tasks::kPrioLink + 1;
  cfg.task_core_id_set = true;
  cfg.task_core_id = tasks::kCoreNet;
  cfg.user_agent = "wt-node";

  xEventGroupClearBits(g_events, kConnected | kDisconnected | kWelcomed);
  esp_websocket_client_handle_t c = esp_websocket_client_init(&cfg);
  if (!c) return false;
  if (++g_conn_count == 0) ++g_conn_count;  // 0 means "no connection"
  uint32_t conn = g_conn_count;
  esp_websocket_register_events(c, WEBSOCKET_EVENT_ANY, on_ws_event, reinterpret_cast<void*>(uintptr_t(conn)));
  xSemaphoreTake(g_mu, portMAX_DELAY);
  g_client = c;
  g_conn = conn;
  g_broken = false;
  xSemaphoreGive(g_mu);
  g_slow_until = 0;
  if (esp_websocket_client_start(c) != ESP_OK) {
    close_connection("start failed");
    return false;
  }

  EventBits_t b = xEventGroupWaitBits(g_events, kConnected | kDisconnected, pdFALSE, pdFALSE, pdMS_TO_TICKS(10000));
  g_link_watch->feed();
  if (!(b & kConnected) || (b & kDisconnected)) {
    ESP_LOGW(TAG, "cannot connect to %s:%d", srv.host.c_str(), srv.port);
    close_connection("cannot connect");
    return false;
  }
  xSemaphoreTake(g_mu, portMAX_DELAY);
  g_server = srv.host + ":" + std::to_string(srv.port);
  xSemaphoreGive(g_mu);
  timesync::set_server(srv.host);
  status::mark_dirty();

  if (!send(build_hello())) {
    close_connection("hello not sent");
    return false;
  }
  g_link_watch->feed();
  b = xEventGroupWaitBits(g_events, kWelcomed | kDisconnected, pdFALSE, pdFALSE, pdMS_TO_TICKS(10000));
  g_link_watch->feed();
  if (!(b & kWelcomed)) {
    ESP_LOGW(TAG, "no welcome from the server (wrong token or not a windtunnel server?)");
    close_connection("no welcome");
    return false;
  }

  // Session: watch for disconnect, silence, WiFi loss or a forced reconnect.
  const char* why = "closed by the server";
  for (;;) {
    b = xEventGroupWaitBits(g_events, kDisconnected, pdFALSE, pdFALSE, pdMS_TO_TICKS(1000));
    g_link_watch->feed();
    if (b & kDisconnected) break;
    if (clock::mono_us() - g_last_rx > kRxTimeoutUs) {
      why = "no traffic for 15 s";
      break;
    }
    if (!net::up()) {
      why = "WiFi lost";
      break;
    }
    if (g_reconnect.exchange(false)) {
      why = "reconnect requested";
      break;
    }
  }
  close_connection(why);
  return true;
}

void set_prov(const Provisioning& p) {
  xSemaphoreTake(g_mu, portMAX_DELAY);
  g_prov = p;
  xSemaphoreGive(g_mu);
}

void check_staged_timeout() {
  int64_t dl = g_staged_deadline;
  if (dl == 0 || clock::mono_us() < dl) return;
  g_staged_deadline = 0;
  ESP_LOGW(TAG, "new WiFi settings did not reach the server within 60 s, reverting");
  prov::discard_staged();
  Provisioning p;
  prov::load(&p);
  set_prov(p);
  net::reconnect(p.ssid, p.psk);
}

void link_task(void*) {
  int failures = 0;
  int index = 0;
  for (;;) {
    g_link_watch->feed();
    check_staged_timeout();
    g_reconnect = false;
    if (!net::wait_up(pdMS_TO_TICKS(1000))) continue;
    Server srv = candidate(index);
    if (srv.host.empty()) {  // e.g. gateway == provisioned host: try the next one now
      ++index;
      continue;
    }
    bool ok = run_connection(srv);
    if (g_out_of_sockets) {
      // Nothing can be reached without a socket, and lost ones do not come back
      // (a library that leaks them): a restart frees them all. The actuators are
      // in their link-down failsafe already.
      ESP_LOGE(TAG, "no network socket left: restarting the node");
      vTaskDelay(pdMS_TO_TICKS(200));
      components::restart("no network socket left");
      for (;;) vTaskDelay(pdMS_TO_TICKS(1000));  // until it restarts (components::kRestartFallbackUs at most)
    }
    if (ok) {
      failures = 0;
      index = 0;
    } else {
      ++index;
    }
    int delay_s = kBackoffS[failures < 3 ? failures : 3];
    if (!ok) ++failures;
    g_link_watch->feed();
    for (int i = 0; i < delay_s * 10 && !g_reconnect; ++i) vTaskDelay(pdMS_TO_TICKS(100));
  }
}

std::string event_json(const char* kind, const std::string& data) {
  std::string o = "{\"t\":\"event\",\"kind\":";
  json::append_string(o, kind);
  o += ",\"ts\":";
  json::append_number(o, double(clock::unix_us()));
  o += ",\"data\":";
  o += data;
  o += '}';
  return o;
}

void queue_event(std::string* e) {
  if (!g_session || xQueueSend(g_event_q, &e, 0) != pdTRUE) delete e;
}

std::string print(cJSON* o) {
  char* s = cJSON_PrintUnformatted(o);
  std::string out = s ? s : "null";
  cJSON_free(s);
  return out;
}

std::string id_json(double id) {
  if (std::isnan(id)) return "null";
  std::string s;
  json::append_number(s, id);
  return s;
}

// The time one library call may wait: half of what is left. A send waits for
// that time twice, one after the other: for the client's lock (which the
// client's own task holds while it sends a PING, up to network_timeout_ms)
// and then for room in the socket. With half each, a frame never takes longer
// than the time left, and the message stays within its budget.
TickType_t ticks_until(int64_t deadline_us) {
  int64_t left_ms = (deadline_us - clock::mono_us()) / 2000;
  return left_ms > 0 ? std::max<TickType_t>(1, pdMS_TO_TICKS(left_ms)) : 1;
}

enum class Written { All, Nothing, Part };

// Writes `msg` as one text message in frames of at most kFrameBytes, each
// within the time left until `deadline_us` (see ticks_until). Caller holds g_mu.
Written write_message(esp_websocket_client_handle_t c, const std::string& msg, int64_t deadline_us) {
  const char* p = msg.data();
  int n = int(msg.size());
  if (n <= kFrameBytes)
    return esp_websocket_client_send_text(c, p, n, ticks_until(deadline_us)) == n ? Written::All : Written::Nothing;
  for (int off = 0; off < n;) {
    int len = std::min(kFrameBytes, n - off);
    TickType_t t = ticks_until(deadline_us);
    int r;
    if (off == 0)
      r = esp_websocket_client_send_text_partial(c, p, len, t);
    else if (off + len < n)
      r = esp_websocket_client_send_cont_msg(c, p + off, len, t);
    else  // the last frame, with FIN
      r = esp_websocket_client_send_with_opcode(c, WS_TRANSPORT_OPCODES_CONT, reinterpret_cast<const uint8_t*>(p + off),
                                                len, t);
    if (r != len) return off == 0 ? Written::Nothing : Written::Part;
    off += len;
  }
  return Written::All;
}

// Sends on connection `conn`, or on the current one if `conn` is 0. A data
// batch (`data`) is skipped while the link is slow (see kSlowSendUs).
bool send_on(uint32_t conn, const std::string& msg, bool data = false) {
  int64_t start = clock::mono_us();
  if (data && start < g_slow_until) return false;
  if (xSemaphoreTake(g_mu, data ? kDataLockWait : kLockWait) != pdTRUE) return false;
  Written w = Written::Nothing;
  if (g_client && !g_broken && (conn == 0 || conn == g_conn) && esp_websocket_client_is_connected(g_client)) {
    int64_t begin = clock::mono_us();
    w = write_message(g_client, msg, start + kSendBudgetUs);
    int64_t end = clock::mono_us();
    if (w != Written::All || end - begin > kSlowSendUs) g_slow_until = end + kSlowHoldUs;
    if (w == Written::Part) {
      g_broken = true;
      g_reconnect = true;  // the link task closes it
    }
  }
  xSemaphoreGive(g_mu);
  if (w == Written::Part)
    ESP_LOGW(TAG, "a message (%u bytes) could not be sent completely in %d s: reconnecting", unsigned(msg.size()),
             int(kSendBudgetUs / 1000000));
  else if (w == Written::Nothing)
    ESP_LOGD(TAG, "send failed (%u bytes)", unsigned(msg.size()));
  return w == Written::All;
}

void send_reply(const ReplyTo& re, const std::string& msg) {
  if (re.conn != 0 && send_on(re.conn, msg)) return;
  if (!is_current(re.conn)) ESP_LOGW(TAG, "reply dropped: the connection its command came on has closed");
}

}  // namespace

void init() {
  g_events = xEventGroupCreate();
  g_mu = xSemaphoreCreateMutex();
  g_worker_q = xQueueCreate(8, sizeof(Inbound));
  g_event_q = xQueueCreate(24, sizeof(std::string*));
}

void start(const Provisioning& p) {
  xSemaphoreTake(g_mu, portMAX_DELAY);
  g_prov = p;
  xSemaphoreGive(g_mu);
  if (p.staged) g_staged_deadline = clock::mono_us() + kStagedTimeoutUs;
  g_rx_watch = new watchdog::Watch("link_rx", kRxWatchS);
  g_link_watch = new watchdog::Watch("link", kLinkWatchS);
  xTaskCreatePinnedToCore(worker_task, "link_rx", 8192, nullptr, tasks::kPrioWorker, nullptr, tasks::kCoreNet);
  xTaskCreatePinnedToCore(link_task, "link", 4096, nullptr, tasks::kPrioLink, nullptr, tasks::kCoreNet);
}

bool connected() {
  xSemaphoreTake(g_mu, portMAX_DELAY);
  bool c = g_client && esp_websocket_client_is_connected(g_client);
  xSemaphoreGive(g_mu);
  return c;
}

bool in_session() { return g_session; }
bool adopted() { return g_adopted; }
Provisioning provisioning() {
  xSemaphoreTake(g_mu, portMAX_DELAY);
  Provisioning p = g_prov;
  xSemaphoreGive(g_mu);
  return p;
}

std::string server() {
  xSemaphoreTake(g_mu, portMAX_DELAY);
  std::string s = g_server;
  xSemaphoreGive(g_mu);
  return s;
}

bool begin_session(bool is_adopted, uint32_t conn) {
  // Under g_mu, so that it cannot interleave with closing the connection:
  // either the session begins before close_connection() takes the connection
  // away (and its end_session() ends it), or the connection is found closed.
  xSemaphoreTake(g_mu, portMAX_DELAY);
  bool current = conn != 0 && conn == g_conn;
  if (current) {
    g_adopted = is_adopted;
    g_session = true;
    actuate::link_changed(true);
    xEventGroupSetBits(g_events, kWelcomed);
  }
  xSemaphoreGive(g_mu);
  if (!current) return false;
  if (g_staged_deadline != 0) {
    g_staged_deadline = 0;
    prov::commit_staged();
  }
  status::mark_dirty();
  return true;
}

void set_adopted(bool a) {
  if (g_adopted.exchange(a) != a) status::mark_dirty();
}

bool send(const std::string& msg) { return send_on(0, msg); }
bool send_data(const std::string& msg) { return send_on(0, msg, true); }

void post_event(const char* kind, cJSON* data) {
  std::string d = data ? print(data) : "{}";
  cJSON_Delete(data);
  queue_event(new std::string(event_json(kind, d)));
}

void post_event_raw(const char* kind, const std::string& data_json) {
  queue_event(new std::string(event_json(kind, data_json)));
}

void flush_events() {
  std::string* e = nullptr;
  while (xQueueReceive(g_event_q, &e, 0) == pdTRUE) {
    esp_task_wdt_reset();  // caller (link_tx) is watched; each send may take seconds
    if (g_session) send(*e);
    delete e;
  }
}

void reply_ok(const ReplyTo& re, cJSON* result) {
  std::string r = result ? print(result) : "{}";
  cJSON_Delete(result);
  reply_ok_raw(re, r);
}

void reply_ok_raw(const ReplyTo& re, const std::string& result_json) {
  send_reply(re, "{\"t\":\"reply\",\"re\":" + id_json(re.id) + ",\"ok\":true,\"result\":" + result_json + "}");
}

void reply_error(const ReplyTo& re, const Status& s, cJSON* details) {
  cJSON* e = cJSON_CreateObject();
  cJSON_AddStringToObject(e, "code", s.code ? s.code : err::kHwError);
  cJSON_AddStringToObject(e, "msg", s.msg.c_str());
  cJSON_AddItemToObject(e, "details", details ? details : cJSON_CreateArray());
  std::string out = "{\"t\":\"reply\",\"re\":" + id_json(re.id) + ",\"ok\":false,\"error\":" + print(e) + "}";
  cJSON_Delete(e);
  send_reply(re, out);
}

void use_staged_provisioning() {
  Provisioning p;
  prov::load(&p);
  set_prov(p);
  g_staged_deadline = clock::mono_us() + kStagedTimeoutUs;
  net::reconnect(p.ssid, p.psk);
  g_reconnect = true;
}

}  // namespace wt::link
