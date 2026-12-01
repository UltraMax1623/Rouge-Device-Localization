const assert = require("node:assert/strict");
const cytoscape = require("cytoscape");

// Start with only a telemetry snapshot, as a browser opened after another command would.
const window = {};
const elements = new Map();
const document = {
  getElementById(id) {
    if (!elements.has(id)) elements.set(id, {
      hidden: true,
      style: {},
      focus() {},
      parentElement: { clientWidth: 500, clientHeight: 500 },
      offsetWidth: 100,
      offsetHeight: 30
    });
    return elements.get(id);
  },
  addEventListener() {},
  createElement: () => ({
    getContext: () => new Proxy({}, { get: () => () => {} }),
    toDataURL: () => "data:image/png;base64,iVBORw0KGgo="
  })
};
let graph;
global.window = window;
global.document = document;
global.cytoscape = options => (graph = cytoscape({ ...options, container: undefined, headless: true, styleEnabled: true }));
require("./node-map");
const nodes = [
  { board: 1, mac: "01", x: 0, y: 0, rangesMeters: [0, 2] },
  { board: 2, mac: "02", x: 1, y: 0, rangesMeters: [4, 0] }
];
const layout = { layoutBootId: 10, layoutRevision: 1, layoutSource: "estimated", nodes };
const prediction = document.getElementById("mapPrediction");
prediction.value = "root";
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
const batch = results => window.nodeMap.event({
  command: "autoscan", phase: "data", kind: "batch", layoutBootId: 10, layoutRevision: 4, results
});
const phone = () => graph.getElementById("phone");
batch([{ mac: "tablet", x: 0.5, y: 1, method: "weighted-grid", rangePosition: { x: 0.6, y: 1 } }]);
assert.equal(graph.getElementById("range-tablet").length, 0);
assert.equal(graph.edges(".predicted-range").length, 2);
assert.equal(graph.getElementById("target-tablet-01").data("label"), "1.12 m");
assert.equal(graph.getElementById("target-tablet-01").target().id(), "tablet");
graph.getElementById("tablet").emit("tap");
assert.match(document.getElementById("mapDetails").textContent, /Node 01: 1[.]12 m/);
window.nodeMap.event({ command: "autoscan", phase: "start" });
batch([{ mac: "phone", status: "No estimate" }]);
window.nodeMap.event({ command: "autoscan", phase: "end" });
assert.equal(phone().data("coordinates").x, 1);
assert.equal(graph.getElementById("tablet").length, 1);
phone().emit("tap");
assert.equal(phone().hasClass("map-inspected"), true);
assert.equal(graph.getElementById("tablet").style("text-opacity"), "0");
batch([{ mac: "phone", x: 1.5, y: 0.5 }]);
assert.equal(phone().data("coordinates").x, 1.5);
assert.equal(phone().hasClass("map-inspected"), true);
assert.match(document.getElementById("mapDetails").textContent, /1[.]50/);
graph.getElementById("01-02").emit("tap");
assert.equal(graph.getElementById("01-02").hasClass("map-inspected"), true);
assert.equal(phone().style("text-opacity"), "0");
graph.emit("tap");
assert.equal(graph.elements(".map-inspected, .map-label-muted").length, 0);
assert.equal(graph.getElementById("tablet").length, 1);
assert.equal(graph.edges(".sniff").length, 2);
assert.equal(graph.getElementById("target-phone-01").length, 0);
graph.getElementById("tablet").emit("cxttap");
const remove = document.getElementById("mapRemoveTarget");
assert.equal(remove.hidden, false);
remove.onclick();
assert.equal(remove.hidden, true);
assert.equal(graph.getElementById("tablet").length, 0);
assert.equal(graph.edges(".predicted-range").length, 0);
assert.equal(phone().length, 1);
batch([{ mac: "tablet", status: "No estimate" }]);
assert.equal(graph.getElementById("tablet").length, 0);
batch([{ mac: "tablet", x: 0.7, y: 0.8 }]);
assert.equal(graph.getElementById("tablet").data("coordinates").x, 0.7);
const estimates = {
  ridge: { x: 0.2, y: 0.3 },
  knn: { x: 0.35, y: 0.4 },
  forest: { x: 0.4, y: 0.5 },
  mlp: { x: 0.5, y: 0.6 },
  weightedGrid: { x: 0.6, y: 0.7 }
};
batch([{ mac: "tablet", pcModels: { estimates } }]);
assert.equal(graph.getElementById("tablet").data("coordinates").x, 0.7);
prediction.value = "all";
prediction.onchange();
assert.equal(graph.nodes(".pc-prediction").length, 5);
assert.equal(graph.getElementById("tablet").length, 0);
assert.equal(graph.getElementById("phone").length, 1);
graph.getElementById("pc-ridge-tablet").emit("tap");
assert.match(document.getElementById("mapDetails").textContent, /Ridge: \(0[.]200, 0[.]300\)/);
batch([{ mac: "tablet", x: 0.9, y: 1 }]);
assert.equal(graph.nodes(".pc-prediction").length, 5);
prediction.value = "knn";
prediction.onchange();
assert.equal(graph.nodes(".pc-prediction").length, 1);
assert.equal(graph.getElementById("pc-knn-tablet").data("coordinates").x, 0.35);
assert.equal(graph.edges(".predicted-range").length, 2);
graph.getElementById("pc-knn-tablet").emit("cxttap");
remove.onclick();
prediction.value = "all";
prediction.onchange();
assert.equal(graph.nodes(".pc-prediction").length, 0);
assert.equal(graph.getElementById("tablet").length, 0);
window.nodeMap.applyLayout({ ...layout, layoutRevision: 5 });
assert.equal(graph.nodes(".target").length, 0);
graph.destroy();
console.log("PASS map links, live PC model overlays, persistent target updates, and right-click removal");
