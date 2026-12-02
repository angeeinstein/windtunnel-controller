// WiFi station with automatic reconnect, plus mDNS.
#pragma once

#include <string>

#include "freertos/FreeRTOS.h"
#include "prov.hpp"

namespace wt::net {

void start(const Provisioning& p);
bool up();                       // associated and has an IP address
bool wait_up(TickType_t timeout);
std::string ip();
std::string gateway();           // DHCP gateway, "" when unknown
int rssi();                      // dBm, 0 when not associated
// Switches to other credentials (wifi.set and its revert).
void reconnect(const std::string& ssid, const std::string& psk);
// Resolves "<host>.local" via mDNS. `host` is given without ".local".
bool resolve_mdns(const char* host, std::string* ip, uint32_t timeout_ms);

}  // namespace wt::net
