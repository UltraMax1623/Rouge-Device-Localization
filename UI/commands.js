const names = new Set(["conf", "sniff", "status", "calibrate", "diagnose", "autoscan", "focus", "identify", "set_an"]);
function parseCommand(body, json = false) {
  let value;
  if (json) value = JSON.parse(body);
  else {
    const [command, first, second, ...extra] = body.trim().replace(/^auto scan$/i, "autoscan").split(/\s+/);
    if (extra.length || command === "identify" && second !== undefined) throw new Error("Too many arguments.");
    if (["conf", "status", "autoscan"].includes(command) && first) throw new Error("This command takes no arguments.");
    value = { command, params: command === "sniff" ? { mac: first, channel: second === undefined ? 0 : Number(second) }
      : command === "set_an" ? { A: Number(first), n: Number(second) }
      : { board: Number(first), distance: second === undefined ? 1 : Number(second) } };
  }
  if (!value || !names.has(value.command)) throw new Error("Unknown command.");
  const params = value.params || {};
  if (value.command === "conf" && params.layout !== undefined) {
    const layout = params.layout;
    const positive = number => Number.isFinite(number) && number > 0;
    if (layout?.mode === "square" && positive(layout.side)) {
      return {command: "conf", params: {layout: {mode: "square", side: layout.side}}};
    }
    if (layout?.mode === "manual" && Array.isArray(layout.lengths) &&
        layout.lengths.length === 5 && layout.lengths.every(positive)) {
      return {command: "conf", params: {layout: {mode: "manual", lengths: layout.lengths}}};
    }
    throw new Error("Enter a positive square side, or four positive sides and diagonal 01–04.");
  }
  if (["sniff", "focus"].includes(value.command)) {
    const mac = String(params.mac || "").replace(/[:-]/g, "").toUpperCase();
    const channel = params.channel === undefined ? 0 : params.channel;
    if (!/^[0-9A-F]{12}$/.test(mac) || !Number.isInteger(channel) || channel < 0 || channel > 13)
      throw new Error("Enter a 12-digit Wi-Fi MAC and channel 0..13 (0 is automatic).");
    if (value.command === "focus") {
      if (!channel || typeof params.scanId !== "string" || !params.scanId || params.scanId.length > 128)
        throw new Error("Select a device from the current shortlist.");
      return { command: "focus", params: { mac, channel, scanId: params.scanId } };
    }
    return { command: value.command, params: { mac, channel } };
  }
  if (value.command === "set_an") {
    const { A, n } = params;
    if (!Number.isFinite(A) || A < -100 || A > -10 || !Number.isFinite(n) || n < 0.5 || n > 6)
      throw new Error("Enter A from -100 to -10 dBm and n from 0.5 to 6.");
    return { command: "set_an", params: { A, n } };
  }
  if (value.command === "identify") {
    if (!Number.isInteger(params.board) || params.board < 1 || params.board > 15)
      throw new Error("Select board 01..15.");
    return { command: "identify", params: { board: params.board } };
  }
  if (["calibrate", "diagnose"].includes(value.command)) {
    const distance = params.distance === undefined ? 1 : params.distance;
    if (!Number.isInteger(params.board) || params.board < 2 || params.board > 15 ||
        !Number.isInteger(distance) || distance < 1 || distance > 5)
      throw new Error("Select board 02..15 and distance 1..5 metres.");
    return { command: value.command, params: { board: params.board, distance } };
  }
  return { command: value.command, params: {} };
}
function parseControl(body, activeId, command) {
  const value = JSON.parse(body);
  if (value.commandId !== activeId || !activeId) throw new Error("The command is no longer active.");
  const action = value.action;
  const allowed = action === "cancel" || command === "calibrate" &&
    (["next", "save", "retry"].includes(action) || /^remeasure [1-3]$/.test(action)) ||
    command === "diagnose" && action === "next";
  if (!allowed) throw new Error("That action is not supported for this command.");
  return action;
}
module.exports = { parseCommand, parseControl, names };
