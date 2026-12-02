// Reassembly of incoming WebSocket text messages from the client's DATA
// events. A frame larger than the client's buffer arrives as several events
// (same opcode, growing payload offset); a fragmented message is a text frame
// followed by continuation frames, the last one with FIN set.
//
// A message larger than the limit is dropped as a whole: the rest of it is
// discarded up to its final chunk and never handed on as a message of its own.
#pragma once

#include <cstddef>
#include <string>

namespace wt {

class MessageAssembler {
 public:
  enum class Result {
    Incomplete,  // nothing to hand on (yet)
    Complete,    // message() holds a whole message
    TooLarge,    // the message just went over the limit; the rest of it is discarded
  };

  explicit MessageAssembler(size_t max_bytes) : max_(max_bytes) {}

  // One DATA event. `opcode` 0x1 = text, 0x0 = continuation (others are not
  // passed in). `offset`/`len` locate the chunk within its frame of
  // `frame_len` bytes; `fin` is the frame's FIN bit (last frame of the message).
  Result feed(int opcode, const char* data, size_t len, size_t offset, size_t frame_len, bool fin) {
    if (opcode == 0x1 && offset == 0) {  // a new message starts
      buf_.clear();
      state_ = State::Collecting;
    }
    bool message_end = fin && offset + len >= frame_len;
    switch (state_) {
      case State::Idle:  // continuation without a start: not ours
        return Result::Incomplete;
      case State::Discarding:
        if (message_end) state_ = State::Idle;
        return Result::Incomplete;
      case State::Collecting:
        break;
    }
    if (buf_.size() + len > max_) {
      buf_.clear();
      buf_.shrink_to_fit();
      state_ = message_end ? State::Idle : State::Discarding;
      return Result::TooLarge;
    }
    buf_.append(data, len);
    if (!message_end) return Result::Incomplete;
    state_ = State::Idle;
    return buf_.empty() ? Result::Incomplete : Result::Complete;
  }

  // The last complete message; valid until the next feed() or reset().
  const std::string& message() const { return buf_; }

  // Forgets any partial message (a new connection starts).
  void reset() {
    buf_.clear();
    buf_.shrink_to_fit();
    state_ = State::Idle;
  }

 private:
  enum class State { Idle, Collecting, Discarding };
  size_t max_;
  std::string buf_;
  State state_ = State::Idle;
};

}  // namespace wt
