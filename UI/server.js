const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { WebSocketServer, WebSocket } = require("ws");
const rootControl = require("./root-control").createRootControl();

const HOST = "0.0.0.0";
const PORT = Number(process.env.PORT || 3000);
const COMMAND_TIMEOUT_MS = Number(process.env.COMMAND_TIMEOUT_MS || 300000);
const NETWORK_STATUS_TTL_MS = 15000;
const PAGE_PATH = path.join(__dirname, "page.html");
const SERVER_BUILD = createHash("sha256").update(fs.readFileSync(__filename)).digest("hex");

const { parseCommand, parseControl, names: allowedCommands } = require("./commands");
const { addLiveModelResults } = require("./live-models");

function localOperator(request) {
  const address = request.socket.remoteAddress;
  if (!["127.0.0.1","::1","::ffff:127.0.0.1"].includes(address)) return false;
  const host = request.headers.host || "";
  if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host)) return false;
  return !request.headers.origin || request.headers.origin === `http://${host}`;
}

let deviceSocket = null;
let deviceReady = false;
let meshChannelStatus = null;
let activeCommandId = null;
let activeCommandName = "conf";
let activeTargetMac = null;
let networkStatus = null;
let networkStatusTimer = null;
function markNetworkStatusStale() {
  clearTimeout(networkStatusTimer);
  if (!networkStatus || networkStatus.stale) return;
  networkStatus = { ...networkStatus, stale: true };
  broadcast(networkStatus);
}

function recordNetworkStatus(message) {
  clearTimeout(networkStatusTimer);
  networkStatus = { ...message, receivedAt: Date.now(), stale: false };
  networkStatusTimer = setTimeout(markNetworkStatusStale, NETWORK_STATUS_TTL_MS);
  networkStatusTimer.unref();
  broadcast(networkStatus);
}
let pendingControl = null;
function sendPendingControl() {
  if (pendingControl && deviceReady && deviceSocket?.readyState === WebSocket.OPEN) deviceSocket.send(JSON.stringify(pendingControl));
}
setInterval(sendPendingControl, 2000).unref();
let activeCommandTimer = null;
function publishCommandLock() {
  broadcast({ type: "command_lock", locked: Boolean(activeCommandId), commandId: activeCommandId, command: activeCommandName, targetMac: activeTargetMac });
}

const receivedEvents = new Set();
let commandHistory = [];
let autoShortlist = null;
let lastAutoBatch = null;
let queuedFocus = null;
let autoLoop = false;
let focusSelection = null;
let focusFailures = 0;
let roundNumber = 0;
let currentRound = null, previousRound = null;
let pauseReason = "";

function finishScanRound(event) {
  if (currentRound?.id !== event.commandId) return;
  currentRound.status = event.status;
  currentRound.message = event.message || currentRound.error || currentRound.resultMessage || event.status;
  previousRound = currentRound;
  currentRound = null;
  autoNextAt = Date.now() + AUTO_RESTART_DELAY_MS;
  if (!autoLoop) return;
  if (event.status === "interrupted" || (event.status !== "success" &&
      (["START_ACK_FAILED","CAPTURE_MESH_FAILURE"].includes(previousRound.errorCode) ||
       /not acknowledged by board|radio capture failed|mesh (?:restart|recovery) failed|could not send the start acknowledgement|^Receiver [\da-f:]+: /i.test(previousRound.message)))) {
    pauseReason = previousRound.message;
    autoLoop = false;
    focusSelection = queuedFocus = null;
  } else if (previousRound.mode === "focus" && focusSelection?.mac === previousRound.mac) {
    focusFailures = event.status === "success" ? 0 : focusFailures + 1;
    if (focusFailures >= 2) {
      previousRound.message += " - Two consecutive failed rounds. Returning to normal scan.";
      focusSelection = null;
      focusFailures = 0;
    }
  }
}
let autoNextAt = 0;
const AUTO_RESTART_DELAY_MS = 3500;

function publishFocusQueue(socket) {
  const message = { type: "focus_queue", selection: queuedFocus, autoLoop, focusedMac: focusSelection?.mac ?? null, currentRound, previousRound, pauseReason };
  if (socket) socket.send(JSON.stringify(message));
  else broadcast(message);
}

function dispatchQueuedFocus() {
  if (activeCommandId || !deviceReady || deviceSocket?.readyState !== WebSocket.OPEN ||
      Date.now()<autoNextAt) return;
  if (!queuedFocus && !autoLoop) return;
  if (!networkStatus || networkStatus.stale || !networkStatus.modelSynced ||
      !networkStatus.nodes?.length || !networkStatus.nodes.every(node => node.online)) return;
  if (queuedFocus) {
    focusSelection = queuedFocus;
    queuedFocus = null;
    focusFailures = 0;
  }
  if (focusSelection) startCommand("focus", { ...focusSelection, queued: true });
  else startCommand("autoscan",{});
}
setInterval(dispatchQueuedFocus,500).unref();

function finishTimedOutCommand() {
  if (!activeCommandId) return;
  clearTimeout(activeCommandTimer);
  const commandId = activeCommandId;
  broadcast({ type: "command_event", commandId, command: activeCommandName, phase: "error",
    code: "OUTCOME_UNKNOWN", message: "Waiting for the root to confirm whether it is still running or has retained results." });
  requestCommandState();
  activeCommandTimer = setInterval(requestCommandState, 5000);
  activeCommandTimer.unref();
}

function requestCommandState() {
  if (activeCommandId && deviceSocket?.readyState === WebSocket.OPEN)
    deviceSocket.send(JSON.stringify({type:"command_state_request"}));
}

const recentLogs = [];
const MAX_RECENT_LOGS = 100;

function jsonReply(res,status,value) {
  res.writeHead(status,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});res.end(JSON.stringify(value));
}
function ensureCommandReady() {
  if(!deviceSocket||deviceSocket.readyState!==WebSocket.OPEN||!deviceReady)throw Error("Root is offline or restoring its state. Wait for reconnection.");
  if(activeCommandId)throw Error("A command is already running. Wait for its confirmed outcome.");
}
function startCommand(command,params,commandId=randomUUID()) {
  ensureCommandReady();commandHistory=[];activeCommandId=commandId;activeCommandName=command;pendingControl=null;
  activeTargetMac=command==="focus" ? params.mac : null;
  if (command==="autoscan" || command==="focus") {
    currentRound = { number: ++roundNumber, id: commandId, mode: command, mac: activeTargetMac,
      channel: params.channel, status: "Waiting for root", results: [] };
    publishFocusQueue();
  }
  publishCommandLock();activeCommandTimer=setTimeout(finishTimedOutCommand,COMMAND_TIMEOUT_MS);
  deviceSocket.send(JSON.stringify({type:"command",command,commandId,params}),error=>{
    if(error&&activeCommandId===commandId)finishTimedOutCommand();
  });
  return {command,commandId,status:"sent"};
}

const server = http.createServer(async (req, res) => {
  if (!localOperator(req)) return sendText(res,403,"Open the dashboard on the PC running the backend.");
  if (await rootControl(req, res)) return;
  if (req.method === "GET" && req.url === "/root") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    return fs.createReadStream(path.join(__dirname, "root.html")).pipe(res);
  }
  const assets = {
    "/assets/cytoscape.js": path.join(__dirname, "node_modules/cytoscape/dist/cytoscape.min.js"),
    "/assets/node-map.js": path.join(__dirname, "node-map.js"),
    "/assets/dashboard.js": path.join(__dirname, "dashboard.js")
    ,"/assets/collection.js": path.join(__dirname,"collection.js")
    ,"/assets/collection.css": path.join(__dirname,"collection.css")
    ,"/assets/root-dashboard.js": path.join(__dirname,"root-dashboard.js")
  };
  if (req.method === "GET" && assets[req.url]) {
    if (!fs.existsSync(assets[req.url])) return sendText(res, 404, "Run npm install in UI.");
    res.writeHead(200, { "Content-Type": req.url.endsWith(".css")?"text/css; charset=utf-8":"application/javascript; charset=utf-8" });
    return fs.createReadStream(assets[req.url]).pipe(res);
  }
  if (req.method === "GET" && req.url === "/") {
    if (!fs.existsSync(PAGE_PATH)) {
      return sendText(res, 404, "Put page.html beside server.js.");
    }

    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return fs.createReadStream(PAGE_PATH).pipe(res);
  }

  if (req.method === "GET" && req.url === "/api/health") {
    res.setHeader("X-RDL-Server-Build", SERVER_BUILD);
    return sendText(res, 200, "Backend is running.");
  }

  if (req.method === "POST" && req.url === "/api/control") {
    let body = "", oversized = false;
    req.on("data", chunk => { if (body.length + chunk.length > 512) oversized = true; if (!oversized) body += chunk; });
    req.on("end", () => {
      if (oversized) return sendText(res, 413, "Action is too long.");
      let action;
      try { action = parseControl(body, activeCommandId, activeCommandName); }
      catch (error) { return sendText(res, 409, error.message); }
      if (pendingControl && action !== "cancel") return sendText(res, 409, "Waiting for the previous action acknowledgement.");
      pendingControl = { type: "command_control", commandId: activeCommandId, action, controlId: randomUUID() };
      if (action === "cancel" && ["autoscan", "focus"].includes(activeCommandName) && queuedFocus) {
        queuedFocus = null;
        publishFocusQueue();
      }
      if (action === "cancel" && ["autoscan","focus"].includes(activeCommandName)) {
        focusSelection = null;
        autoLoop = false;
        publishFocusQueue();
      }
      sendPendingControl();
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "sent", controlId: pendingControl.controlId }));
    });
    return;
  }

  if (req.method === "DELETE" && req.url === "/api/focus-queue") {
    queuedFocus = null;
    publishFocusQueue();
    return jsonReply(res, 200, { status: "cleared" });
  }

  if (req.method === "DELETE" && req.url === "/api/auto-loop") {
    autoLoop = false;
    focusSelection = null;
    queuedFocus = null;
    publishFocusQueue();
    return jsonReply(res, 200, { status: "stopped" });
  }

  if (req.method === "PUT" && req.url === "/api/auto-loop") {
    queuedFocus = null;
    focusSelection = null; focusFailures = 0; pauseReason = "";
    autoLoop = true;
    publishFocusQueue();
    dispatchQueuedFocus();
    return jsonReply(res, 202, { status: "resuming" });
  }

  if (req.method === "POST" && req.url === "/api/command") {
    let body = "";
    let tooLarge = false;

    req.on("data", chunk => {
      if (body.length + chunk.length > 2048) tooLarge = true;
      if (!tooLarge) body += chunk.toString();
    });

    req.on("end", () => {
      if (tooLarge) {
        return sendText(res, 413, "Command is too long.");
      }

      let parsed;
      try { parsed = parseCommand(body, (req.headers["content-type"] || "").includes("application/json")); }
      catch (error) { return sendText(res, 400, error.message); }
      const { command, params } = parsed;
      if (command === "focus") {
        const candidate = autoShortlist?.commandId === params.scanId && Date.now() < autoShortlist.expiresAt &&
          autoShortlist.candidates?.some(row => row.mac.replace(/[:-]/g, "").toUpperCase() === params.mac && row.channel === params.channel);
        if (!candidate) return sendText(res, 409, "Select a candidate from a fresh Auto Scan.");
        autoLoop = true; pauseReason = "";
        queuedFocus = params;
        publishFocusQueue();
        dispatchQueuedFocus();
        return jsonReply(res, 202, { status: "queued" });
      }

      if (!deviceSocket || deviceSocket.readyState !== WebSocket.OPEN || !deviceReady) {
        return sendText(res, 503, "Root is offline or restoring its command state. Wait for reconnection.");
      }
      if (activeCommandId) {
        return sendText(res, 409, "A command is already running.");
      }

      if (command === "autoscan") {
        autoLoop = true;
        focusSelection = null; focusFailures = 0; pauseReason = "";
        queuedFocus = null;
        autoNextAt = 0;
        roundNumber = 0;
        previousRound = null;
        autoShortlist = null;
        lastAutoBatch = null;
      }
      const result = startCommand(command,params);
      logToUi(`Sent command "${command}" (${result.commandId}) to ESP32-S3.`);
      return jsonReply(res,202,result);
    });

    return;
  }

  return sendText(res, 404, "Not found.");
});

const webSockets = new WebSocketServer({
  server,
  path: "/ws",
  maxPayload: 64*1024
});
const operators = new Set();

webSockets.on("connection", (socket, request) => {
  socket.on("error", () => logToUi("WebSocket transport error; waiting for reconnection."));
  const url = new URL(request.url, "http://localhost");
  const role = url.searchParams.get("role");
  let retainedCommandId = null;

  if (role === "device") {
    if (deviceSocket && deviceSocket.readyState === WebSocket.OPEN) {
      deviceSocket.close();
    }

    deviceSocket = socket;
    const wasReady = deviceReady;
    deviceReady = false;
    meshChannelStatus = null;
    if (wasReady) broadcast({ type: "device_connection", connected: false });
    markNetworkStatusStale();
    logToUi("ESP32-S3 connected by WebSocket.");
  } else if (role !== "ui" || !localOperator(request)) {
    socket.close(1008, "Operator access requires the local dashboard");
    return;
  }

  if (role === "ui") {
    operators.add(socket);
    if (networkStatus) socket.send(JSON.stringify(networkStatus));
    if (autoShortlist && !commandHistory.includes(autoShortlist)) socket.send(JSON.stringify(autoShortlist));
    if (lastAutoBatch && !commandHistory.includes(lastAutoBatch)) socket.send(JSON.stringify(lastAutoBatch));
    for (const event of commandHistory) socket.send(JSON.stringify(event));
    socket.send(JSON.stringify({ type: "command_lock", locked: Boolean(activeCommandId), commandId: activeCommandId, command: activeCommandName, targetMac: activeTargetMac }));
    socket.send(JSON.stringify({
      type: "device_connection",
      connected: Boolean(
        deviceSocket && deviceSocket.readyState === WebSocket.OPEN && deviceReady
      )
    }));
    publishFocusQueue(socket);
    if (meshChannelStatus) socket.send(JSON.stringify(meshChannelStatus));

    for (const entry of recentLogs) {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(entry));
      }
    }
  }

  socket.on("message", data => {
    if (role !== "device" || socket !== deviceSocket) return;

    try {
      const message = JSON.parse(data.toString());

      if (message.type === "network_status") {
        recordNetworkStatus(message); return;
      }
      if (message.type === "control_ack") {
        if (pendingControl && message.controlId === pendingControl.controlId) {
          pendingControl = null; broadcast(message);
        }
        return;
      }
      if (message.type === "command_state") {
        if (typeof message.commandId !== "string" || typeof message.pendingEvents !== "boolean") return;
        retainedCommandId = message.pendingEvents && typeof message.retainedCommandId==="string"
          ? message.retainedCommandId : null;
        if (activeCommandId && activeCommandId!==message.commandId && !message.pendingEvents) {
          const ended = { type: "command_event", commandId: activeCommandId,
            command: activeCommandName, phase: "end", status: "interrupted",
            message: "The root has no active work or retained result for this command." };
          finishScanRound(ended); publishFocusQueue();
          commandHistory.push(ended);
          broadcast(ended);
          pendingControl = null;
          activeCommandId = null;
          clearTimeout(activeCommandTimer);
          activeCommandTimer = null;
          publishCommandLock();
        }
        if (!activeCommandId && (retainedCommandId || message.commandId)) {
          activeCommandId = retainedCommandId || message.commandId;
          const name = retainedCommandId ? message.retainedCommand : message.command;
          activeCommandName = allowedCommands.has(name) ? name : "conf";
          publishCommandLock();
          activeCommandTimer = setTimeout(finishTimedOutCommand, COMMAND_TIMEOUT_MS);
        }
        if (!deviceReady) {
          deviceReady = true;
          socket.send(JSON.stringify({ type: "state_ack" }));
          broadcast({ type: "device_connection", connected: true });
          sendPendingControl();
        }
        dispatchQueuedFocus();
        return;
      }

      if (message.type === "command_event" &&
          allowedCommands.has(message.command) &&
          ["start", "log", "error", "data", "end"].includes(message.phase)) {
        const key = `${message.commandId}:${message.sequence}`;
        if (Number.isInteger(message.sequence)) {
          if (receivedEvents.has(key)) {
            socket.send(JSON.stringify({type:"event_ack",commandId:message.commandId,sequence:message.sequence}));return;
          }
        }
        if (!activeCommandId) {
          activeCommandId = message.commandId;
          activeCommandName = allowedCommands.has(message.command) ? message.command : "conf";
          publishCommandLock();
          activeCommandTimer = setTimeout(finishTimedOutCommand, COMMAND_TIMEOUT_MS);
        }
        if (message.commandId !== activeCommandId) {
          if (message.commandId!==retainedCommandId || !Number.isInteger(message.sequence)) return;
          socket.send(JSON.stringify({type:"event_ack",commandId:message.commandId,sequence:message.sequence}));
          if(message.phase==="end") {retainedCommandId=null;requestCommandState();}
          return;
        }
        if(Number.isInteger(message.sequence))socket.send(JSON.stringify({type:"event_ack",commandId:message.commandId,sequence:message.sequence}));
        if (Number.isInteger(message.sequence)) {
          receivedEvents.add(key);
          if (receivedEvents.size > 2048) receivedEvents.delete(receivedEvents.values().next().value);
        }
        if (message.command === "autoscan" && message.kind === "shortlist") {
          message.expiresAt = Date.now() + 120000;
          autoShortlist = message;
        }
        addLiveModelResults(message);
        if (message.command === "autoscan" && message.kind === "batch") lastAutoBatch = message;
        if (currentRound?.id === message.commandId) {
          message.roundNumber = currentRound.number;
          if (message.phase === "error") {
            currentRound.errorCode = message.code;
            currentRound.error = message.message || message.code;
          }
          if (message.kind === "batch") currentRound.results = message.results || [];
          if (message.kind === "target") {
            currentRound.results = [{ mac: message.targetMac, ...message.position, status: message.message }];
            currentRound.resultMessage = message.message;
          }
          currentRound.status = message.message || (message.phase === "start" ? "Running" : currentRound.status);
          if (message.phase !== "end") publishFocusQueue();
        }
        commandHistory.push(message);
        broadcast(message);
        clearTimeout(activeCommandTimer);
        activeCommandTimer = setTimeout(finishTimedOutCommand, COMMAND_TIMEOUT_MS);
        if (message.phase === "end") {
          if (activeCommandName==="autoscan" || activeCommandName==="focus") {
            finishScanRound(message);
            publishFocusQueue();
          }
          pendingControl = null;
          activeCommandId = null;
          publishCommandLock();
          clearTimeout(activeCommandTimer);
          activeCommandTimer = null;
          dispatchQueuedFocus();
        }
        return;
      }

      if (message.type === "log") {
        const text =
          typeof message.message === "string"
            ? message.message.slice(0, 500)
            : "ESP32 sent a log message.";

        logToUi(text, "ESP32");
        return;
      }

      if (
        message.type === "node_status" ||
        message.type === "rssi_optimization"
      ) {
        broadcast(message);
        logToUi(`ESP32 update: ${JSON.stringify(message)}`, "ESP32");
        return;
      }
      if (message.type === "mesh_channel" &&
          Number.isInteger(message.meshChannel) && message.meshChannel >= 1 &&
          message.meshChannel <= 13 &&
          Number.isInteger(message.routerChannel) && message.routerChannel >= 0 &&
          message.routerChannel <= 13) {
        meshChannelStatus = message;
        broadcast(message);
        logToUi(`Mesh channel ${message.meshChannel}; hotspot channel ${message.routerChannel || "unknown"}.`, "ESP32");
      }
    } catch {
      logToUi("Ignored unrecognized message from ESP32-S3.", "ESP32");
    }
  });

  socket.on("close", () => {
    operators.delete(socket);
    if (role === "device" && deviceSocket === socket) {
      deviceSocket = null;
      deviceReady = false;
      meshChannelStatus = null;
      logToUi("ESP32-S3 disconnected.");
      broadcast({ type: "device_connection", connected: false });
      markNetworkStatusStale();
    }
  });
});

function logToUi(message, source = "BACKEND") {
  console.log(message);

  const entry = {
    type: "log",
    source,
    message,
    timestamp: new Date().toISOString()
  };

  recentLogs.push(entry);

  if (recentLogs.length > MAX_RECENT_LOGS) {
    recentLogs.shift();
  }

  broadcast(entry);
}

function broadcast(message) {
  const data = JSON.stringify(message);

  for (const client of operators) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(data);
    }
  }
}

function sendText(res, statusCode, text) {
  res.writeHead(statusCode, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(text);
}

if(activeCommandId)activeCommandTimer=setTimeout(finishTimedOutCommand,COMMAND_TIMEOUT_MS);
server.listen(PORT, HOST, () => {
  const actualPort = server.address().port;
  const discovery = require("node:dgram").createSocket("udp4");
  discovery.on("error", error => console.warn("Dashboard discovery:",error.message));
  discovery.on("message", (packet, peer) => {
    const match = /^RDL-ROOT\/1 ([0-9a-f]{1,8})$/.exec(packet.toString("ascii"));
    if (match && peer.port===3001) discovery.send("RDL-PC/1 "+match[1],peer.port,peer.address);
  });
  discovery.bind(actualPort,HOST);
  logToUi(`Backend running on port ${actualPort}.`);
  logToUi(`Open http://127.0.0.1:${actualPort} on this PC.`);
});
