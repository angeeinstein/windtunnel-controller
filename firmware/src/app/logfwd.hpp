// Forwards log lines at or above the remote level to the server as `log`
// events (rate-limited to 10 per second; the rest is counted as dropped).
#pragma once

namespace wt::logfwd {

void init();                    // installs the vprintf hook
bool set_level(const char* s);  // none|error|warn|info|debug|verbose
const char* level();
void flush();                   // link_tx: send queued lines

}  // namespace wt::logfwd
