# Rogue Device Localization

## Upload the root and normal nodes

Install the ESP32 Arduino board package and painlessMesh with its dependencies.
The current code targets ESP32 core 3.3.12 and painlessMesh 1.5.7. Select your
actual board and port. The root is a normal ESP32 and always station 01: select its actual
ESP32 board model for the root upload. ESP32-S3 is also supported when selected. Use Serial Monitor at 115200 baud. ESP32-S3 native USB
may require USB CDC On Boot enabled.

Keep the repository folders together: both upload sketches include firmware
from `shared/`, which uses the protocol headers in `root_node/`.

| Board | Sketch | BOARD_NUMBER | Station MAC | AP MAC |
| --- | --- | --- | --- | --- |
| Root | `root_node/root_node.ino` | `0x01` | `44:33:22:11:00:01` | `54:44:33:22:11:01` |
| Normal 2 | `normal_node/normal_node.ino` | `0x02` | `44:33:22:11:00:02` | Factory AP MAC |
| Normal 3 | `normal_node/normal_node.ino` | `0x03` | `44:33:22:11:00:03` | Factory AP MAC |
| Normal 4 | `normal_node/normal_node.ino` | `0x04` | `44:33:22:11:00:04` | Factory AP MAC |

Upload the root sketch once. For each normal board, change `BOARD_NUMBER` in
its sketch before uploading. Never give two powered boards the same station
MAC. Normal boards retain their factory AP identity; painlessMesh uses both
AP and station interfaces. Only the root receives a custom AP address.
The approved `54` prefix is unicast; the originally requested `55` prefix is
multicast and unsuitable for an interface MAC.

### AsyncTCP mesh listener on restart

For AsyncTCP 3.6.1, apply [the mesh port reuse patch](tools/asynctcp-mesh-port-reuse.patch)
to the AsyncTCP library selected by Arduino before compiling. From that library's
folder, run the following commands, substituting your project path.

```powershell
git apply --check "D:/Code/Rouge Device Localization/tools/asynctcp-mesh-port-reuse.patch"
git apply "D:/Code/Rouge Device Localization/tools/asynctcp-mesh-port-reuse.patch"
```

The patch lets the mesh listener reopen TCP port 5555 after a measurement while
old connections are in TIME_WAIT. Rebuild and upload the root first to verify the
fix, then rebuild the normal-node firmware with the same library.

## Dashboard

### Live PC model comparison

Use **Configure → Measured square** with a side of **1, 2, or 3 m**, then run
**Auto Scan**, **Focus**, or **Sniff**. In **PC model comparison**, Ridge, k-NN,
Random Forest, Small MLP, and Weighted Grid use the same per-window RSSI means
in board order 01–04. The PC uses complete four-receiver windows and averages
each model's positions across valid windows. An Auto Scan batch requires at
least three packets per receiver. The comparisons do not change map positions.

This requires the updated root firmware and PC server. The bundled model data
lets the server run inference in Node.js. The initial regressors were trained
on 2,250 labeled capture windows from 1–3 m squares, including 53 measured
windows. To train on a new collection with the same CSV columns and split,
run `python ml/export_pc_models.py --csv path/to/windows.csv` and restart the
server. Export requires NumPy and scikit-learn.

Run `npm ci --prefix UI`, then `npm start --prefix UI`. Open
`http://127.0.0.1:3000` on the backend PC. On Windows, you can also run
`tools/Start Dashboard.cmd` after installing dependencies. If the PC IP
changes, set the new address on the root with `serverIP <IPv4>`.

## Wireless settings and logs

`tools/Start Dashboard.cmd` now opens two PC-hosted pages: the existing
workspace at `http://127.0.0.1:3000/` and root control at
`http://127.0.0.1:3000/root`. Stop an older running backend before relaunching.
All HTML, Wi-Fi enumeration, log presentation and downloads run on the PC.
The root serves only a small authenticated HTTP JSON API on port 80.

Upload the updated sketches to the root and normal nodes once, keeping each
normal node's BOARD_NUMBER unique. **Root only:** select **Partition Scheme →
Huge APP (3MB No OTA/1MB SPIFFS)** for a 3,145,728-byte app partition on a
4 MB ESP32. It has no second app slot for OTA. **Normal nodes keep the default
partition**, with a 1,310,720-byte app capacity on the tested ESP32 board.
The root no longer fits the default app partition. Changing partition layouts
can invalidate old filesystem contents; this feature stores no HTML in SPIFFS.
Network settings persist in NVS.

Build both sketches without flashing them:

```powershell
.\tools\build-firmware.ps1 -ArduinoCli 'D:\App_files\Arduino IDE\resources\app\lib\backend\resources\arduino-cli.exe'
# Optionally: -Role root / -Role normal, or -Board esp32:esp32:esp32s3.
```

The helper applies Huge APP to root and default partitions to normal nodes.
Compiler RAM percentages cover static globals; runtime heap is additional.

Verified full builds on 2026-11-23 with ESP32 Arduino core 3.3.12 and the
`esp32:esp32:esp32` board target:

| Firmware | App partition | Flash used | Static RAM used |
| --- | --- | --- | --- |
| Root (four-board setup) | Huge APP, 3,145,728 bytes | 1,350,655 bytes (42.94%) | 73,776 / 327,680 bytes (22.51%) |
| Normal node | Default, 1,310,720 bytes | 1,079,051 bytes (82.33%) | 63,904 / 327,680 bytes (19.50%) |

Both linked builds, dashboard HTTP/WebSocket tests, host log-buffer/mesh
protocol/calibration tests, and desktop/mobile browser checks passed.
These checks use mock peers and do not replace testing on the physical mesh;
no board was flashed as part of this change.

### Connecting

Connect the PC directly to the root's `MeshNetwork` AP, BSSID
`54:44:33:22:11:01`. In the root-control page, enter **10.17.1.1** and the
existing mesh Wi-Fi password, then click **Connect**. Alternatively, keep
the PC on the router/hotspot and enter the root's router-assigned station IP.
Management works even when the root's backend WebSocket is disconnected.

Installed painlessMesh 1.5.7 derives each AP IP from its node ID. The root's
fixed MAC gives node ID `0x33221101` and AP address `10.17.1.1`, stable across
reboots and mesh restarts without overriding `softAPConfig()`. The router
DHCP address is separate and may change.

All nodes advertise the same mesh SSID. Joining an arbitrary node's AP does
not route ordinary PC HTTP traffic to root: painlessMesh routes its own
messages, not general IP traffic. Check that the PC's Wi-Fi gateway is
10.17.1.1. If another AP is selected, use BSSID-specific connection support,
temporarily connect with the other nodes powered off, or use root's router
IP. A PC with one Wi-Fi adapter may leave the router when joining the mesh.
Rejoin the router to use the backend through its router-side PC address.

### What each control actually does

| Control | Action |
| --- | --- |
| Connect | PC proxy authenticates to root HTTP using the mesh password. The key stays in PC-server memory until disconnect/restart. |
| Save server IP | Root validates IPv4, writes the existing `backend/host` NVS setting and reconnects its WebSocket to that PC address on port 3000. UART `serverIP` uses the same setting. |
| Refresh Wi-Fi list | PC runs `netsh wlan show networks mode=bssid` and lists candidates on channels 1..13. It does not scan/switch the root radio. |
| Save Wi-Fi and reconnect | Root atomically saves router SSID/password in NVS, acknowledges HTTP, then reconnects its station. Existing channel discovery and coordinated mesh migration find the new hotspot's channel. Mesh credentials and AP identity stay unchanged. |
| Root | Firmware buffers root logs continuously; PC polls new entries every second while connected, even while another source is displayed. |
| All nodes + Fetch logs | Root sends an on-demand painlessMesh request to every normal node. The page combines their recent replies with root history and shows received/waiting/unavailable per node. |
| Select node + Fetch logs | Only the selected normal node is requested. Root checks the reply's request ID, board and known peer identity. |
| Clear view | Clears the PC display, leaving firmware history and settings intact. |
| Download logs | Browser downloads the currently filtered log view as text. |
| Disconnect | Stops polling and removes the API key from the PC-server session; does not disconnect root Wi-Fi. |

On a new root, select the hotspot in Root Control and save its credentials. When
changing hotspots, the root replies before switching. Reachable peers receive
the channel change. A missing peer can rejoin later by searching for the root.
The PC dashboard can connect as soon as the root has a hotspot IP, while peers
are still rejoining. Root Control shows the current connection stage and elapsed time.

Run the dashboard on the same LAN as the root. The root remembers the channel
and verified dashboard address per hotspot. It can discover the PC using UDP
port 3000 if the address changes. If the hotspot blocks broadcasts, enter the
PC's LAN address in Root Control. The dashboard WebSocket uses TCP port 3000.


Wi-Fi list visibility is the PC's, not the root's. Windows Wi-Fi/Location
permissions and localized netsh output can affect enumeration; manual SSID
entry is always available, including hidden networks. The selected router
must be 2.4 GHz and reachable from the root. The mesh itself is rejected as
an external router. Router passwords can be empty for open Wi-Fi, 8..63 bytes
for a passphrase or 64 hex digits for a WPA key; SSIDs must be 1..32 bytes.
Saved router passwords are never returned. Save success confirms storage,
not association: check the Wi-Fi/backend badges. Wrong router credentials
can be corrected through the unchanged root mesh AP.

Each board retains **48 lines**, truncated to 159 characters. Normal-node
fetches return the **latest 12 lines**, not an ongoing stream. PC history is
bounded to 2,000 records and deduplicated by board, boot ID and sequence.
Timestamps are per-node uptime; firmware history clears on reboot and older
lines are overwritten. Shared application/connection logs are captured;
ROM bootloader and third-party direct UART output are not captured.

Settings changes and new node fetches return busy while measurement,
calibration, migration or another log fetch is active. Node transmission
pauses during busy radio phases. Fetches retry for up to 20 seconds, then
show unavailable nodes. Measurements stop the mesh AP; channel changes may
also disconnect the PC. Root polling automatically retries after access
returns. Settings writes are not automatically replayed after an uncertain
connection failure; check saved settings before retrying.

### HTTP request path

```text
PC browser: localhost:3000/root
  -> local PC proxy: /api/root/*
  -> root JSON HTTP API: port 80, X-Root-Key = mesh password
  -> selected normal nodes: on-demand painlessMesh log requests
```

This direct management path does not depend on the saved `serverIP` or the
existing dashboard WebSocket. The PC proxy avoids browser CORS issues. Both
PC pages retain the backend's local-operator access restriction. Management
uses HTTP on the trusted Wi-Fi network, not HTTPS.

| Root endpoint | Purpose/body |
| --- | --- |
| GET `/api/status` | Network summary, public settings and configured nodes. |
| POST `/api/settings` | `{"serverIP":"192.168.1.100"}` **or** `{"wifiSsid":"Example","wifiPassword":"example-pass"}` as separate transactions. |
| GET `/api/logs?after=0` | Up to 12 entries, oldest/latest/next cursor and boot ID. Reset cursor when boot changes. |
| POST `/api/node-logs` | `{"board":0}` requests all normal nodes; `{"board":3}` requests one. Returns request ID. |
| GET `/api/node-logs` | Results and per-node status for the current request. |

The root handles one bounded HTTP request at a time with small nonblocking
reads/writes, and closes its listener during timing-critical radio phases.

The Data Collection tab shows three sample windows and RSSI estimates.
Switch to `codex/data-collection` for live capture, CSV export, and training.
Keep the complete `data/` directory in a separate backup.

## Commands on the root

The current setup is four boards: root 01 and normal nodes 02, 03, and 04.
`TEST_BOARD_COUNT` controls the root's station table. No round starts
on a timer anymore. Open the root Serial Monitor at **115200 baud** with
**Newline** or **Both NL & CR**, wait for all peers and three seconds of mesh
stability, then enter:

```text
conf
sniff 443322110010
```

`conf` runs the existing board-to-board measurement round. The root builds
and distributes the station table, waits for each ready reply, schedules a
shared start, runs the four-second slots, reconnects, and collects reports.
Three boards take 12 seconds of measurement, plus control/reconnection time.

`sniff <12-hex-MAC>` runs this two-stage process automatically:

1. The root distributes the target and a channel-discovery round. After the
   ready/start handshake, every board stops mesh communication and hops its
   locally permitted 2.4 GHz channels for **10 seconds**, dwelling 200 ms per
   channel. Country settings determine the supported scan range (up to 13).
2. All boards reconnect to the mesh and send target packet counts per channel.
   The root selects the channel with the most target observations. A silent
   or unheard target produces an error and stops the operation.
3. After at least three seconds for ACK delivery and mesh settling, the root
   distributes that detected channel in a fresh, validated round. Every board
   acknowledges it before the synchronized start.
4. Every board stops the mesh and listens for the target on that one channel
   for **20 seconds**, then reconnects and sends averaged RSSI, sample count,
   model parameters, and estimated distance to the root.
5. Steps 3–4 repeat until **three fixed-channel capture cycles** finish,
   using the detected channel for each cycle. Boards reconnect/report between
   cycles. Input stays locked throughout the sequence. The root prints cycle
   numbers and report counts, then one **average-distance table per board**.
   It takes the arithmetic mean of valid cycle distances and prints the
   contributing count (for example `2/3`). Failed captures and null/no-report
   values are excluded;
   no valid cycles means `unavailable`.

Discovery and every capture cycle retain the 10-second synchronized start
lead and three-second radio preparation. There are **60 seconds of target
capture**, plus the initial 10-second discovery, start leads, ACK/settling
intervals and mesh reconnection/report collection. Keep the phone generating
Wi-Fi traffic until the final average appears. Input is never unlocked between
cycles. A control/network failure may stop the sequence with an error. Radio observations
infer the target channel; a moving/hopping target may change channels before
capture. A passive scan cannot find a target that never transmits during it.
Use the actual over-the-air transmitter MAC, including any randomized MAC.
Use an external, actively transmitting target: participating sensor boards
stop their mesh transmissions during discovery/capture, so sniffing one of
their own station/AP MACs normally produces no samples.
ESP32 capture is 2.4 GHz; 5/6 GHz traffic cannot be measured.

An optional known-channel shortcut is `sniff <12-hex-MAC> <channel 1..13>`.
It skips discovery and is subject to each board's Wi-Fi country limits.
Examples use real MAC-shaped values; substitute the actual target address.

All other user input is rejected with `[ERROR] Round running: user input
disabled until completion` while configuration, discovery, capture,
reconnection, result collection, or channel redistribution is active. Busy
commands are discarded, including partial lines spanning the end of a round.
Malformed commands/overlong lines produce errors. Normal-board serial input
cannot start rounds; enter commands on root 01 only. A rejected command must
be entered again; it is never queued.

Ready replies retry once per second with a 30-second timeout; reports retry
until acknowledged or 120 seconds elapse. Root logs identify missing ready
stations and report timeouts. Failed mesh starts retry every five seconds
outside radio capture, resuming preserved result exchange after recovery.
No router or internet connection is required.

## Built-in LED mode indicator

| State | RGB color (S3 / RGB boards) | LED pattern |
| --- | --- | --- |
| Mesh / reconnecting / reporting, without a broadcast | Green | Steady on |
| Mesh application broadcast queued by this board | Cyan | Fast blink: 60 ms on/off for 600 ms after each send |
| Configuration / waiting / scheduled start | Yellow | Slow blink: 500 ms on, 500 ms off |
| Channel discovery (`scan`) | Purple | 200 ms on, 200 ms off |
| Measurement radio active (`sniff`) | Blue | Two short flashes every 2 seconds |
| Mesh unavailable outside measurement, or failed controller | Red | Three short flashes every 2 seconds |

Broadcast activity is local to the sender; receiving a broadcast leaves the
mesh LED steady. Configuration, discovery and measurement patterns take precedence
over broadcast activity. The activity burst indicates an accepted/queued
application broadcast, not confirmed radio delivery. Internal painlessMesh
beacons, topology traffic, relaying, and direct reports/ACKs do not trigger it.
The round protocol sends preparation/start controls over the mesh and
sends results directly. The operation-specific LED pattern takes precedence
during controls; reporting uses steady mesh LEDs; a mesh-mode application
`mesh.sendBroadcast(...)` activates the fast burst. No extra traffic is added.

`shared/mode_indicator.h` uses the selected board's `RGB_BUILTIN` for a
built-in RGB LED, on S3/RGB boards. The normal ESP32 root uses its monochrome LED.
If your S3 LED data pin differs from
the board variant, define `MODE_RGB_PIN` (for example `38`) above the shared
firmware include in the root sketch. The standard S3 variant defaults to
GPIO 48; use the actual board's pin. Color changes take effect even when the
LED stays on across a mode change. Brightness is limited to 16/255.

Non-RGB boards use `LED_BUILTIN`, falling back to GPIO 2, with the same blink
patterns. Define `MODE_LED_PIN` and/or `MODE_LED_ACTIVE_LOW 1` for another
monochrome LED or active-low wiring. The indicator is nonblocking.
The measurement pattern covers radio preparation and the capture window;
it does not indicate capture of the target rogue device.

## Results and calibration

After each measurement round, every normal node sends its MAC-distance
readings in the existing acknowledged result report. With four boards,
`Distances` contains three target station MAC keys, excluding the reporter.
Distances are estimated in metres from averaged RSSI using the same formula
as `Localization/Localization.ino`:

```cpp
pow(10.0, (A - rssi) / (10.0 * n))
```

Edit the global `A = -60.0` and `n = 2.0` in `shared/node_firmware.h` to
calibrate the model. Each board snapshots its globals when a round is
configured; changing them mid-round does not change that report. Use finite
values and `n > 0`. Reports include the sender's `A` and `n`.

The root stores its own readings and incoming node readings in these globals:

```cpp
// Reporter station MAC -> target station MAC -> metres (or null).
roundDistanceReports["44:33:22:11:00:02"]["44:33:22:11:00:01"];
// Latest cycle's full target-capture reports, keyed by reporting station MAC.
sniffReports;
// Three cycles retained separately: cycle string -> reporter MAC -> full report.
sniffCycleReports;
// Final arithmetic mean: reporter MAC -> target MAC -> mean metres or null.
sniffAverageDistances;
// How many valid cycles contributed to each reporter's mean.
sniffAverageCounts;
// Full channel-discovery reports, retained across the fixed-channel stage.
channelDiscoveryReports;
// Last channel selected by root discovery (0 if no channel found).
true_channel;
// Round identifier associated with the table.
distanceReportRoundId;
// This board's own target-MAC -> metres readings.
macDistances;
```

These tables are cleared for a new round and filled as results become
available. Missing node reports remain absent; unheard targets have `null`
distance and print `unavailable`, never zero metres. The root validates
the sender identity, target keys, and distance consistency before accepting
a report. The dashboard displays the returned readings and report status.

The current three-board setup prints three tables with two target rows each.
The four-board example above illustrates the optional larger setup. The root
is always 01.
The original RSSI/count reports remain in `roundReports`. Re-upload both
sketches so all boards use the updated report format.

See `root_node/TIME_SLICING.md` for the measurement protocol and hardware checks.
`Localization/Localization.ino` and its transmitter subfolder are separate,
older standalone RSSI/distance experiments. Position calculation and an extended PC control interface remain unfinished.
Target sniffing and the two root serial commands are implemented.

## Before the first hardware test

- Upload root station 01 and normal stations 02 and 03 with unique numbers.
  Keep `TEST_BOARD_COUNT` equal to the number of powered test boards (currently 3).
- Select the actual board and port for every upload; select the normal ESP32 board model for the
  current root. Use USB CDC On Boot if required for its native USB serial output,
  open the monitor at 115200 baud with Newline, and reset to see startup messages.
- Keep all boards near one another initially, powered by stable USB supplies.
  An indirect mesh route does not guarantee a direct RSSI measurement; an
  unheard transmitter is shown as unavailable.
- Verify printed station/AP identities, then enter `conf` and look for one `Ready:`
  line for each normal station, then `All stations ready; start in 10000 ms`.
- Expect the mesh to disconnect during measurement and reconnect afterward.
  Check all three result tables and run several rounds to test restart behavior.
- RGB uses the selected S3 variant's data pin; override `MODE_RGB_PIN` if your
  hardware uses a different pin. A power indicator LED is not software driven.
- RSSI distances require calibration of `A` and `n`; matching boards and
  antenna placement improve comparison. This is an estimate, not a precise
  geometric distance measurement.

Start-control delivery and clock alignment still need real-board validation.
The protocol retries control messages and uses timing guards, but does not
provide an atomic guarantee that every board starts during a network fault.
A permanently unreachable report can hold collection for up to 120 seconds;
the root then prints the partial tables. Board-level radio timing, USB/RGB
wiring, power stability, and repeated reconnection cannot be proven by host
checks or firmware compilation alone.
