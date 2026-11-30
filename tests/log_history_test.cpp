#include <cassert>
#include <cstring>
#include <string>
#include "../shared/log_history.h"
int main() {
  NodeLogHistory::History logs;
  assert(logs.latest() == 0 && !logs.get(0) && !logs.get(1));
  for (unsigned n = 1; n <= 100; ++n) logs.append(n * 100, std::to_string(n).c_str());
  assert(logs.latest() == 100 && logs.oldest() == 53);
  assert(!logs.get(52) && !logs.get(101));
  for (unsigned n = 53; n <= 100; ++n) {
    const auto *line = logs.get(n);
    assert(line && line->sequence == n && line->uptime == n * 100);
    assert(std::string(line->message) == std::to_string(n));
  }
  logs.append(10100, std::string(300, 'x').c_str());
  assert(strlen(logs.get(101)->message) == NodeLogHistory::lineSize - 1);
  assert(!logs.get(53) && logs.get(54));
  puts("Log history bounds, cursors, overwrite and truncation passed");
}
