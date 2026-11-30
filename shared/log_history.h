#pragma once
#include <stdint.h>
#include <stddef.h>
#include <stdio.h>

// Independent of the UART queue: slow/disconnected serial monitors cannot
// consume the history used by the wireless log viewer. RAM only, oldest first.
namespace NodeLogHistory {
constexpr size_t capacity = 48, lineSize = 160;
struct Entry { uint32_t sequence = 0, uptime = 0; char message[lineSize] = {}; };
class History {
 public:
  void append(uint32_t uptime, const char *message) {
    Entry &entry = entries_[next_ % capacity];
    entry.sequence = ++next_;
    entry.uptime = uptime;
    snprintf(entry.message, lineSize, "%s", message);
  }
  uint32_t latest() const { return next_; }
  uint32_t oldest() const { return next_ > capacity ? next_ - capacity + 1 : 1; }
  const Entry *get(uint32_t sequence) const {
    return sequence && sequence >= oldest() && sequence <= next_
        ? &entries_[(sequence - 1) % capacity] : nullptr;
  }
 private:
  Entry entries_[capacity]{};
  uint32_t next_ = 0;
};
static History history;
}
