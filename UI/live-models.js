const fs = require("node:fs");
const path = require("node:path");
const models = require("./models/live-regressors.json");

const gridHeader = fs.readFileSync(path.join(__dirname, "../shared/weighted_grid_locator.h"), "utf8");
const gridBias = readGridArray(/bias\[4\]\s*=\s*(\{[^;]+\});/, 4);
const gridLoss = readGridArray(/loss\[3\]\[1225\]\s*=\s*(\{[^;]+\});/, 3 * 1225);

function readGridArray(pattern, size) {
  const source = gridHeader.match(pattern)?.[1];
  const values = Array.from(source?.matchAll(/(-?\d+(?:\.\d+)?)f/g) ?? [], match => Number(match[1]));
  if (values.length !== size) throw new Error("Unexpected Weighted Grid table in root firmware.");
  return values;
}

function weightedGrid(rssi, side) {
  const offset = (side - 1) * 1225;
  let best = Infinity, sumX = 0, sumY = 0, total = 0;
  for (let y = 0; y < 35; y++) {
    for (let x = 0; x < 35; x++) {
      const cells = [35 * y + x, 35 * y + 34 - x, 35 * (34 - y) + x, 35 * (34 - y) + 34 - x];
      const residuals = cells.map((cell, board) => rssi[board] - gridBias[board] + gridLoss[offset + cell]);
      const sharedOffset = 0.1875 * residuals.reduce((sum, value) => sum + value, 0);
      const cost = residuals.reduce((sum, value) => sum + (value - sharedOffset) ** 2, 0);
      if (cost < best) {
        const scale = Math.exp((cost - best) / 50);
        sumX *= scale;
        sumY *= scale;
        total *= scale;
        best = cost;
      }
      const weight = Math.exp((best - cost) / 50);
      sumX += weight * x;
      sumY += weight * y;
      total += weight;
    }
  }
  return [side * (-0.35 + 0.05 * sumX / total), side * (-0.35 + 0.05 * sumY / total)];
}

function dot(values, weights, bias) {
  return values.reduce((sum, value, index) => sum + value * weights[index], bias);
}

function meanPosition(positions) {
  return [0, 1].map(axis => positions.reduce((sum, point) => sum + point[axis], 0) / positions.length);
}

function predictModels(rssi, side) {
  const inputs = [...rssi, side];
  const scaled = inputs.map((value, index) => (value - models.mean[index]) / models.scale[index]);
  const ridge = models.ridge.weights.map((weights, axis) => dot(scaled, weights, models.ridge.bias[axis]));
  const forest = meanPosition(models.forest.map(tree => {
    let node = tree[0];
    while (node.length === 4) {
      const [feature, threshold, left, right] = node;
      node = tree[Math.fround(inputs[feature]) <= threshold ? left : right];
    }
    return node;
  }));
  const { features, positions, count } = models.neighbours;
  const closest = features.map((row, index) => ({
    index,
    distance: Math.hypot(...row.map((value, column) => value - scaled[column]))
  })).sort((a, b) => a.distance - b.distance).slice(0, count);
  const exact = closest.filter(row => row.distance < 1e-12);
  let knn;
  if (exact.length) {
    knn = meanPosition(exact.map(row => positions[row.index]));
  } else {
    const weight = closest.reduce((sum, row) => sum + 1 / row.distance, 0);
    knn = [0, 1].map(axis =>
      closest.reduce((sum, row) => sum + positions[row.index][axis] / row.distance, 0) / weight);
  }
  let mlp = scaled;
  for (const [layer, weights] of models.mlp.weights.entries()) {
    mlp = models.mlp.biases[layer].map((bias, next) => {
      const value = dot(mlp, weights.map(row => row[next]), bias);
      return layer === models.mlp.weights.length - 1 ? value : Math.max(0, value);
    });
  }
  return { ridge, knn, forest, mlp, weightedGrid: weightedGrid(rssi, side) };
}

function compare(windows, counts, side, minimumSamples) {
  const valid = windows.filter((readings, index) =>
    Array.isArray(readings) && readings.length === 4 &&
    readings.every(rssi => Number.isFinite(rssi) && rssi >= -127 && rssi < 0) &&
    Array.isArray(counts[index]) && counts[index].length === 4 &&
    counts[index].every(count => Number.isInteger(count) && count >= minimumSamples));
  if (![1, 2, 3].includes(side)) return { status: "Configure a measured 1, 2 or 3 m square." };
  if (!valid.length) return { status: "Waiting for a complete four-receiver window." };
  const predictions = valid.map(rssi => predictModels(rssi, side));
  const estimates = Object.fromEntries(Object.keys(predictions[0]).map(model => {
    const [x, y] = meanPosition(predictions.map(result => result[model]));
    return [model, { x, y }];
  }));
  const meanRssi = valid[0].map((_, board) =>
    valid.reduce((sum, readings) => sum + readings[board], 0) / valid.length);
  return { estimates, meanRssi, windowsUsed: valid.length, windowsTotal: windows.length };
}

function addLiveModelResults(message) {
  if (message.phase !== "data") return;
  const side = message.squareSideMeters;
  if (message.kind === "batch" && Array.isArray(message.results)) {
    for (const row of message.results) {
      row.pcModels = Array.isArray(row.rssi) ? compare([row.rssi], [row.samples], side, 3)
        : { status: "Upload root firmware with live RSSI support." };
    }
  } else if (message.kind === "target") {
    message.pcModels = Array.isArray(message.rssiWindows) && Array.isArray(message.sampleWindows)
      ? compare(message.rssiWindows, message.sampleWindows, side, 1)
      : { status: "Upload root firmware with live RSSI support." };
  }
}

module.exports = { addLiveModelResults, predictModels };
