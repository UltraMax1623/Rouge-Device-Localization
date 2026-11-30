#pragma once
#include "firmware_log.h"

// imports
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include <WiFi.h>
#include "esp_wifi.h"
#include "esp_mac.h"
#include "painlessMesh.h"
#include <ArduinoJson.h>
#include <Preferences.h>
#include <WiFiUdp.h>
#include <array>
#include <vector>
#include <utility>
#include "connection_debug.h"
#include "../root_node/time_slicing.h"
#include "mode_indicator.h"
#include "serial_commands.h"

// Defines

#define MESH_PREFIX "MeshNetwork"
#define MESH_PASSWORD "pavansqaured"
#define MESH_PORT 5555

// global const
//  Fallbacks only: setup loads saved calibration; an opt + save replaces the
//  active globals and distributes/persists the model across the mesh.
double A = -60.0;
double n = 2.0;
#if ROOT_FIRMWARE
uint8_t AP_self_mac[6] = {0x54, 0x44, 0x33, 0x22, 0x11, 0x01};
#else
// Filled from the factory interface identity; no custom AP address on nodes.
uint8_t AP_self_mac[6] = {};
#endif
uint8_t station_self_mac[6] = {0x44, 0x33, 0x22, 0x11, 0x00, BOARD_NUMBER};
const uint8_t root_AP_mac[6] = {0x54, 0x44, 0x33, 0x22, 0x11, 0x01};
bool meshStarted = false;
Scheduler userScheduler;
MeasurementMesh mesh;
using MacAddress = std::array<uint8_t, 6>;
std::vector<MacAddress> macList;
String currentMode = "mesh";
uint8_t meshChannel = TimeSliceProtocol::CHANNEL;

#if ROOT_FIRMWARE
bool backendServiceAllowed();
bool backendCommandBusy();
#include "coordinate_engine.h"
#if CONNECTION_DEBUG
volatile uint8_t lastWifiDisconnectReason = 0;
volatile uint32_t wifiDisconnectCount = 0;

void connectionWifiEvent(WiFiEvent_t event, WiFiEventInfo_t info)
{
  if (event == ARDUINO_EVENT_WIFI_STA_DISCONNECTED) {
    lastWifiDisconnectReason = info.wifi_sta_disconnected.reason;
    ++wifiDisconnectCount;
  }
}
#endif
String ROUTER_SSID, ROUTER_PASSWORD;
const char *BACKEND_HOST = "";
const uint16_t BACKEND_PORT = 3000;

WebSocketsClient webSocket;
String backendHost = BACKEND_HOST;
void deviceLog(const char *text);
void deviceLogf(const char *format, ...);

bool validBackendHost(const String &host)
{
  IPAddress ip;
  if (!ip.fromString(host) || ip[0] == 0 || ip[0] == 127 || ip[0] >= 224 ||
      (ip[0] == 169 && ip[1] == 254))
    return false;
  return true;
}

// Cache verified endpoints separately from the operator's fallback address.
String profileKey() {
  uint32_t hash=2166136261u;
  for (unsigned i=0;i<ROUTER_SSID.length();++i) hash=(hash^uint8_t(ROUTER_SSID[i]))*16777619u;
  return String(hash,HEX);
}
String cachedHost;
String lastVerifiedHost;
uint8_t cachedChannel=0;
uint8_t storedRouterChannel() { return cachedChannel; }
void readProfile() {
  cachedHost=""; cachedChannel=0;
  Preferences prefs;
  if (!prefs.begin("links",true)) return;
  lastVerifiedHost=prefs.getString("lastHost","");
  JsonDocument profile;
  if (deserializeJson(profile,prefs.getString(profileKey().c_str(),"")) ||
      profile["ssid"].as<String>()!=ROUTER_SSID) return;
  cachedHost=profile["host"] | ""; cachedChannel=profile["channel"] | 0;
}
void rememberLink(bool dashboard) {
  const uint8_t channel=WiFi.channel();
  if (WiFi.SSID()!=ROUTER_SSID || !channel || channel>13) return;
  if (cachedChannel==channel && (!dashboard || (cachedHost==backendHost && lastVerifiedHost==backendHost))) return;
  JsonDocument profile;
  profile["ssid"]=ROUTER_SSID; profile["channel"]=channel;
  profile["host"]=dashboard ? backendHost : cachedHost;
  String data; serializeJson(profile,data);
  Preferences prefs;
  if (prefs.begin("links",false) && prefs.putString(profileKey().c_str(),data)) {
    cachedChannel=channel;
    if (dashboard) {
      cachedHost=backendHost;
      if (lastVerifiedHost!=backendHost && prefs.putString("lastHost",backendHost))
        lastVerifiedHost=backendHost;
    }
  }
}
WiFiUDP discovery;
uint32_t discoveryAt=0, discoveryToken=0;
uint32_t reconnectIntervalMs=1000;
bool discoveryListening=false;
void resetDiscovery() {
  discovery.stop(); discoveryListening=false; discoveryToken=0; discoveryAt=millis();
}
void beginBackendConnection()
{
  resetDiscovery();
  reconnectIntervalMs=1000;
  webSocket.setReconnectInterval(reconnectIntervalMs);
  if (!validBackendHost(backendHost)) return;
  webSocket.begin(backendHost.c_str(), BACKEND_PORT, "/ws?role=device");
  deviceLogf("[WS] Connecting to backend %s:%u", backendHost.c_str(), BACKEND_PORT);
}

void loadBackendHost()
{
  Preferences prefs;
  if (!prefs.begin("backend", true))
  {
    deviceLog("[WS] Could not read saved server IP; using firmware default");
    return;
  }
  const String saved = prefs.getString("host", "");
  prefs.end();
  if (saved.length() && validBackendHost(saved)) {
    backendHost = saved;
    deviceLogf("[WS] Loaded server IP from saved settings: %s", backendHost.c_str());
  }
  else if (saved.length()) deviceLog("[WS] Invalid saved server IP; using firmware default");
  else deviceLog("[WS] No saved server IP; using firmware default");
}

bool setBackendHost(const String &host)
{
  if (!validBackendHost(host))
  {
    deviceLog("[ERROR] Use: serverIP <valid IPv4 address>, for example serverIP 10.31.252.100");
    return false;
  }
  Preferences prefs;
  if (!prefs.begin("backend", false))
  {
    deviceLog("[ERROR] Could not open server IP storage; address unchanged");
    return false;
  }
  const size_t saved = prefs.putString("host", host);
  prefs.end();
  if (!saved)
  {
    deviceLog("[ERROR] Could not save server IP; address unchanged");
    return false;
  }
  backendHost = host;
  Serial.printf("IP: %s\n", backendHost.c_str());
  webSocket.disconnect();
  beginBackendConnection();
  deviceLogf("[WS] Server IP saved: %s (persists after reboot)", backendHost.c_str());
  return true;
}

String uiNodeState[16];
bool uiNodeStatePending[16] = {};
bool uiSnapshotPending = false;
bool uiChannelPending = true;

bool webCommandRunning = false;
String activeCommandId;
String activeCommandName = "conf";
String pendingCommandName;
JsonDocument pendingCommandParams;
String pendingControlId, pendingControlAction, lastControlId;
String webSnapshot;
bool webCancelled = false;
Coordinates::Result lastNodeCoordinates;
bool lastLayoutMeasured = false;
float layoutDistances[TEST_BOARD_COUNT][TEST_BOARD_COUNT] = {};
uint32_t lastCoordinateRound = 0;
uint32_t layoutRevision = 0;
uint32_t layoutBootId = 0;
bool uiLayoutPending = true;
std::array<uint8_t,6> webSniffTarget{};
String pendingCommandId;
#include "command_events.h"
CommandEvents commandEvents;
void queueDeviceLog(const char *text);

void commandEnvelope(JsonDocument &event, const String &id, const char *phase)
{
  event["type"] = "command_event";
  event["commandId"] = id;
  event["command"] = activeCommandName;
  event["phase"] = phase;
}

void queueCommandEvent(JsonDocument &event)
{
#if FIRMWARE_DEBUG
  const char *phase = event["phase"] | "";
  if (strcmp(phase, "start") == 0 || strcmp(phase, "end") == 0 || strcmp(phase, "error") == 0) {
    const char *code = event["code"] | "";
    FW_LOG("[COMMAND] %s %s %s %s", event["command"] | "", phase,
           event["status"] | code, event["message"] | "");
  }
#endif
  // A new command reserves enough room for every configured result and end.
  if (!commandEvents.push(event)) queueDeviceLog("[ERROR] Command event storage full");
}

void rejectCommand(const String &id, const char *code, const char *message)
{
  JsonDocument error;
  commandEnvelope(error, id, "error");
  error["code"] = code;
  error["message"] = message;
  queueCommandEvent(error);
  JsonDocument end;
  commandEnvelope(end, id, "end");
  end["status"] = "failed";
  queueCommandEvent(end);
}

void publishNodeState(uint8_t board, const char *status)
{
  if (board >= 16)
    return;

  char nodeId[4];
  snprintf(nodeId, sizeof(nodeId), "%02u", static_cast<unsigned>(board));

  JsonDocument message;
  message["type"] = "node_status";
  message["nodeId"] = nodeId;
  message["status"] = status;

  serializeJson(message, uiNodeState[board]);

  // Never send from a callback or command path. The guarded backend service
  // will transmit the latest state once measurement timing permits it.
  uiNodeStatePending[board] = true;
}

constexpr uint8_t UI_LOG_QUEUE_SIZE = 20;
constexpr size_t UI_LOG_MESSAGE_LENGTH = 160;

char uiLogQueue[UI_LOG_QUEUE_SIZE][UI_LOG_MESSAGE_LENGTH];
uint8_t uiLogHead = 0;
uint8_t uiLogCount = 0;

void queueDeviceLog(const char *text)
{
  if (!text)
    return;

  // If full, discard the oldest entry so new errors can still be queued.
  if (uiLogCount == UI_LOG_QUEUE_SIZE)
  {
    uiLogHead = (uiLogHead + 1) % UI_LOG_QUEUE_SIZE;
    --uiLogCount;
  }

  uint8_t tail = (uiLogHead + uiLogCount) % UI_LOG_QUEUE_SIZE;
  strncpy(uiLogQueue[tail], text, UI_LOG_MESSAGE_LENGTH - 1);
  uiLogQueue[tail][UI_LOG_MESSAGE_LENGTH - 1] = '\0';
  ++uiLogCount;
}

void deviceLog(const char *text)
{
  FW_LOG(text);
#if !FIRMWARE_DEBUG
  if (strncmp(text, "[CHANNEL]", 9) == 0 || strncmp(text, "[WS]", 4) == 0 ||
      strncmp(text, "[WIFI]", 6) == 0 || strncmp(text, "[MESH]", 6) == 0 ||
      strncmp(text, "[TIMING]", 8) == 0) connectionTrace(text);
#endif
  queueDeviceLog(text);
}

void deviceLogf(const char *format, ...)
{
  char line[UI_LOG_MESSAGE_LENGTH];

  va_list args;
  va_start(args, format);
  vsnprintf(line, sizeof(line), format, args);
  va_end(args);

  // Remove trailing newline characters so the webpage displays one clean line.
  size_t length = strlen(line);
  while (length > 0 && (line[length - 1] == '\n' || line[length - 1] == '\r'))
  {
    line[--length] = '\0';
  }

  FW_LOG(line);
#if !FIRMWARE_DEBUG
  if (strncmp(line, "[CHANNEL]", 9) == 0 || strncmp(line, "[WS]", 4) == 0 ||
      strncmp(line, "[WIFI]", 6) == 0 || strncmp(line, "[MESH]", 6) == 0 ||
      strncmp(line, "[TIMING]", 8) == 0) connectionTrace(line);
#endif
  queueDeviceLog(line);
}

void flushDeviceLogQueue()
{
  if (!backendServiceAllowed() || !webSocket.isConnected())
    return;

  // One frame per service call; a frame count is not a network time bound.
  for (uint8_t sent = 0; sent < 1 && uiLogCount > 0; ++sent)
  {
    JsonDocument message;
    message["type"] = "log";
    message["source"] = "ESP32";
    message["message"] = uiLogQueue[uiLogHead];

    String payload;
    serializeJson(message, payload);

    if (!webSocket.sendTXT(payload))
      return;

    uiLogHead = (uiLogHead + 1) % UI_LOG_QUEUE_SIZE;
    --uiLogCount;
  }
}

bool wsCommandPending = false;

void sendCommandState()
{
  JsonDocument state;
  state["type"] = "command_state";
  state["commandId"] = wsCommandPending ? pendingCommandId : activeCommandId;
  state["command"] = wsCommandPending ? pendingCommandName : activeCommandName;
  state["pendingEvents"] = commandEvents.available();
  commandEvents.describePending(state);
  String payload;
  serializeJson(state, payload);
  webSocket.sendTXT(payload);
}

void webSocketEvent(WStype_t type, uint8_t *payload, size_t length)
{
  switch (type)
  {
  case WStype_CONNECTED:
    reconnectIntervalMs=1000;
    webSocket.setReconnectInterval(reconnectIntervalMs);
    sendCommandState();
    uiSnapshotPending = true;
    uiChannelPending = true;
    uiLayoutPending = true;
    deviceLog("[WS] Connected to backend");
    break;

  case WStype_DISCONNECTED:
    if (reconnectIntervalMs<8000) reconnectIntervalMs*=2;
    webSocket.setReconnectInterval(reconnectIntervalMs);
    deviceLog("[WS] Disconnected from backend");
    break;

  case WStype_TEXT:
    {
      JsonDocument request;
      if (deserializeJson(request, payload, length)) break;
      if (strcmp(request["type"] | "", "state_ack")==0) { rememberLink(true); break; }
      if (strcmp(request["type"] | "", "command_state_request") == 0) {
        sendCommandState();
        break;
      }
      if (strcmp(request["type"] | "", "event_ack") == 0) {
        commandEvents.acknowledge(request);
        break;
      }
      if (strcmp(request["type"] | "", "command_control") == 0) {
        if (request["commandId"].as<String>() == activeCommandId && request["controlId"].is<String>() && !pendingControlId.length()) {
          pendingControlId=request["controlId"].as<String>();
          pendingControlAction=request["action"].as<String>();
        }
        break;
      }
      if (
          strcmp(request["type"] | "", "command") != 0 ||
          !request["commandId"].is<String>() || wsCommandPending) break;
      const String id = request["commandId"].as<String>();
      if (id.isEmpty() || id.length() > 63) break;
      pendingCommandId = id;
      pendingCommandName = request["command"].as<String>();
      pendingCommandParams.clear();
      pendingCommandParams.set(request["params"].as<JsonObjectConst>());
      wsCommandPending = true;
    }
    break;

  case WStype_ERROR:
    deviceLog("[WS] Error");
    break;

  default:
    break;
  }
}
#else
#if NORMAL_CHANNEL_DEBUG && !FIRMWARE_DEBUG
inline void deviceLog(const char *text) {
  if (strncmp(text, "[CHANNEL]", 9) == 0) connectionTrace(text);
}
inline void deviceLogf(const char *format, ...) {
  if (strncmp(format, "[CHANNEL]", 9) != 0) return;
  char line[160];
  va_list args;
  va_start(args, format);
  vsnprintf(line, sizeof(line), format, args);
  va_end(args);
  connectionTrace(line);
}
#else
#define deviceLog(text) FW_LOG(text)
#define deviceLogf(...) FW_LOG(__VA_ARGS__)
#endif
#endif

// funtions
bool node_mssg_parser(const String &message, uint32_t from);
void receivedCallback(uint32_t from, String &message);
void newConnectionCallback(uint32_t nodeId);
void changedConnectionCallback();
void nodeTimeAdjustedCallback(int32_t offset);
bool configureSelfMacs();
bool restartMesh();
void stopMeshForMeasurement();
void runTimeSlicing(bool armOnly = false);

TimeSlicingController timeSlicing(mesh, AP_self_mac, station_self_mac,
                                  root_AP_mac, meshStarted, currentMode, meshChannel,
                                  stopMeshForMeasurement, restartMesh);
// One-based JSON keys follow macList order. Counts remain zero-based in C++.
JsonDocument &slotRSSI = timeSlicing.slotRSSI;
std::vector<uint32_t> &slotPacketCounts = timeSlicing.slotPacketCounts;
JsonDocument &roundReports = timeSlicing.reports;
JsonDocument &macDistances = timeSlicing.distances;
JsonDocument &roundDistanceReports = timeSlicing.distanceReports;
uint32_t &distanceReportRoundId = timeSlicing.distanceRoundId;
JsonDocument &sniffReports = timeSlicing.sniffReports;
JsonDocument &sniffCycleReports = timeSlicing.sniffCycleReports;
JsonDocument &channelDiscoveryReports = timeSlicing.channelDiscoveryReports;
uint8_t &true_channel = timeSlicing.discoveredChannel;

#include "calibration_mode.h"
CalibrationMode calibrationMode;
#include "mesh_channel_migration.h"
MeshChannelMigration channelMigration;
#include "mesh_logs.h"

constexpr uint32_t IDENTIFY_BLINK_MS = 2000;
uint32_t identifyBlinkId = 0, identifyBlinkStarted = 0;

bool boardIdentificationBlinking()
{
  return identifyBlinkId && millis() - identifyBlinkStarted < IDENTIFY_BLINK_MS;
}

void beginBoardIdentification(uint32_t id)
{
  identifyBlinkId = id;
  identifyBlinkStarted = millis();
}

void sendBoardIdentification(uint32_t peer, const char *action, unsigned board, uint32_t id)
{
  JsonDocument doc;
  doc["Mode"] = "identify";
  doc["Action"] = action;
  doc["Board"] = board;
  doc["Id"] = id;
  String payload;
  serializeJson(doc, payload);
  mesh.sendSingle(peer, payload);
}

#if (ROOT_FIRMWARE || NORMAL_CHANNEL_DEBUG) && CONNECTION_DEBUG
bool connectionDebugAllowed() { return !timeSlicing.timingCritical(); }
#endif
#if ROOT_FIRMWARE
bool backendCommandBusy() { return timeSlicing.busy() || calibrationMode.active() || channelMigration.busy(); }

void printConnectionStatus()
{
#if CONNECTION_DEBUG
  static uint32_t lastPrintMs = 0;
  if (!connectionDebugAllowed() || millis() - lastPrintMs < 5000) return;
  lastPrintMs = millis();
  const int status = WiFi.status();
  const bool router = status == WL_CONNECTED && WiFi.SSID() == ROUTER_SSID;
  const char *gate = timeSlicing.busy() ? "measurement/report cycle" :
      calibrationMode.active() ? "calibration" : channelMigration.busy() ? "channel migration/scan" :
      !meshStarted ? "mesh stopped" : !router ? "not associated with hotspot" :
      WiFi.localIP() == IPAddress(0,0,0,0) ? "waiting for DHCP" :
      WiFi.channel() != meshChannel ? "radio/mesh channel mismatch" : "backend enabled";
  deviceLogf("[%lu ms] [NET] %s; mesh=%u router=%u radio=%u peers=%u/%u A/n_synced=%u migration=%s failures=%u retry_in=%lu ms\n",
      millis(), gate, meshChannel, channelMigration.routerChannel(), WiFi.channel(),
      unsigned(meshStarted ? mesh.getNodeList().size() : 0), TEST_BOARD_COUNT - 1,
      calibrationMode.networkSynced(), channelMigration.debugPhase(),
      channelMigration.debugFailures(), channelMigration.debugRetryMs());
  deviceLogf("[NET] wifi_status=%d SSID='%s' BSSID=%s IP=%s mask=%s gateway=%s RSSI=%d disconnects=%lu last_reason=%u\n",
      status, WiFi.SSID().c_str(), WiFi.BSSIDstr().c_str(), WiFi.localIP().toString().c_str(),
      WiFi.subnetMask().toString().c_str(), WiFi.gatewayIP().toString().c_str(),
      router ? WiFi.RSSI() : 0, uint32_t(wifiDisconnectCount), lastWifiDisconnectReason);
  deviceLogf("[NET] server=%s:%u WS=%s pending_delivery=%u free_heap=%u\n",
      backendHost.c_str(), BACKEND_PORT, webSocket.isConnected() ? "connected" : "disconnected",
      commandEvents.available(), ESP.getFreeHeap());
  IPAddress server;
  if (router && server.fromString(backendHost) && WiFi.subnetMask() != IPAddress(0,0,0,0) &&
      (uint32_t(server) & uint32_t(WiFi.subnetMask())) !=
      (uint32_t(WiFi.localIP()) & uint32_t(WiFi.subnetMask())))
    deviceLog("[NET] Server IP is outside the hotspot subnet; check PC IPv4 and serverIP (a routed network can be valid).");
#endif
}

bool backendServiceAllowed()
{
  // Short-circuit before even asking the Wi-Fi driver for network details
  // while its radio belongs to the measurement controller.
  if (!RoundSafety::backendAllowed(timeSlicing.phase(), meshStarted, true,
                                   calibrationMode.active() && !calibrationMode.backendSafe()))
    return false;
  return ROUTER_SSID.length() && WiFi.status() == WL_CONNECTED && WiFi.SSID() == ROUTER_SSID &&
         WiFi.channel() == meshChannel &&
         WiFi.localIP() != IPAddress(0, 0, 0, 0);
}

void discoverDashboard() {
  if (!discoveryListening) discoveryListening=discovery.begin(3001);
  if (!discoveryListening) return;
  char packet[64]={};
  const int size=discovery.parsePacket();
  if (size>0) {
    int n=discovery.read(packet,sizeof(packet)-1);
    const String expected=String("RDL-PC/1 ")+String(discoveryToken,HEX);
    const String candidate=discovery.remoteIP().toString();
    if (discoveryToken && n==int(expected.length()) && expected==packet &&
        discovery.remotePort()==BACKEND_PORT && validBackendHost(candidate) && candidate!=backendHost) {
      webSocket.disconnect(); backendHost=candidate; beginBackendConnection(); return;
    }
  }
  if (millis()-discoveryAt < (backendHost.length()?10000u:1000u)) return;
  discoveryAt=millis(); discoveryToken=esp_random()|1u;
  IPAddress broadcast(uint32_t(WiFi.localIP()) | ~uint32_t(WiFi.subnetMask()));
  if (discovery.beginPacket(broadcast,BACKEND_PORT)) {
    discovery.print(String("RDL-ROOT/1 ")+String(discoveryToken,HEX)); discovery.endPacket();
  }
}

const char *linkStage="Waiting for hotspot";
uint32_t linkStageSince=0;
void updateLinkStage() {
  static uint32_t checkedAt=0;
  if (millis()-checkedAt < 250) return;
  checkedAt=millis();
  const char *stage=!ROUTER_SSID.length() ? "Choose hotspot in Root Control" :
    WiFi.SSID()!=ROUTER_SSID || WiFi.status()!=WL_CONNECTED ?
      (channelMigration.routerChannel() ? "Joining hotspot" : "Searching for hotspot") :
    !uint32_t(WiFi.localIP()) ? "Waiting for DHCP" :
    webSocket.isConnected() ? "Dashboard connected" : "IP acquired; connecting to dashboard";
  if (strcmp(stage,linkStage)) {
    deviceLogf("[LINK] %s (%u ms) -> %s",linkStage,unsigned(millis()-linkStageSince),stage);
    linkStage=stage; linkStageSince=millis();
  }
}
void publishNetworkStatus();

void serviceBackend()
{
  static bool paused = false;
  static uint32_t lastServiceMs = 0;
  if (!backendServiceAllowed())
  {
    if (!paused)
      queueDeviceLog("[WS] Network service paused; updates buffered");
    paused = true;
    return;
  }
  const uint32_t now = millis();
  if (now - lastServiceMs < 25)
    return;
  lastServiceMs = now;
  const uint32_t started = millis();
  if (paused)
  {
    connectionTrace("[WS] Network available again; closing old socket before reconnect");
    // Discard traffic left on the old connection while input was disabled.
    // Closing may block too, so do it only now, after the critical phase.
    wsCommandPending = false;
    resetDiscovery();
    webSocket.disconnect();
    deviceLog("[WS] Resuming with a fresh connection; old buffered commands discarded");
    paused = false;
  }
  // Only here may the library reconnect, receive or write network frames.
#if CONNECTION_DEBUG
  if (!webSocket.isConnected()) {
    static uint32_t lastReconnectTrace = 0;
    if (!lastReconnectTrace || millis() - lastReconnectTrace >= 5000) {
      lastReconnectTrace = millis();
      deviceLogf("[WS] Servicing reconnect to %s:%u; router IP=%s", backendHost.c_str(),
                 BACKEND_PORT, WiFi.localIP().toString().c_str());
    }
  }
#endif
  static uint32_t lastProfileCheck=0;
  if (now-lastProfileCheck >= 1000) { lastProfileCheck=now; rememberLink(false); }
  if (!webSocket.isConnected()) discoverDashboard();
  if (validBackendHost(backendHost)) webSocket.loop();
  if (webSocket.isConnected())
  {
    publishNetworkStatus();
    commandEvents.send(webSocket);
    static uint8_t lastReportedMeshChannel = 0;
    static uint8_t lastReportedRouterChannel = 0;
    if (uiChannelPending || lastReportedMeshChannel != meshChannel ||
        lastReportedRouterChannel != channelMigration.routerChannel())
    {
      JsonDocument status;
      status["type"] = "mesh_channel";
      status["meshChannel"] = meshChannel;
      status["routerChannel"] = channelMigration.routerChannel();
      String payload;
      serializeJson(status, payload);
      if (webSocket.sendTXT(payload))
      {
        uiChannelPending = false;
        lastReportedMeshChannel = meshChannel;
        lastReportedRouterChannel = channelMigration.routerChannel();
      }
    }
    if (uiSnapshotPending)
    {
      uiSnapshotPending = false;
      for (uint8_t board = 1; board <= TEST_BOARD_COUNT; ++board)
        uiNodeStatePending[board] = uiNodeState[board].length() != 0;
    }
    bool sentState = false;
    for (uint8_t board = 1; board <= TEST_BOARD_COUNT; ++board)
    {
      if (!uiNodeStatePending[board])
        continue;
      if (webSocket.sendTXT(uiNodeState[board]))
        uiNodeStatePending[board] = false;
      sentState = true;
      break;
    }
    if (!sentState)
      flushDeviceLogQueue();
  }
  const uint32_t elapsed = millis() - started;
  if (elapsed > 50)
    deviceLogf("[TIMING] Backend service took %u ms (outside critical radio phases)", elapsed);
}
#endif

// Root command entry point; normal nodes receive configuration over mesh.
bool runConfig()
{
  return timeSlicing.beginConfiguration(macList);
}

#if ROOT_FIRMWARE
String configuredMac(uint8_t board)
{
  const auto &mac = macList[board - 1];
  char value[18];
  snprintf(value, sizeof(value), "%02X:%02X:%02X:%02X:%02X:%02X",
           mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
  return String(value);
}

void startWebConf(const String &id)
{
  if (commandEvents.available() || !commandEvents.room(TEST_BOARD_COUNT + 6)) {
    rejectCommand(id, "RESULTS_PENDING", "Previous results are still awaiting backend acknowledgement.");
    return;
  }
  if (webCommandRunning || timeSlicing.busy() ||
      timeSlicing.phase() == TimeSlicingController::Phase::FAILED ||
      calibrationMode.active() || channelMigration.busy())
  {
    rejectCommand(id, "BUSY", "Another operation is running.");
    return;
  }
  if (!calibrationMode.networkSynced())
  {
    rejectCommand(id, "CALIBRATION_NOT_SYNCED", "Nodes have not acknowledged the root A/n values.");
    return;
  }
  if (!timeSlicing.networkReadyForConfiguration(macList.size()))
  {
    rejectCommand(id, "MESH_NOT_READY", "The configured peers are not all reachable.");
    return;
  }
  JsonDocument start;
  commandEnvelope(start, id, "start");
  start["status"] = "accepted";
  start["boards"] = TEST_BOARD_COUNT;
  String payload;
  serializeJson(start, payload);
  queueCommandEvent(start);
  if (!webSocket.isConnected() || !commandEvents.send(webSocket, true))
  {
    rejectCommand(id, "START_ACK_FAILED", "Could not acknowledge the command before measurement.");
    return;
  }
  activeCommandId = id;
  if (!runConfig())
  {
    rejectCommand(id, "START_FAILED", "The root could not start the configuration round.");
    activeCommandId = "";
    return;
  }
  JsonDocument progress;
  commandEnvelope(progress, id, "log");
  progress["message"] = "Configuration round started; waiting for node reports.";
  progress["roundId"] = timeSlicing.roundId();
  queueCommandEvent(progress);
  webCommandRunning = true;
  for (uint8_t board = 1; board <= TEST_BOARD_COUNT; ++board)
    publishNodeState(board, board == 1 ? "root" : "configuring");
}

void finishWebConf(TimeSlicingController::Phase phase)
{
  static double ranges[Coordinates::MAX_NODES][Coordinates::MAX_NODES];
  bool present[Coordinates::MAX_NODES] = {};
  for (uint8_t i=0;i<TEST_BOARD_COUNT;++i) {
    present[i] = strcmp(roundReports[String(i+1)]["Status"] | "", "ok") == 0;
    for(uint8_t j=0;j<TEST_BOARD_COUNT;++j) ranges[i][j]=0;
  }
  for(uint8_t i=0;i<TEST_BOARD_COUNT;++i) for(uint8_t j=i+1;j<TEST_BOARD_COUNT;++j) {
    const JsonVariantConst forward=roundDistanceReports[configuredMac(i+1)][configuredMac(j+1)];
    const JsonVariantConst reverse=roundDistanceReports[configuredMac(j+1)][configuredMac(i+1)];
    double sum=0; unsigned count=0;
    if(present[i] && forward.is<double>() && std::isfinite(forward.as<double>()) && forward.as<double>()>0) { sum+=forward.as<double>(); ++count; }
    if(present[j] && reverse.is<double>() && std::isfinite(reverse.as<double>()) && reverse.as<double>()>0) { sum+=reverse.as<double>(); ++count; }
    if(count) ranges[i][j]=ranges[j][i]=sum/count;
  }
  const auto coordinates=Coordinates::solve(ranges,present,TEST_BOARD_COUNT);
  bool complete = phase != TimeSlicingController::Phase::FAILED &&
                  !timeSlicing.roundCancelled();
  for (uint8_t board = 1; board <= TEST_BOARD_COUNT; ++board)
  {
    const String reporter = configuredMac(board);
    const JsonVariantConst report = roundReports[String(board)];
    const bool present = report.is<JsonObjectConst>();
    const bool reportOk = present && strcmp(report["Status"] | "", "ok") == 0;
    JsonDocument data;
    commandEnvelope(data, activeCommandId, "data");
    data["reporterMac"] = reporter;
    data["layoutBootId"] = layoutBootId;
    data["layoutRevision"] = layoutRevision + 1;
    data["status"] = !present ? "offline" : reportOk ? "ok" : "failed";
    JsonObject position=data["position"].to<JsonObject>();
    position["unit"]="m";
    position["status"]=coordinates.points[board-1].valid ? "estimated" : "unavailable";
    if(coordinates.points[board-1].valid) {
      position["x"]=coordinates.points[board-1].x;
      position["y"]=coordinates.points[board-1].y;
    } else { position["x"]=nullptr; position["y"]=nullptr; }
    if(coordinates.valid) position["fitRmseMeters"]=coordinates.rmse;
    position["frame"]="root-origin; first available peer on positive X; positive Y preferred";
    if (present && !reportOk) data["reason"] = report["Reason"] | "report failed";
    JsonArray distances = data["distances"].to<JsonArray>();
    if (!reportOk) complete = false;
    for (uint8_t target = 1; target <= TEST_BOARD_COUNT; ++target)
    {
      if (target == board) continue;
      const String targetMac = configuredMac(target);
      JsonObject reading = distances.add<JsonObject>();
      reading["targetMac"] = targetMac;
      const JsonVariantConst value = roundDistanceReports[reporter][targetMac];
      if (reportOk && value.is<double>() && std::isfinite(value.as<double>()) &&
          value.as<double>() > 0)
      {
        reading["meters"] = value.as<double>();
        reading["status"] = "ok";
      }
      else
      {
        reading["meters"] = nullptr;
        reading["status"] = !present || !roundReports[String(target)].is<JsonObject>()
                                ? "offline" : "unavailable";
        complete = false;
      }
    }
    queueCommandEvent(data);
  }
  complete = complete && coordinates.valid;
  if (complete && !webCancelled) {
    for (uint8_t i=0; i<TEST_BOARD_COUNT; ++i)
      for (uint8_t j=0; j<TEST_BOARD_COUNT; ++j)
        if (i!=j) layoutDistances[i][j]=roundDistanceReports[configuredMac(i+1)][configuredMac(j+1)].as<float>();
    lastNodeCoordinates=coordinates; lastCoordinateRound=timeSlicing.roundId(); lastLayoutMeasured=false;
    ++layoutRevision;
    uiLayoutPending = true;
  }
  if (!complete && !webCancelled)
  {
    JsonDocument error;
    commandEnvelope(error, activeCommandId, "error");
    error["code"] = phase == TimeSlicingController::Phase::FAILED ||
                    timeSlicing.roundCancelled() ? "ROUND_FAILED" : "INCOMPLETE_RESULTS";
    error["message"] = phase == TimeSlicingController::Phase::FAILED ||
                       timeSlicing.roundCancelled() ? timeSlicing.resultReason() :
                       "Configuration ended without all required distance readings.";
    queueCommandEvent(error);
  }
  JsonDocument end;
  commandEnvelope(end, activeCommandId, "end");
  end["status"] = webCancelled ? "cancelled" : complete ? "success" : "failed";
  end["roundId"] = timeSlicing.roundId();
  queueCommandEvent(end);
  activeCommandId = "";
}
#include "web_commands.h"
#include "root_http.h"
#endif

bool handleConfigMode(JsonDocument &doc, uint32_t from)
{
  if (!calibrationMode.allowConfiguration(doc))
    return false;
  // Other modes will be handled separately later.
  const char *mode = doc["Mode"] | "";

  if (strcmp(mode, "conf") != 0)
  {
    return false;
  }

  // Configuration must be marked root -> nodes.
  if (!doc["RootDirection"].is<int>() ||
      doc["RootDirection"].as<int>() != 1)
  {
    deviceLog("Configuration rejected: invalid direction");
    return false;
  }

  if (!doc["MacList"].is<JsonObject>())
  {
    deviceLog("Configuration rejected: missing/invalid MacList");
    return false;
  }

  JsonObject receivedList = doc["MacList"].as<JsonObject>();

  // Temporary list prevents partially applying an invalid configuration.
  std::vector<MacAddress> newMacList;
  newMacList.reserve(receivedList.size());

  for (size_t i = 0; i < receivedList.size(); ++i)
  {
    String key = String(static_cast<unsigned long>(i + 1));

    // Keys must be consecutive: "1", "2", ... "N".
    if (!receivedList[key].is<JsonArray>())
    {
      deviceLogf("Configuration rejected: invalid entry %s\n",
                 key.c_str());
      return false;
    }

    JsonArray bytes = receivedList[key].as<JsonArray>();

    if (bytes.size() != 6)
    {
      deviceLog("Configuration rejected: MAC needs six bytes");
      return false;
    }

    MacAddress mac{};

    for (size_t j = 0; j < mac.size(); ++j)
    {
      if (!bytes[j].is<unsigned int>() ||
          bytes[j].as<unsigned int>() > 255)
      {
        deviceLog("Configuration rejected: invalid MAC byte");
        return false;
      }

      mac[j] = static_cast<uint8_t>(bytes[j].as<unsigned int>());
    }

    for (const MacAddress &existing : newMacList)
    {
      if (existing == mac)
      {
        deviceLog("Configuration rejected: duplicate MAC");
        return false;
      }
    }

    newMacList.push_back(mac);
  }

  // The controller also verifies the root, round ID, and timing parameters.
  if (!timeSlicing.acceptConfiguration(doc, newMacList, from))
  {
    deviceLog("Configuration rejected: root, round, or station list invalid");
    return false;
  }

  // Apply only after every entry has passed validation.
  macList = std::move(newMacList);
  runTimeSlicing(true); // Arm only; radio changes happen later in loop().

  deviceLogf("Configuration stored: %u MACs\n",
             static_cast<unsigned>(macList.size()));

  return true;
}
bool handleMeshMode(JsonDocument &doc, uint32_t from)
{
  return channelMigration.handle(doc, from);
}

bool handleSniffMode(JsonDocument &doc, uint32_t from)
{
  return timeSlicing.handleControl(doc, from);
}

bool node_mssg_parser(const String &message, uint32_t from)
{
  JsonDocument doc;

  DeserializationError error = deserializeJson(doc, message);

  if (error)
  {
    deviceLogf("JSON error: %s\n", error.c_str());
    return false;
  }

  const char *mode = doc["Mode"] | "";
  const char *action = doc["Action"] | "";

  if (strcmp(mode, "logs") == 0) return MeshLogs::handle(doc, from);

  if (strcmp(mode, "an") == 0)
    return calibrationMode.handle(doc, from);

  if (strcmp(mode, "identify") == 0)
  {
    if (!doc["Id"].is<uint32_t>() || !doc["Board"].is<unsigned>()) return false;
    const uint32_t id = doc["Id"].as<uint32_t>();
    const unsigned board = doc["Board"].as<unsigned>();
    if (!id) return false;
#if ROOT_FIRMWARE
    return strcmp(action, "done") == 0 && acknowledgeBoardIdentification(from, board, id);
#else
    if (strcmp(action, "blink") != 0 || from != timeSlicing.rootNodeId() ||
        board != BOARD_NUMBER || timeSlicing.busy() || calibrationMode.active()) return false;
    if (id != identifyBlinkId) {
      if (boardIdentificationBlinking()) return false;
      beginBoardIdentification(id);
    } else if (!boardIdentificationBlinking()) {
      sendBoardIdentification(from, "done", BOARD_NUMBER, id);
    }
    return true;
#endif
  }

  if (strcmp(mode, "conf") == 0)
  {
    if (strcmp(action, "prepare") == 0)
      return handleConfigMode(doc, from);
    return timeSlicing.handleControl(doc, from);
  }

  if (strcmp(mode, "mesh") == 0)
  {
    if (strcmp(action, "rssi_report") == 0 || strcmp(action, "sniff_report") == 0 ||
        strcmp(action, "report_ack") == 0)
      return timeSlicing.handleControl(doc, from);
    return handleMeshMode(doc, from);
  }

  if (strcmp(mode, "sniff") == 0)
  {
    return handleSniffMode(doc, from);
  }

  deviceLog("Message rejected: missing or unknown Mode");
  return false;
}

void receivedCallback(uint32_t from, String &message)
{
  node_mssg_parser(message, from);
}

void newConnectionCallback(uint32_t nodeId)
{
  timeSlicing.topologyChanged();
  calibrationMode.topologyChanged();
  deviceLogf("Connected: %u\n", nodeId);
}

void changedConnectionCallback()
{
  timeSlicing.topologyChanged();
  calibrationMode.topologyChanged();
}

void nodeTimeAdjustedCallback(int32_t offset)
{
  timeSlicing.timeAdjusted(offset);
}

bool configureSelfMacs()
{
#if !ROOT_FIRMWARE
  if (esp_read_mac(AP_self_mac, ESP_MAC_WIFI_SOFTAP) != ESP_OK)
  {
    deviceLog("Cannot read factory AP identity");
    return false;
  }
#endif
  if (memcmp(AP_self_mac, station_self_mac, 6) == 0 ||
      (AP_self_mac[0] & 1) || (station_self_mac[0] & 1))
  {
    deviceLog("Invalid MACs: use distinct unicast addresses");
    return false;
  }

  // Core 3.x painlessMesh derives its ID using esp_read_mac(). Register the
  // custom addresses there as well as in the Wi-Fi driver.
#if ROOT_FIRMWARE
  if (esp_iface_mac_addr_set(AP_self_mac, ESP_MAC_WIFI_SOFTAP) != ESP_OK)
  {
    deviceLog("Custom root AP registration failed");
    return false;
  }
#endif
  if (esp_iface_mac_addr_set(station_self_mac, ESP_MAC_WIFI_STA) != ESP_OK)
  {
    deviceLog("Custom interface MAC registration failed");
    return false;
  }

  // Initialize the Arduino Wi-Fi driver, then stop the interfaces before
  // changing their addresses. Restart without deinitializing the driver.
  WiFi.persistent(false);
  if (!WiFi.mode(WIFI_AP_STA))
  {
    deviceLog("Wi-Fi initialization failed");
    return false;
  }

  // Measurement keeps the driver initialized. Its MACs normally survive
  // STA <-> AP/STA changes; avoid stopping/restarting Wi-Fi just to set
  // addresses which are already correct.
  uint8_t currentAP[6], currentStation[6];
  if (esp_wifi_get_mac(WIFI_IF_AP, currentAP) == ESP_OK &&
      esp_wifi_get_mac(WIFI_IF_STA, currentStation) == ESP_OK &&
      memcmp(currentAP, AP_self_mac, 6) == 0 &&
      memcmp(currentStation, station_self_mac, 6) == 0)
    return true;

  esp_err_t error = esp_wifi_stop();
  if (error != ESP_OK)
  {
    deviceLogf("Wi-Fi stop failed: %s\n", esp_err_to_name(error));
    return false;
  }

#if ROOT_FIRMWARE
  error = esp_wifi_set_mac(WIFI_IF_AP, AP_self_mac);
  if (error != ESP_OK)
  {
    deviceLogf("AP MAC setup failed: %s\n", esp_err_to_name(error));
    return false;
  }

#endif

  error = esp_wifi_set_mac(WIFI_IF_STA, station_self_mac);
  if (error != ESP_OK)
  {
    deviceLogf("Station MAC setup failed: %s\n", esp_err_to_name(error));
    return false;
  }

  error = esp_wifi_start();
  if (error != ESP_OK)
  {
    deviceLogf("Wi-Fi start failed: %s\n", esp_err_to_name(error));
    return false;
  }
  return true;
}

bool meshAccessPointReady()
{
  wifi_config_t config{};
  const IPAddress expectedIP = mesh.getAPIP();
  return WiFi.AP.started() && WiFi.AP.linkUp() &&
         esp_wifi_get_config(WIFI_IF_AP, &config) == ESP_OK &&
         config.ap.ssid_len == sizeof(MESH_PREFIX) - 1 &&
         memcmp(config.ap.ssid, MESH_PREFIX, sizeof(MESH_PREFIX) - 1) == 0 &&
         !config.ap.ssid_hidden && expectedIP != IPAddress(0, 0, 0, 0) &&
         WiFi.softAPIP() == expectedIP;
}

bool restartMesh()
{
  meshStarted = false;
  if (!configureSelfMacs())
  {
    deviceLog("Mesh not started: check custom MAC configuration");
    return false;
  }

  channelMigration.bridgeConfigured(false);
  mesh.init(MESH_PREFIX, MESH_PASSWORD, &userScheduler, MESH_PORT,
            WIFI_AP_STA, meshChannel);
  // Wi-Fi can report AP start before its network interface is up.
  constexpr unsigned long apReadyTimeoutMs = 250;
  const unsigned long apWaitStarted = millis();
  bool apReady = meshAccessPointReady();
  while (!apReady && millis() - apWaitStarted < apReadyTimeoutMs)
  {
    delay(1);
    apReady = meshAccessPointReady();
  }
  const unsigned long apReadyWaitMs = millis() - apWaitStarted;
  if (!apReady)
  {
    deviceLogf("[CHANNEL] Mesh AP startup failed on channel %u after %lu ms (started=%u, link=%u, IP=%s)",
               unsigned(meshChannel), apReadyWaitMs,
               unsigned(WiFi.AP.started()), unsigned(WiFi.AP.linkUp()),
               WiFi.softAPIP().toString().c_str());
    stopMeshForMeasurement();
    return false;
  }
  if (!mesh.ensureTcpListener())
  {
    deviceLogf("[MESH] TCP listener failed on channel %u port %u",
               unsigned(meshChannel), unsigned(MESH_PORT));
    stopMeshForMeasurement();
    return false;
  }
#if ROOT_FIRMWARE
  if (channelMigration.routerChannel() == meshChannel)
  {
    mesh.configureRouterStation(ROUTER_SSID, ROUTER_PASSWORD);
    channelMigration.bridgeConfigured(true);
  } else mesh.suspendRouterStation();
#endif
  mesh.setRoot(timeSlicing.isRoot());
  mesh.setContainsRoot(true);

  mesh.onReceive(&receivedCallback);
  mesh.onNewConnection(&newConnectionCallback);
  mesh.onChangedConnections(&changedConnectionCallback);
  mesh.onNodeTimeAdjusted(&nodeTimeAdjustedCallback);

  uint8_t actualAP[6];
  uint8_t actualStation[6];
  if (esp_wifi_get_mac(WIFI_IF_AP, actualAP) != ESP_OK ||
      esp_wifi_get_mac(WIFI_IF_STA, actualStation) != ESP_OK ||
      memcmp(actualAP, AP_self_mac, 6) != 0 ||
      memcmp(actualStation, station_self_mac, 6) != 0 ||
      mesh.getNodeId() != painlessmesh::tcp::encodeNodeId(AP_self_mac))
  {
    deviceLog("Custom MAC verification failed; stopping mesh");
    mesh.stopForMeasurement();
    return false;
  }

#if MESH_REJOIN_DEBUG
  using namespace painlessmesh::logger;
  mesh.setDebugMsgTypes(ERROR | CONNECTION);
  FW_LOG("[REJOIN] AP ready channel=%u radio=%d wait=%lu ms TCP port=%u listening",
         unsigned(meshChannel), WiFi.channel(), apReadyWaitMs, unsigned(MESH_PORT));
#endif
  meshStarted = true;
  deviceLogf("[CHANNEL] Mesh active on channel %u", meshChannel);
  deviceLogf("[CHANNEL] Mesh AP verified locally at %s", WiFi.softAPIP().toString().c_str());
  deviceLogf("AP MAC: %s\n", WiFi.softAPmacAddress().c_str());
  deviceLogf("Station MAC: %s\n", WiFi.macAddress().c_str());
  deviceLogf("Mesh node ID: %u\n", mesh.getNodeId());
  timeSlicing.topologyChanged();
  return true;
}

void stopMeshForMeasurement()
{
#if MESH_REJOIN_DEBUG
  if (meshStarted) mesh.setDebugMsgTypes(0);
#endif
  meshStarted = false;
  mesh.stopForMeasurement();
  // AP off, station driver retained for ESP-NOW/sniffing. Avoid repeated
  // teardown/recreation implicated by the field log's STOP_STATE warning.
  if (!WiFi.mode(WIFI_STA))
    deviceLog("[RADIO] Could not switch mesh radio to station mode");
}

void runTimeSlicing(bool armOnly)
{
  if (armOnly)
  {
    timeSlicing.armConfiguredRound();
  }
  else
  {
    timeSlicing.update();
  }
}

bool userInputBusy()
{
#if ROOT_FIRMWARE
  if (webCommandRunning) return true;
#endif
  return timeSlicing.busy() || channelMigration.busy() ||
         timeSlicing.phase() == TimeSlicingController::Phase::FAILED;
}

void handleSerialCommand(const char *line, bool busyWhileReading)
{
#if ROOT_FIRMWARE
  if (calibrationMode.localSession())
  {
    calibrationMode.command(line);
    return;
  }
#endif
  if (busyWhileReading || userInputBusy())
  {
    deviceLog("[ERROR] Round running: user input disabled until completion");
    return;
  }
#if ROOT_FIRMWARE
  while (*line == ' ' || *line == '\t') ++line;
  if (strncmp(line, "serverIP", 8) == 0 &&
      (line[8] == '\0' || line[8] == ' ' || line[8] == '\t'))
  {
    String address = line + 8;
    address.trim();
    if (address.length()) setBackendHost(address);
    else Serial.printf("IP: %s\n", backendHost.c_str());
    return;
  }
  const auto command = UserCommand::parse(line);
  if (command.kind == UserCommand::Kind::Invalid)
  {
    deviceLog("[ERROR] Use: conf | sniff <12-hex-MAC> [channel 1..13] | an opt <board 2..15> | an diag <board 2..15> [distance 1..5] | serverIP [IPv4]");
    return;
  }
  if (command.kind == UserCommand::Kind::Calibrate)
  {
    calibrationMode.start(command.board);
    return;
  }
  if (command.kind == UserCommand::Kind::Diagnostic)
  {
    calibrationMode.start(command.board, true, command.distance);
    return;
  }
  if (!calibrationMode.networkSynced())
  {
    deviceLog("[ERROR] Wait for all configured nodes to acknowledge the root's A/n");
    return;
  }
  if (!timeSlicing.networkReadyForConfiguration(macList.size()))
  {
    deviceLogf("[ERROR] Wait for stable mesh: %u/%u reachable peers\n",
               meshStarted ? static_cast<unsigned>(mesh.getNodeList().size()) : 0,
               static_cast<unsigned>(macList.size() - 1));
    return;
  }
  const bool started = command.kind == UserCommand::Kind::Conf
                           ? runConfig()
                           : timeSlicing.beginSniff(macList, command.target, command.channel);
  if (!started)
    deviceLog("[ERROR] Could not start round; check calibration and mesh");
#else
  deviceLog("[ERROR] Enter commands on root station 01 only");
#endif
}

// Bounded, nonblocking input. Busy input is rejected, never saved for later.
// Remember busy state even if a partial line finishes after the round ends.
void processSerialInput()
{
  static UserCommand::LineReader reader;
  unsigned budget = 64;
  while (budget-- && Serial.available() > 0)
  {
    const auto result = reader.push(static_cast<char>(Serial.read()),
                                    !calibrationMode.localSession() && userInputBusy());
    using Result = UserCommand::LineReader::Result;
    if (result == Result::Busy)
      handleSerialCommand(reader.text(), true);
    else if (result == Result::Invalid)
      deviceLog("[ERROR] Invalid command characters or line longer than 63 characters");
    else if (result == Result::Line)
      handleSerialCommand(reader.text(), false);
  }
}

uint32_t lastMeshRecoveryMs = 0;
void recoverUnavailableMesh()
{
  const auto phase = timeSlicing.phase();
  if ((phase != TimeSlicingController::Phase::IDLE &&
       phase != TimeSlicingController::Phase::FAILED) ||
      channelMigration.busy())
    return;
  const uint32_t now = millis();
  if (now - lastMeshRecoveryMs < 5000)
    return;
  lastMeshRecoveryMs = now;
  if (meshStarted)
  {
    if (meshAccessPointReady())
      return;
    deviceLog("[MESH] Mesh AP went down; restoring it on the current channel");
    stopMeshForMeasurement();
  }
  deviceLog("[MESH] Retrying unavailable mesh");
  if (restartMesh())
    timeSlicing.meshRecovered();
}

void setup()
{
  Serial.begin(115200);
  MeshLogs::bootId = esp_random();
  if (!MeshLogs::bootId) MeshLogs::bootId = 1;
  FW_LOG("[BOOT] %s board %02u, mesh boot channel %u", ROOT_FIRMWARE ? "Root" : "Normal",
         unsigned(BOARD_NUMBER), unsigned(meshChannel));
#if ROOT_FIRMWARE && CONNECTION_DEBUG
  WiFi.onEvent(connectionWifiEvent);
  connectionTrace("[NET] Connection diagnostics enabled; snapshots every 5 seconds; no credentials printed");
#endif
#if MESH_REJOIN_DEBUG
  MeshRejoinTrace::begin();
#endif
  beginModeIndicator();
#if ROOT_FIRMWARE
  RootHttp::loadWifi();
  readProfile();
  // Register custom MACs before a Wi-Fi scan initializes the driver.
  if (configureSelfMacs()) channelMigration.discoverAtBoot();
#endif
#if ROOT_FIRMWARE
  webSocket.onEvent(webSocketEvent);
  loadBackendHost();
  if (validBackendHost(cachedHost)) backendHost=cachedHost;
  else if (!validBackendHost(backendHost) && validBackendHost(lastVerifiedHost)) backendHost=lastVerifiedHost;
  Serial.printf("IP: %s\n", backendHost.c_str());
  beginBackendConnection();
#endif
  calibrationMode.begin();
#if ROOT_FIRMWARE
  layoutBootId = esp_random();
  for (uint8_t board = 1; board <= TEST_BOARD_COUNT; ++board)
  {
    macList.push_back(MacAddress{0x44, 0x33, 0x22, 0x11, 0x00, board});
  }
#endif
#if !ROOT_FIRMWARE
  channelMigration.restoreChannel();
#endif
  restartMesh();
  lastMeshRecoveryMs = millis();
#if ROOT_FIRMWARE
  deviceLog("[COMMAND] conf | sniff <12-hex-MAC> [channel] | an opt <board> | an diag <board> [distance 1..5] | serverIP [IPv4] (newline, 115200 baud)");
#endif
}

void loop()
{
  // The controller runs before any optional operation, and immediately after
  // mesh callbacks (which can arm a round or deliver its final report).
  runTimeSlicing();
#if MESH_REJOIN_DEBUG
  if (!timeSlicing.timingCritical()) MeshRejoinTrace::drain(root_AP_mac, meshStarted);
#endif
  if (meshStarted)
  {
    const uint32_t meshStartedMs = millis();
    mesh.update();
    const uint32_t meshElapsedMs = millis() - meshStartedMs;
    runTimeSlicing();
    if (meshElapsedMs > 50 && !timeSlicing.timingCritical())
      deviceLogf("[TIMING] Mesh update took %u ms", meshElapsedMs);
  }

  if (!timeSlicing.timingCritical()) channelMigration.update();

  processSerialInput();
  runTimeSlicing();
  if (!timeSlicing.timingCritical())
  {
    recoverUnavailableMesh();
    calibrationMode.update();
  }
  runTimeSlicing();

  MeshLogs::service();
#if ROOT_FIRMWARE
  if (!timeSlicing.timingCritical()) updateLinkStage();
  RootHttp::service();
  static uint32_t lastModelRevision = calibrationMode.modelRevision();
  if(lastModelRevision != calibrationMode.modelRevision()) {
    lastModelRevision = calibrationMode.modelRevision();
    if(!lastLayoutMeasured) { lastNodeCoordinates={};lastCoordinateRound=0; }
    ++layoutRevision;
    uiLayoutPending = true;
  }
  if (wsCommandPending && !timeSlicing.timingCritical())
  {
    wsCommandPending = false;
    const String id = pendingCommandId;
    pendingCommandId = "";
    dispatchWebCommand(id,pendingCommandName,pendingCommandParams);
  }

  updateWebCommand();

  if (!timeSlicing.timingCritical())
  {
    static int previousWifiStatus = -1;
    static String previousWifiIP = "";
    const int status = WiFi.status();
    const String ip = WiFi.localIP().toString();
    if (status != previousWifiStatus || ip != previousWifiIP)
    {
      deviceLogf("[WIFI] status=%d IP=%s", status, ip.c_str());
      previousWifiStatus = status;
      previousWifiIP = ip;
    }
  }
  serviceBackend();
  printConnectionStatus();
#endif

  auto radioActivity = timeSlicing.radioActivity();
  if (calibrationMode.active() && !calibrationMode.identifying() &&
      radioActivity == TimeSliceProtocol::RadioActivity::None)
    radioActivity = TimeSliceProtocol::RadioActivity::Waiting;
  updateModeIndicator(
      calibrationMode.identifying() ? String("scan") : currentMode,
      (!meshStarted && timeSlicing.phase() != TimeSlicingController::Phase::MEASURING) ||
          timeSlicing.phase() == TimeSlicingController::Phase::FAILED,
      mesh.broadcastIndicatorActive(), radioActivity, boardIdentificationBlinking());
#if FIRMWARE_DEBUG
  if (!timeSlicing.timingCritical()) FirmwareTrace::flush();
#endif
  delay(1);
}
