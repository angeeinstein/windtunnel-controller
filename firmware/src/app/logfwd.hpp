// Forwards log lines at or above the remote level to the server as `log`
// events (rate-limited to 10 per second; the rest is counted as dropped).
// Also owns the ESP-IDF log levels: the serial console shows info and above,
// debug too while the remote level is debug, and `i2c.master` stays silent
// (the I2C drivers report their errors themselves, in plain words, without
// a line for every failed read).
#pragma once

namespace wt::logfwd {

void init();                    // installs the vprintf hook, sets the ESP-IDF log levels
bool set_level(const char* s);  // none|error|warn|info|debug
const char* level();
void flush();                   // link_tx: send queued lines

}  // namespace wt::logfwd
