const http = require("node:http");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const run = promisify(execFile);

function parseWifiList(text) {
  const networks = new Map();
  let current;
  for (const line of text.split(/\r?\n/)) {
    const ssid = line.match(/^\s*SSID\s+\d+\s*:\s*(.*)$/i);
    if (ssid) { current = ssid[1].trim(); continue; }
    const channel = line.match(/^\s*Channel\s*:\s*(\d+)/i);
    if (current && channel && Number(channel[1]) >= 1 && Number(channel[1]) <= 13) {
      if (!networks.has(current)) networks.set(current, { ssid: current, channels: [] });
      const channels = networks.get(current).channels;
      if (!channels.includes(Number(channel[1]))) channels.push(Number(channel[1]));
    }
  }
  return [...networks.values()].sort((a, b) => a.ssid.localeCompare(b.ssid));
}

function createRootControl({ rootPort = Number(process.env.ROOT_HTTP_PORT || 80), wifiScan } = {}) {
  let session = null;
  let queue = Promise.resolve(), queued = 0;
  const send = (res, status, data) => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(data));
  };
  const fail = (status, message) => Object.assign(new Error(message), { status });
  async function read(req) {
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) {
      body += chunk;
      if (Buffer.byteLength(body) > 1024) throw fail(413, "Request too large.");
    }
    try { return JSON.parse(body); } catch { throw fail(400, "Expected JSON."); }
  }
  function exchange(connection, method, target, data) {
    if (queued >= 8) return Promise.reject(fail(429, "Too many pending root requests."));
    ++queued;
    const task = queue.then(() => new Promise((resolve, reject) => {
      const body = data === undefined ? undefined : JSON.stringify(data);
      const request = http.request({ hostname: connection.ip, port: rootPort, path: target, method,
        agent: false, headers: { "X-Root-Key": connection.key, Connection: "close",
          ...(body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {}) }
      }, response => {
        let raw = "";
        response.setEncoding("utf8");
        response.on("data", chunk => {
          raw += chunk;
          if (Buffer.byteLength(raw) > 64 * 1024) response.destroy(fail(502, "Root response too large."));
        });
        response.on("error", reject);
        response.on("end", () => {
          try {
            const value = JSON.parse(raw);
            if (response.statusCode >= 400) reject(fail(response.statusCode, value.error || "Root rejected request."));
            else resolve({ status: response.statusCode, value });
          } catch (error) { reject(error.status ? error : fail(502, "Root returned invalid JSON.")); }
        });
      });
      const timer = setTimeout(() => request.destroy(fail(504, "Root unreachable. Check Wi-Fi, AP selection and IP; measurements temporarily stop mesh Wi-Fi.")), 4000);
      request.on("close", () => clearTimeout(timer));
      request.on("error", error => reject(error.status ? error : fail(502, "Cannot reach root. Check its IP and your Wi-Fi connection.")));
      request.end(body);
    }));
    queue = task.catch(() => {}).finally(() => { --queued; });
    return task;
  }
  return async function handle(req, res) {
    const url = new URL(req.url, "http://localhost");
    if (!url.pathname.startsWith("/api/root/")) return false;
    try {
      if (req.method === "GET" && url.pathname === "/api/root/wifi-networks") {
        let networks;
        if (wifiScan) networks = await wifiScan();
        else {
          if (process.platform !== "win32") throw fail(501, "Wi-Fi list is available on Windows; enter the SSID manually.");
          const { stdout } = await run("netsh.exe", ["wlan", "show", "networks", "mode=bssid"], { windowsHide: true, timeout: 8000, maxBuffer: 256 * 1024 });
          networks = parseWifiList(stdout);
        }
        send(res, 200, { networks, source: "PC", note: "PC-visible 2.4 GHz candidates. Root reception may differ. For hidden networks or an empty list, type the SSID. Windows may require Location permission." });
        return true;
      }
      if (req.method === "POST" && url.pathname === "/api/root/connect") {
        const data = await read(req);
        const octets = typeof data.ip === "string" && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(data.ip) ? data.ip.split(".").map(Number) : [];
        if (octets.length !== 4 || octets.some(n => n > 255) ||
            !(octets[0] === 10 || octets[0] === 127 || octets[0] === 192 && octets[1] === 168 || octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31))
          throw fail(400, "Enter the root's private IPv4 address, for example 10.17.1.1.");
        if (typeof data.key !== "string" || !data.key.length || data.key.length > 64 || /[\r\n\0]/.test(data.key))
          throw fail(400, "Enter the mesh Wi-Fi password.");
        const candidate = { ip: octets.join("."), key: data.key };
        const result = await exchange(candidate, "GET", "/api/status");
        session = candidate;
        send(res, 200, result.value); return true;
      }
      if (req.method === "DELETE" && url.pathname === "/api/root/connect") {
        session = null; send(res, 200, { disconnected: true }); return true;
      }
      if (!session) throw fail(409, "Connect to the root first.");
      const routes = {
        "GET /api/root/status": "/api/status", "GET /api/root/logs": "/api/logs",
        "GET /api/root/node-logs": "/api/node-logs", "POST /api/root/node-logs": "/api/node-logs",
        "POST /api/root/settings": "/api/settings"
      };
      let target = routes[`${req.method} ${url.pathname}`];
      if (!target) throw fail(404, "Unknown root API route.");
      if (target === "/api/logs") {
        const after = url.searchParams.get("after") || "0";
        if (!/^\d{1,10}$/.test(after) || Number(after) > 0xffffffff) throw fail(400, "Invalid log cursor.");
        target += `?after=${after}`;
      }
      const body = req.method === "POST" ? await read(req) : undefined;
      const result = await exchange(session, req.method, target, body);
      send(res, result.status, result.value);
    } catch (error) { send(res, error.status || 503, { error: error.status ? error.message : "Wi-Fi list unavailable. Enter the SSID manually; check Windows Wi-Fi and Location permissions." }); }
    return true;
  };
}
module.exports = { createRootControl, parseWifiList };
