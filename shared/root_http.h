#pragma once
#include <NetworkServer.h>
#include <NetworkClient.h>
#include <lwip/sockets.h>
#include <errno.h>

// JSON only. The PC owns HTML, Wi-Fi enumeration, presentation and downloads.
// One bounded request at a time; no blocking readString()/WebServer parsing in
// the loop that schedules measurements. Mesh Wi-Fi password authenticates API.
namespace RootHttp {
NetworkServer server(80);
NetworkClient client;
String input, output;
size_t written = 0;
uint32_t connectedAt = 0;
String nextSsid,nextPassword;
bool started = false, applyWifi = false;

void close() { client.stop(); input = ""; output = ""; written = 0; }
void reply(int status, const String &body) {
  const char *reason = status == 200 ? "OK" : status == 202 ? "Accepted" : "Error";
  output = String("HTTP/1.1 ") + status + " " + reason +
      "\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: " + body.length() + "\r\n\r\n" + body;
}
void json(int status, JsonDocument &doc) { String body; serializeJson(doc, body); reply(status, body); }
void error(int status, const char *message) { JsonDocument doc; doc["error"] = message; json(status, doc); }
bool busy() {
  return timeSlicing.busy() || calibrationMode.active() || channelMigration.busy() ||
      webCommandRunning || wsCommandPending || MeshLogs::waiting();
}

void route(const String &method, const String &target, const String &body) {
  const int query = target.indexOf('?');
  const String path = query < 0 ? target : target.substring(0, query);
  JsonDocument doc;
  if (method == "GET" && path == "/api/status") {
    doc["linkStage"]=linkStage; doc["stageSeconds"]=(millis()-linkStageSince)/1000;
    doc["rootApIP"] = mesh.getAPIP().toString(); doc["stationIP"] = WiFi.localIP().toString();
    doc["apMac"] = WiFi.softAPmacAddress(); doc["meshSSID"] = MESH_PREFIX;
    doc["serverIP"] = backendHost; doc["wifiSsid"] = ROUTER_SSID;
    doc["wifiConnected"] = WiFi.status() == WL_CONNECTED && WiFi.SSID() == ROUTER_SSID;
    doc["backendConnected"] = webSocket.isConnected(); doc["busy"] = busy();
    doc["A"] = A;
    doc["n"] = n;
    doc["modelSynced"] = calibrationMode.networkSynced();
    doc["meshChannel"] = meshChannel; doc["bootId"] = MeshLogs::bootId;
    JsonArray nodes = doc["nodes"].to<JsonArray>();
    for (unsigned board = 1; board <= TEST_BOARD_COUNT; ++board) {
      JsonObject node = nodes.add<JsonObject>(); node["board"] = board;
      node["online"] = board == 1 || calibrationMode.nodeOnline(board);
    }
    json(200, doc); return;
  }
  if (method == "GET" && path == "/api/logs") {
    uint32_t after = 0;
    if (query >= 0) {
      const char *param = target.c_str() + query + 1;
      if (strncmp(param, "after=", 6) != 0 || !param[6]) {
        error(400, "Use after=<sequence>"); return;
      }
      for (const char *digit = param + 6; *digit; ++digit) {
        if (*digit < '0' || *digit > '9' || after > (UINT32_MAX - (*digit - '0')) / 10) {
          error(400, "Invalid log sequence"); return;
        }
        after = after * 10 + (*digit - '0');
      }
    }
    MeshLogs::describe(doc, after, 12); json(200, doc); return;
  }
  if (method == "GET" && path == "/api/node-logs") {
    doc["requestId"] = MeshLogs::pendingId; doc["waiting"] = MeshLogs::waiting();
    JsonArray nodes = doc["nodes"].to<JsonArray>();
    for (unsigned b = 2; b <= TEST_BOARD_COUNT; ++b) {
      auto &result = MeshLogs::results[b]; if (!result.selected) continue;
      JsonObject node = nodes.add<JsonObject>(); node["board"] = b;
      node["status"] = result.payload.length() ? "received" : MeshLogs::waiting() ? "waiting" : "unavailable";
      if (result.payload.length()) { JsonDocument logs; deserializeJson(logs, result.payload); node["logs"] = logs.as<JsonObject>(); }
    }
    json(200, doc); return;
  }
  if (method != "POST" || (path != "/api/settings" && path != "/api/node-logs")) { error(404, "Unknown API endpoint"); return; }
  if (busy()) { error(409, "Root busy; retry after measurement, calibration, migration or log fetch"); return; }
  if (deserializeJson(doc, body) || !doc.is<JsonObject>()) { error(400, "Expected a JSON object"); return; }
  if (path == "/api/node-logs") {
    if (!doc["board"].is<unsigned>()) { error(400, "Choose all (0) or a normal board"); return; }
    const unsigned board = doc["board"];
    if (board == 1 || board > TEST_BOARD_COUNT) { error(400, "Unknown normal board"); return; }
    doc.clear(); doc["requestId"] = MeshLogs::request(board); json(202, doc); return;
  }
  // Each request updates one group of settings.
  if (doc["serverIP"].is<String>() && doc.size() == 1) {
    const String ip = doc["serverIP"];
    if (!validBackendHost(ip)) { error(400, "Enter a valid IPv4 server address"); return; }
    if (!setBackendHost(ip)) { error(500, "Could not save server IP"); return; }
  } else if (doc["A"].is<double>() && doc["n"].is<double>() && doc.size() == 2) {
    const double a = doc["A"];
    const double exponent = doc["n"];
    if (!CalibrationMode::validParameters(a, exponent)) {
      error(400, "Enter A from -100 to -10 dBm and n from 0.5 to 6"); return;
    }
    if (!calibrationMode.saveManualModel(a, exponent)) {
      error(500, "Could not save A/n"); return;
    }
  } else if (doc["wifiSsid"].is<String>() && doc["wifiPassword"].is<String>() && doc.size() == 2) {
    const String ssid = doc["wifiSsid"], password = doc["wifiPassword"];
    if (ssid == MESH_PREFIX) { error(400, "Choose a router/hotspot, not the mesh SSID"); return; }
    const bool hexKey = password.length() == 64 && strspn(password.c_str(), "0123456789abcdefABCDEF") == 64;
    if (!ssid.length() || ssid.length() > 32 || strlen(ssid.c_str()) != ssid.length() ||
        strlen(password.c_str()) != password.length() ||
        (password.length() && !hexKey && (password.length() < 8 || password.length() > 63))) {
      error(400, "SSID: 1..32 bytes; password: empty for open Wi-Fi, 8..63 bytes or 64 hex digits"); return;
    }
    Preferences prefs;
    if (!prefs.begin("network", false)) { error(500, "Cannot open Wi-Fi storage"); return; }
    String saved; serializeJson(doc, saved);
    const size_t bytes = prefs.putString("router", saved); prefs.end();
    if (!bytes) { error(500, "Could not save Wi-Fi settings"); return; }
    nextSsid=ssid; nextPassword=password; applyWifi=true;
  } else { error(400, "Send serverIP, wifiSsid and wifiPassword, or numeric A and n"); return; }
  doc.clear(); doc["saved"] = true; json(200, doc);
}

void loadWifi() {
  Preferences prefs;
  if (!prefs.begin("network", true)) return;
  const String saved = prefs.getString("router", ""); prefs.end();
  JsonDocument doc;
  if (saved.length() && !deserializeJson(doc, saved) && doc["wifiSsid"].is<String>() && doc["wifiPassword"].is<String>()) {
    ROUTER_SSID = doc["wifiSsid"].as<String>(); ROUTER_PASSWORD = doc["wifiPassword"].as<String>();
  }
}
void service() {
  // Close any half-read request on a radio-critical transition. All parser
  // state belongs to loop(); nothing here runs from Wi-Fi/mesh callbacks.
  if (!meshStarted || timeSlicing.timingCritical()) {
    if (started) { close(); server.end(); started = false; }
    return;
  }
  if (!started) { server.begin(); started = true; }
  if (applyWifi && !timeSlicing.busy() && !calibrationMode.active() &&
      !channelMigration.busy() && !webCommandRunning && !wsCommandPending &&
      (!client || millis() - connectedAt > 2500)) {
    applyWifi = false;
    webSocket.disconnect();
    WiFi.disconnect(false, false);
    ROUTER_SSID=nextSsid; ROUTER_PASSWORD=nextPassword; nextPassword="";
    readProfile(); backendHost=""; loadBackendHost();
    if (validBackendHost(cachedHost)) backendHost=cachedHost;
  else if (!validBackendHost(backendHost) && validBackendHost(lastVerifiedHost)) backendHost=lastVerifiedHost;
    beginBackendConnection();
    channelMigration.routerSettingsChanged();
    deviceLog("[WIFI] Saved router settings; reconnecting (mesh credentials unchanged)");
  }
  if (!client) {
    close(); client = server.accept();
    if (!client) return;
    client.setTimeout(1); connectedAt = millis(); input.reserve(1024);
  }
  if (millis() - connectedAt > 2500) { close(); return; }
  if (output.length()) {
    const size_t left = output.length() - written;
    // NetworkClient inherits Print::availableForWrite() == 0 in core 3.3.12,
    // and its write() can retry/select for seconds. Use one nonblocking send.
    const int sent = ::send(client.fd(), output.c_str() + written, std::min(size_t(384), left), MSG_DONTWAIT);
    if (sent > 0) written += sent;
    else if (sent < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) { close(); return; }
    if (written == output.length()) close();
    return;
  }
  unsigned budget = 256;
  while (budget-- && client.available()) {
    input += char(client.read());
    if (input.length() > 1024) { error(413, "Request too large"); return; }
  }
  const int end = input.indexOf("\r\n\r\n"); if (end < 0) return;
  String headers = input.substring(0, end); headers.toLowerCase();
  if (headers.indexOf("\r\ntransfer-encoding:") >= 0) { error(400, "Chunked requests unsupported"); return; }
  const int lengthAt = headers.indexOf("\r\ncontent-length:");
  const int length = lengthAt < 0 ? 0 : headers.substring(lengthAt + 17).toInt();
  if (length < 0 || length > 512) { error(413, "Request body too large"); return; }
  if (input.length() < size_t(end + 4 + length)) return;
  // Exact header value prevents a browser cross-origin form from changing
  // configuration; no CORS headers are exposed by this private API.
  const int keyAt = headers.indexOf("\r\nx-root-key:");
  if (keyAt < 0) { error(401, "Mesh password required"); return; }
  String key = input.substring(keyAt + 13, input.indexOf("\r\n", keyAt + 2)); key.trim();
  if (key != MESH_PASSWORD) { error(401, "Incorrect mesh password"); return; }
  const int first = input.indexOf(' '), second = input.indexOf(' ', first + 1);
  if (first < 0 || second < 0) { error(400, "Invalid request"); return; }
  route(input.substring(0, first), input.substring(first + 1, second), input.substring(end + 4, end + 4 + length));
}
}
