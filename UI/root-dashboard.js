(() => {
  const $ = id => document.getElementById(id);
  let connected = false, polling = false, saving = false, rootBoot = null, cursor = 0, requestId = null;
  let records = [], seen = new Set(), received = new Set(), status = null, generation = 0;
  const message = (id, text, error = false) => { $(id).textContent = text; $(id).classList.toggle("error", error); };
  async function api(path, method = "GET", data) {
    const response = await fetch(`/api/root/${path}`, { method, cache: "no-store",
      ...(data === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) }) });
    const value = await response.json();
    if (!response.ok) throw Error(value.error || "Request failed.");
    return value;
  }
  function controls() {
    const locked = !connected || saving || status?.busy;
    $("saveServer").disabled = locked; $("saveWifi").disabled = locked;
    const modelUnavailable = !Number.isFinite(status?.A) || !Number.isFinite(status?.n);
    $("modelA").disabled = !connected || saving || modelUnavailable;
    $("modelN").disabled = $("modelA").disabled;
    $("saveModel").disabled = locked || modelUnavailable;
    $("fetchLogs").disabled = !connected || saving || requestId !== null;
    $("disconnectButton").disabled = !connected;
  }
  function tags(id, labels) {
    $(id).replaceChildren(...labels.map(text => { const span = document.createElement("span"); span.className = "tag"; span.textContent = text; return span; }));
  }
  function updateStatus(value) {
    if (Number.isFinite(value.A) && Number.isFinite(value.n)) {
      if (status?.A !== value.A && $("modelA").valueAsNumber === status?.A) $("modelA").value = value.A;
      if (status?.n !== value.n && $("modelN").valueAsNumber === status?.n) $("modelN").value = value.n;
      message("modelStatus", `Active on root · A = ${value.A} dBm · n = ${value.n} · ${value.modelSynced ? "Mesh synced" : "Waiting for mesh nodes"}`);
    } else {
      message("modelStatus", "Update the root firmware to enable manual A/n settings.");
    }
    status = value;
    tags("rootSummary", [value.busy ? "Root busy" : "Root ready", ...(value.linkStage ? [`${value.linkStage} · ${value.stageSeconds}s`] : []), `AP ${value.rootApIP}`, `Router ${value.stationIP}`,
      `Wi-Fi ${value.wifiConnected ? "connected" : "disconnected"}`, `Backend ${value.backendConnected ? "connected" : "disconnected"}`, `Channel ${value.meshChannel}`]);
    if (rootBoot !== value.bootId) {
      if (rootBoot !== null) message("logMessage", "Root restarted. Reading the new boot's history.");
      rootBoot = value.bootId; cursor = 0; requestId = null;
    }
    const nodeSelect = $("nodeSelect");
    const nodes = value.nodes.filter(node => node.board !== 1);
    const selected = nodeSelect.value;
    // Rebuilding the options while the native menu is open can dismiss it.
    if (nodeSelect.options.length !== nodes.length ||
        nodes.some((node, index) => nodeSelect.options[index].value !== String(node.board))) {
      nodeSelect.replaceChildren(...nodes.map(node => new Option("", String(node.board))));
      if (nodes.some(node => String(node.board) === selected)) nodeSelect.value = selected;
    }
    nodes.forEach((node, index) => {
      const option = nodeSelect.options[index];
      const label = `Node ${String(node.board).padStart(2, "0")}${node.online ? "" : " · offline"}`;
      if (option.text !== label) option.text = label;
    });
    controls();
  }
  function render() {
    const source = $("logSource").value;
    const output = $("logOutput");
    const boards = source === "all" ? (status?.nodes.map(node => node.board) ?? [1])
      : [source === "node" ? Number($("nodeSelect").value) : 1];
    output.classList.toggle("all-nodes", source === "all");
    const existing = [...output.children];
    const panels = boards.map(board => {
      const label = board === 1 ? "Root 01" : board ? `Node ${String(board).padStart(2, "0")}` : "Selected node";
      let panel = existing.find(child => child.dataset.board === String(board));
      if (!panel) {
        panel = document.createElement("section");
        panel.className = "log-panel";
        panel.dataset.board = board;
        const title = document.createElement("h3");
        title.textContent = label;
        const log = document.createElement("pre");
        log.className = "logs";
        log.tabIndex = 0;
        log.setAttribute("aria-label", `${label} log messages`);
        panel.append(title, log);
      }
      const log = panel.lastElementChild;
      const lines = records.filter(row => row.board === board).map(row =>
        `[boot ${row.bootId}] [${(row.uptimeMs / 1000).toFixed(3)}s] ${row.message}`);
      const content = lines.join("\n") || "No logs in this view yet.";
      if (log.textContent !== content) log.textContent = content;
      return panel;
    });
    if (panels.length !== existing.length || panels.some((panel, i) => panel !== existing[i])) {
      output.replaceChildren(...panels);
    }
    if ($("autoScroll").checked) {
      for (const panel of panels) panel.lastElementChild.scrollTop = panel.lastElementChild.scrollHeight;
    }
  }
  function append(snapshot) {
    for (const line of snapshot.lines) {
      const key = `${snapshot.board}:${snapshot.bootId}:${line.sequence}`;
      if (seen.has(key)) continue;
      seen.add(key); records.push({ ...line, board: snapshot.board, bootId: snapshot.bootId, key });
    }
    while (records.length > 2000) seen.delete(records.shift().key);
    render();
  }
  async function poll() {
    if (!connected || polling || saving) return;
    polling = true; const version = generation;
    try {
      const value = await api("status"); if (version !== generation) return;
      updateStatus(value);
      const logs = await api(`logs?after=${cursor}`); if (version !== generation) return;
      // A reboot between status and logs must not advance the old cursor.
      if (logs.bootId !== rootBoot) return; // Let the next status poll reset the cursor and pending request together.
      if (cursor && logs.oldest > cursor + 1) message("logMessage", "Some older root lines were overwritten while the connection was paused.");
      append(logs); cursor = logs.next;
      if (requestId !== null) {
        const result = await api("node-logs"); if (version !== generation) return;
        if (result.requestId !== requestId) { requestId = null; message("logMessage", "Log request replaced by another operator. Fetch again."); return; }
        tags("nodeResults", result.nodes.map(node => `Node ${String(node.board).padStart(2, "0")} · ${node.status}`));
        for (const node of result.nodes) {
          if (node.status === "received" && !received.has(node.board)) { append(node.logs); received.add(node.board); }
        }
        if (!result.waiting) { requestId = null; message("logMessage", "Fetch complete. Unavailable nodes did not respond within 20 seconds."); }
      }
      message("connectionMessage", "Direct HTTP connection active. Root logs refresh every second.");
    } catch (error) {
      message("connectionMessage", error.message + " Retrying automatically.", true);
    } finally { polling = false; controls(); }
  }
  $("connectForm").addEventListener("submit", async event => {
    event.preventDefault(); $("connectButton").disabled = true;
    const version = ++generation;
    connected = false; controls();
    try {
      const value = await api("connect", "POST", { ip: $("rootIp").value.trim(), key: $("rootKey").value });
      if (version !== generation) return;
      records = []; seen.clear(); received.clear(); rootBoot = null; requestId = null;
      connected = true; $("rootKey").value = "";
      $("serverIp").value = value.serverIP; $("wifiSsid").value = value.wifiSsid;
      $("modelA").value = value.A ?? "";
      $("modelN").value = value.n ?? "";
      message("modelMessage", "");
      updateStatus(value); message("connectionMessage", "Connected to root."); await poll();
    } catch (error) { message("connectionMessage", error.message, true); }
    finally { $("connectButton").disabled = false; controls(); }
  });
  $("disconnectButton").addEventListener("click", async () => {
    connected = false; ++generation; requestId = null; controls();
    try { await api("connect", "DELETE"); } catch {}
    $("rootKey").value = $("rootKey").defaultValue;
    message("modelStatus", "Connect to the root to load its current A/n values.");
    message("modelMessage", "");
    tags("rootSummary", ["Disconnected"]); message("connectionMessage", "Disconnected. API password cleared from the PC server session.");
  });
  async function save(id, data, success = "Saved on root. Reconnecting with the new settings; watch connection status.") {
    saving = true; controls();
    try { await api("settings", "POST", data); message(id, success); return true; }
    catch (error) { message(id, error.message + " If the reply was interrupted, reconnect and check the saved setting before retrying.", true); return false; }
    finally { saving = false; controls(); }
  }
  $("serverForm").addEventListener("submit", async event => { event.preventDefault(); await save("serverMessage", { serverIP: $("serverIp").value.trim() }); });
  $("modelForm").addEventListener("submit", async event => {
    event.preventDefault();
    const model = { A: $("modelA").valueAsNumber, n: $("modelN").valueAsNumber };
    if (await save("modelMessage", model, "A/n saved on root. Check mesh sync above.")) await poll();
  });
  $("wifiForm").addEventListener("submit", async event => {
    event.preventDefault();
    if (await save("wifiMessage", { wifiSsid: $("wifiSsid").value, wifiPassword: $("wifiPassword").value })) $("wifiPassword").value = "";
  });
  $("scanWifi").addEventListener("click", async () => {
    $("scanWifi").disabled = true;
    try {
      const result = await api("wifi-networks");
      $("wifiList").replaceChildren(new Option("Choose a network, or type below", ""), ...result.networks.filter(network => network.ssid !== status?.meshSSID).map(network => new Option(`${network.ssid} · ch ${network.channels.join(", ")}`, network.ssid)));
      message("wifiMessage", `${result.networks.length} networks found. ${result.note}`);
    } catch (error) { message("wifiMessage", error.message, true); }
    finally { $("scanWifi").disabled = false; }
  });
  $("wifiList").addEventListener("change", () => { if ($("wifiList").value) $("wifiSsid").value = $("wifiList").value; });
  $("logSource").addEventListener("change", () => {
    $("nodeLabel").hidden = $("logSource").value !== "node";
    $("fetchLogs").textContent = $("logSource").value === "root" ? "Refresh logs" : "Fetch logs"; render();
  });
  $("nodeSelect").addEventListener("change", render);
  $("fetchLogs").addEventListener("click", async () => {
    if ($("logSource").value === "root") { await poll(); return; }
    $("fetchLogs").disabled = true;
    try {
      const result = await api("node-logs", "POST", { board: $("logSource").value === "all" ? 0 : Number($("nodeSelect").value) });
      requestId = result.requestId; received.clear(); tags("nodeResults", ["Waiting for mesh replies"]);
      message("logMessage", "Requested recent logs. Only selected normal nodes will transmit.");
    } catch (error) { message("logMessage", error.message, true); }
    finally { controls(); }
  });
  $("clearLogs").addEventListener("click", () => {
    records = [];
    seen.clear();
    render();
    message("logMessage", "View cleared. Firmware history is unchanged.");
  });
  $("downloadLogs").addEventListener("click", () => {
    const sections = [...$("logOutput").children].map(panel =>
      panel.classList.contains("log-panel")
        ? `${panel.firstElementChild.textContent}\n${panel.lastElementChild.textContent}`
        : panel.textContent);
    const url = URL.createObjectURL(new Blob([sections.join("\n\n")], { type: "text/plain;charset=utf-8" }));
    const link = document.createElement("a"); link.href = url; link.download = `mesh-logs-${new Date().toISOString().replace(/[:.]/g, "-")}.txt`; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  setInterval(poll, 1000);
})();
