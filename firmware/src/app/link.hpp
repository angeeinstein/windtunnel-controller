// The node link: one WebSocket to ws://<server>/api/nodes/ws
// (node-protocol.md). Owns discovery, reconnect with backoff, the session
// state and sending. Incoming `set` messages are handled on the WebSocket
// task; everything else goes to the command worker (commands.cpp).
#pragma once

#include <cstdint>
#include <string>

#include "cJSON.h"
#include "prov.hpp"
#include "status.hpp"

namespace wt::link {

// What a reply answers: the command's id and the connection it came on. The
// server numbers commands per connection (from 1 again after a reconnect), so
// a reply is sent only on that connection and dropped once it has closed.
struct ReplyTo {
  double id;  // NaN: the command had no usable id ("re": null)
  uint32_t conn;
};

// Queues and locks. Before sampler::init(): link_tx drains the event queue from its first
// batch on, long before the network is up (an unprovisioned node waits there for good).
void init();
void start(const Provisioning& p);

bool connected();   // WebSocket is open
bool in_session();  // `welcome` received on this connection
bool adopted();
std::string server();  // "host:port" of the current connection, "" if none
Provisioning provisioning();

// Called by the command worker when `welcome` arrives on connection `conn`.
// False (and no session) when that connection has closed meanwhile.
bool begin_session(bool adopted, uint32_t conn);
void set_adopted(bool adopted);

// Sends one text message now. Blocks while the TCP send buffer is full, at
// most about 6 s in all (then the connection is closed). False when it was
// not sent (not connected, or another sender held the link for over 1 s).
bool send(const std::string& msg);
// The same for a `data` message, which gives way instead: false at once
// while the link is slow (a send had to wait for room in the last second),
// or when another sender holds the link for over 100 ms. The skipped
// message's `seq` is then missing, which the server reads as a dropped batch.
bool send_data(const std::string& msg);

// Queues {"t":"event","kind":..,"ts":..,"data":..}; sent by the link_tx task.
// Takes ownership of `data`. Dropped when there is no session.
void post_event(const char* kind, cJSON* data);
void post_event_raw(const char* kind, const std::string& data_json);
void flush_events();  // link_tx

void reply_ok(const ReplyTo& re, cJSON* result);  // takes ownership; nullptr = {}
void reply_ok_raw(const ReplyTo& re, const std::string& result_json);
void reply_error(const ReplyTo& re, const Status& s, cJSON* details = nullptr);  // takes ownership

// wifi.set: new credentials were staged; reconnect with them now.
void use_staged_provisioning();

}  // namespace wt::link
