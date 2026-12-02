// Provisioning data in NVS partition "prov", namespace "prov" (written at
// first flash, survives factory reset): ssid, psk, server, token, name.
//
// wifi.set stages new values under n_ssid / n_psk / n_server with the flag
// n_pending. They are used from the next connect; they become permanent
// once the node reaches the server, and are dropped if it does not within
// 60 s (also across a reboot).
#pragma once

#include <string>

#include "status.hpp"

namespace wt {

struct Provisioning {
  std::string ssid, psk, server, token, name;
  bool staged = false;  // ssid/psk/server come from a pending wifi.set
  bool from_kconfig = false;
};

namespace prov {

constexpr const char* kDefaultServer = "10.42.0.1";

// Loads provisioning (staged values first). Returns false when there is no
// SSID, i.e. the node is not provisioned.
bool load(Provisioning* p);
Status stage(const std::string& ssid, const std::string& psk, const std::string& server);
void commit_staged();
void discard_staged();
Status erase();  // factory_reset with keep_provisioning=false

}  // namespace prov
}  // namespace wt
