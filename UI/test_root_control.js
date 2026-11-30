const assert = require("node:assert/strict");
const http = require("node:http");
const { createRootControl, parseWifiList } = require("./root-control");

(async () => {
  assert.deepEqual(parseWifiList(`SSID 1 : Lab\n Channel : 6\n Channel : 11\nSSID 2 : 5GHz\n Channel : 36\nSSID 3 : Lab\n Channel : 6\nSSID 4 : <script>\n Channel : 1`),
    [{ ssid: "<script>", channels: [1] }, { ssid: "Lab", channels: [6, 11] }]);
  let captured, mode = "normal";
  const root = http.createServer(async (req, res) => {
    let raw = ""; for await (const chunk of req) raw += chunk;
    captured = { url: req.url, key: req.headers["x-root-key"], method: req.method, body: raw && JSON.parse(raw) };
    res.setHeader("Content-Type", "application/json");
    if (req.headers["x-root-key"] !== "test-key") { res.writeHead(401); return res.end('{"error":"Incorrect mesh password"}'); }
    if (mode === "busy") { res.writeHead(409); return res.end('{"error":"Root busy"}'); }
    if (mode === "bad-json") return res.end("not JSON");
    res.end(JSON.stringify(req.url === "/api/status" ? { bootId: 5, nodes: [{ board: 1 }], serverIP: "192.168.1.9" } : { saved: true }));
  });
  await new Promise(resolve => root.listen(0, "127.0.0.1", resolve));
  const handler = createRootControl({ rootPort: root.address().port, wifiScan: async () => [{ ssid: "Lab", channels: [6] }] });
  const pc = http.createServer(async (req, res) => { if (!await handler(req, res)) { res.writeHead(404); res.end(); } });
  await new Promise(resolve => pc.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${pc.address().port}/api/root/`;
  async function call(path, method = "GET", body) {
    const response = await fetch(base + path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, value: await response.json() };
  }
  try {
    assert.equal((await call("status")).status, 409);
    assert.equal((await call("wifi-networks")).value.networks[0].ssid, "Lab");
    for (const ip of ["8.8.8.8", "127.0.0.1/evil", "192.168.1.999", "localhost", "10.0.0.1:3000"])
      assert.equal((await call("connect", "POST", { ip, key: "test-key" })).status, 400);
    assert.equal((await call("connect", "POST", { ip: "127.0.0.1", key: "bad" })).status, 401);
    assert.equal((await call("status")).status, 409);
    const connection = await call("connect", "POST", { ip: "127.0.0.1", key: "test-key" });
    assert.equal(connection.status, 200); assert.equal(connection.value.bootId, 5);
    assert(!JSON.stringify(connection.value).includes("test-key"));
    await call("logs?after=123"); assert.equal(captured.url, "/api/logs?after=123");
    assert.equal((await call("logs?after=-1")).status, 400);
    assert.equal((await call("logs?after=4294967296")).status, 400);
    const settings = { wifiSsid: "Lab's $(literal)", wifiPassword: "private-pass" };
    assert.equal((await call("settings", "POST", settings)).status, 200);
    assert.deepEqual(captured.body, settings); assert.equal(captured.key, "test-key");
    await call("node-logs", "POST", { board: 3 }); assert.deepEqual(captured.body, { board: 3 });
    mode = "busy"; assert.equal((await call("settings", "POST", { serverIP: "10.0.0.2" })).status, 409);
    mode = "bad-json"; assert.equal((await call("status")).status, 502);
    mode = "normal";
    assert.equal((await call("settings", "POST", { long: "x".repeat(1100) })).status, 413);
    await call("connect", "DELETE"); assert.equal((await call("status")).status, 409);
    console.log("PASS root HTTP proxy authentication, settings, log cursors, Wi-Fi list, errors and disconnect");
  } finally { pc.closeAllConnections(); root.closeAllConnections(); await Promise.all([new Promise(r => pc.close(r)), new Promise(r => root.close(r))]); }
})().catch(error => { console.error(error); process.exitCode = 1; });
