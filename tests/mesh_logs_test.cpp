#include <ArduinoJson.h>
#include <string>
#include <cstring>
#include <cassert>
#include <cstdio>
#include <vector>
#include "../shared/log_history.h"
#define BOARD_NUMBER 3
#define TEST_BOARD_COUNT 4
class String : public std::string {
 public:
  using std::string::string;
  size_t write(uint8_t byte) { push_back(char(byte)); return 1; }
  size_t write(const uint8_t *bytes, size_t size) { append(reinterpret_cast<const char *>(bytes), size); return size; }
};
uint32_t ticks = 1000;
uint32_t millis() { return ticks; }
uint32_t esp_random() { static uint32_t value = 100; return ++value; }
bool meshStarted = true;
struct Controller { bool running = false; bool busy() const { return running; } uint32_t rootNodeId() const { return 1; } } timeSlicing;
struct Calibration { bool running = false; bool active() const { return running; } uint32_t connectedNodeId(unsigned b) const { return b * 100; } } calibrationMode;
struct Migration { bool running = false; bool busy() const { return running; } } channelMigration;
struct Mesh {
  unsigned sends = 0; uint32_t peer = 0; bool succeeds = true; std::string payload;
  bool sendSingle(uint32_t p, const String &s) { ++sends; peer = p; payload = s; return succeeds; }
} mesh;
#include "../shared/mesh_logs.h"
int main() {
  MeshLogs::bootId = 99;
  for (unsigned n = 1; n <= 60; ++n) NodeLogHistory::history.append(n * 10, std::to_string(n).c_str());
#if ROOT_FIRMWARE
  const auto id = MeshLogs::request(3);
  assert(MeshLogs::waiting());
  timeSlicing.running = true; MeshLogs::service(); assert(!mesh.sends);
  timeSlicing.running = false;
  for (unsigned i = 0; i < 4 && !mesh.sends; ++i) { ticks += 301; MeshLogs::service(); }
  assert(mesh.sends == 1 && mesh.peer == 300);
  JsonDocument reply; reply["Action"] = "reply"; reply["requestId"] = id; reply["board"] = 3;
  reply["bootId"] = 77; JsonObject row = reply["lines"].to<JsonArray>().add<JsonObject>();
  row["sequence"] = 1; row["uptimeMs"] = 42; row["message"] = "node log";
  assert(!MeshLogs::handle(reply, 200));
  reply["requestId"] = id + 1; assert(!MeshLogs::handle(reply, 300));
  reply["requestId"] = id; assert(MeshLogs::handle(reply, 300));
  assert(!MeshLogs::waiting() && MeshLogs::results[3].payload.length());
  assert(!MeshLogs::results[2].payload.length());
  MeshLogs::request(0); assert(MeshLogs::waiting()); ticks += 20001; assert(!MeshLogs::waiting());
  JsonDocument logs; MeshLogs::describe(logs, 0, 12);
  assert(logs["oldest"].as<unsigned>() == 13 && logs["next"].as<unsigned>() == 24 && logs["lines"].size() == 12);
#else
  JsonDocument request; request["Action"] = "fetch"; request["requestId"] = 456;
  assert(!MeshLogs::handle(request, 2)); assert(!MeshLogs::pendingId);
  assert(MeshLogs::handle(request, 1)); assert(MeshLogs::pendingId == 456);
  channelMigration.running = true; MeshLogs::service(); assert(!mesh.sends);
  channelMigration.running = false; timeSlicing.running = true; MeshLogs::service(); assert(!mesh.sends);
  timeSlicing.running = false; mesh.succeeds = false; MeshLogs::service(); assert(MeshLogs::pendingId == 456);
  mesh.succeeds = true; MeshLogs::service(); assert(!MeshLogs::pendingId && mesh.peer == 1);
  JsonDocument reply; assert(!deserializeJson(reply, mesh.payload));
  assert(reply["requestId"].as<unsigned>() == 456 && reply["bootId"].as<unsigned>() == 99 && reply["board"].as<unsigned>() == 3);
  assert(reply["lines"].size() == 12 && reply["lines"][0]["sequence"].as<unsigned>() == 49 && reply["lines"][11]["sequence"].as<unsigned>() == 60);
#endif
  puts("On-demand mesh logs: timing gates, bounded snapshots and request/source checks passed");
}
