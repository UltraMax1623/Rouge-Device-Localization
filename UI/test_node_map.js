const assert = require("node:assert/strict");
const cytoscape = require("cytoscape");

// Start with only a telemetry snapshot, as a browser opened after another command would.
const window = {};
const document = {
  getElementById: () => ({}),
  createElement: () => ({
    getContext: () => new Proxy({}, { get: () => () => {} }),
    toDataURL: () => ""
  })
};
let graph;
global.window = window;
global.document = document;
global.cytoscape = () => (graph = cytoscape({ headless: true }));
require("./node-map");
const nodes = [
  { board: 1, mac: "01", x: 0, y: 0, rangesMeters: [0, 2] },
  { board: 2, mac: "02", x: 1, y: 0, rangesMeters: [4, 0] }
];
const layout = { layoutBootId: 10, layoutRevision: 1, layoutSource: "estimated", nodes };
window.nodeMap.applyLayout(layout);
assert.equal(graph.edges().length, 1);
assert.equal(graph.edges()[0].data("label"), "3.00 m");
window.nodeMap.event({ command: "sniff", phase: "start" });
window.nodeMap.event({ command: "sniff", phase: "data", kind: "sniff", reporterMac: "01", distances: [{ meters: 1 }] });
window.nodeMap.event({ ...layout, command: "sniff", phase: "data", kind: "target", targetMac: "phone", position: { x: 1, y: 1 } });
window.nodeMap.event({ command: "sniff", phase: "end" });
window.nodeMap.event({ command: "conf", commandId: "retry", phase: "end", status: "failed" });
assert.equal(graph.edges(".sniff").length, 1);
assert.equal(graph.nodes(".target").length, 1);
window.nodeMap.applyLayout({ ...layout, layoutRevision: 2, nodes: nodes.map(node => ({ ...node, rangesMeters: [] })) });
assert.equal(graph.edges().length, 0);
window.nodeMap.event({ command: "focus", phase: "start" });
window.nodeMap.event({ command: "focus", phase: "data", kind: "sniff", reporterMac: "01", distances: [{ meters: 1 }] });
window.nodeMap.event({ ...layout, layoutRevision: 4, command: "focus", phase: "data", kind: "target", targetMac: "phone", position: { x: 1, y: 1 } });
window.nodeMap.event({ command: "focus", phase: "end" });
window.nodeMap.applyLayout({ ...layout, layoutRevision: 3 });
window.nodeMap.applyLayout({ ...layout, layoutRevision: 4 });
assert.equal(graph.edges(".sniff").length, 1);
assert.equal(graph.nodes(".target").length, 1);
graph.destroy();
console.log("PASS map snapshot links, failed Configure overlays, and layout revision isolation");
