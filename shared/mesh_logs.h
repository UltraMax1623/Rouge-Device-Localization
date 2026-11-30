#pragma once

// Included after the mesh/controller globals. Only requested nodes transmit;
// callbacks queue work and loop sends it outside measurement/calibration phases.
namespace MeshLogs {
constexpr unsigned snapshotLines = 12;
uint32_t bootId = 0, pendingId = 0;
#if ROOT_FIRMWARE
uint32_t requestedAt = 0, lastSend = 0;
unsigned nextBoard = 2;
struct Result { String payload; uint32_t peer = 0; bool selected = false; };
Result results[TEST_BOARD_COUNT + 1];
#else
uint32_t replyTo = 0;
#endif

void describe(JsonDocument &doc, uint32_t after = 0, unsigned limit = snapshotLines) {
  doc["board"] = BOARD_NUMBER;
  doc["bootId"] = bootId;
  doc["latest"] = NodeLogHistory::history.latest();
  doc["oldest"] = NodeLogHistory::history.oldest();
  JsonArray lines = doc["lines"].to<JsonArray>();
  if (after >= NodeLogHistory::history.latest()) {
    doc["next"] = after;
    return;
  }
  uint32_t start = after + 1;
  if (start < NodeLogHistory::history.oldest()) start = NodeLogHistory::history.oldest();
  for (uint32_t seq = start; seq <= NodeLogHistory::history.latest() && lines.size() < limit; ++seq) {
    const auto *entry = NodeLogHistory::history.get(seq);
    if (!entry) continue;
    JsonObject line = lines.add<JsonObject>();
    line["sequence"] = seq; line["uptimeMs"] = entry->uptime; line["message"] = entry->message;
  }
  doc["next"] = lines.size() ? lines[lines.size() - 1]["sequence"].as<uint32_t>() : after;
}

bool handle(JsonDocument &doc, uint32_t from) {
  if (!doc["requestId"].is<uint32_t>() || !doc["requestId"].as<uint32_t>()) return false;
#if ROOT_FIRMWARE
  unsigned board = doc["board"] | 0u;
  if (strcmp(doc["Action"] | "", "reply") || doc["requestId"].as<uint32_t>() != pendingId ||
      board < 2 || board > TEST_BOARD_COUNT || !results[board].selected ||
      from != results[board].peer || !doc["lines"].is<JsonArray>() ||
      doc["lines"].size() > snapshotLines) return false;
  // Keep only log fields, never arbitrary incoming mesh payloads.
  JsonDocument clean;
  clean["board"] = board; clean["bootId"] = doc["bootId"];
  clean["oldest"] = doc["oldest"]; clean["latest"] = doc["latest"];
  JsonArray lines = clean["lines"].to<JsonArray>();
  for (JsonObjectConst row : doc["lines"].as<JsonArrayConst>()) {
    if (!row["message"].is<const char *>() || strlen(row["message"]) >= NodeLogHistory::lineSize) return false;
    JsonObject line = lines.add<JsonObject>();
    line["sequence"] = row["sequence"]; line["uptimeMs"] = row["uptimeMs"]; line["message"] = row["message"];
  }
  results[board].payload = "";
  serializeJson(clean, results[board].payload);
#else
  if (from != timeSlicing.rootNodeId() || strcmp(doc["Action"] | "", "fetch")) return false;
  pendingId = doc["requestId"]; replyTo = from;
#endif
  return true;
}

#if ROOT_FIRMWARE
bool waiting() {
  if (!pendingId || millis() - requestedAt >= 20000) return false;
  for (unsigned b = 2; b <= TEST_BOARD_COUNT; ++b)
    if (results[b].selected && !results[b].payload.length()) return true;
  return false;
}
uint32_t request(unsigned board) {
  pendingId = esp_random(); if (!pendingId) pendingId = 1;
  requestedAt = millis(); lastSend = requestedAt - 300; nextBoard = 2;
  for (unsigned b = 2; b <= TEST_BOARD_COUNT; ++b) {
    results[b] = {};
    results[b].selected = board == 0 || board == b;
  }
  return pendingId;
}
#endif

void service() {
  if (!meshStarted || timeSlicing.busy() || calibrationMode.active() || channelMigration.busy()) return;
#if ROOT_FIRMWARE
  if (!waiting() || millis() - lastSend < 300) return;
  lastSend = millis();
  const unsigned board = nextBoard;
  nextBoard = board >= TEST_BOARD_COUNT ? 2 : board + 1;
  auto &result = results[board];
  if (!result.selected || result.payload.length()) return;
  result.peer = calibrationMode.connectedNodeId(board);
  if (!result.peer) return;
  JsonDocument doc;
  doc["Mode"] = "logs"; doc["Action"] = "fetch"; doc["requestId"] = pendingId;
  String payload; serializeJson(doc, payload); mesh.sendSingle(result.peer, payload);
#else
  if (!pendingId) return;
  JsonDocument doc;
  const uint32_t latest = NodeLogHistory::history.latest();
  describe(doc, latest > snapshotLines ? latest - snapshotLines : 0);
  doc["Mode"] = "logs"; doc["Action"] = "reply"; doc["requestId"] = pendingId;
  String payload; serializeJson(doc, payload);
  if (mesh.sendSingle(replyTo, payload)) pendingId = 0;
#endif
}
}
