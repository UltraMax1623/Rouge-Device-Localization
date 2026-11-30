const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs"), os = require("node:os");
const { WebSocket } = require("ws");

const directory=fs.mkdtempSync(path.join(os.tmpdir(),"rouge-channel-test-"));
const server = spawn(process.execPath, [path.join(__dirname, "server.js")], {
  cwd: __dirname,
  env: { ...process.env, PORT: "0", COLLECTION_DATA_DIR:directory },
  stdio: ["ignore", "pipe", "pipe"]
});
const sockets = [];
const discovery = require("node:dgram").createSocket("udp4");
let discovered = false, relayed = false;
discovery.once("error", finish);
discovery.once("message", packet => {
  if (packet.toString() !== "RDL-PC/1 1abc") return finish(new Error("Bad discovery response"));
  discovered = true;
  if (relayed) finish();
});
const timeout = setTimeout(() => finish(new Error("WebSocket test timed out")), 5000);
let finished = false;
let startupOutput = "";
let started = false;

function finish(error) {
  if (finished) return;
  finished = true;
  clearTimeout(timeout);
  for (const socket of sockets) socket.terminate();
  try { discovery.close(); } catch {}
  server.kill();
  if (error) {
    console.error(error);
    process.exitCode = 1;
  } else console.log("PASS dashboard discovery and mesh channel status");
}

server.once("error", finish);
server.stdout.on("data", output => {
  startupOutput += output.toString();
  const match = startupOutput.match(/Backend running on port (\d+)\./);
  if (!match || started) return;
  started = true;
  discovery.bind(3001, "127.0.0.1", () => discovery.send("RDL-ROOT/1 1abc", Number(match[1]), "127.0.0.1"));
  const base = `ws://127.0.0.1:${match[1]}`;
  const ui = new WebSocket(`${base}/ws?role=ui`);
  sockets.push(ui);
  ui.once("open", () => {
    const device = new WebSocket(
      `${base}/ws?role=device`
    );
    sockets.push(device);
    device.once("open", () => device.send(JSON.stringify({
      type: "mesh_channel", meshChannel: 11, routerChannel: 11
    })));
    device.once("error", finish);
  });
  ui.on("message", data => {
    const message = JSON.parse(data.toString());
    if (message.type !== "mesh_channel") return;
    try {
      assert.equal(message.meshChannel, 11);
      assert.equal(message.routerChannel, 11);
      relayed = true;
      if (discovered) finish();
    } catch (error) { finish(error); }
  });
  ui.once("error", finish);
});
