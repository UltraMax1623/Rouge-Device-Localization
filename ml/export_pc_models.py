"""Train and export the four live dashboard regressors using the fixed train split."""

import argparse
import csv
import json
from pathlib import Path

import numpy as np
from sklearn.ensemble import RandomForestRegressor
from sklearn.linear_model import Ridge
from sklearn.neighbors import KNeighborsRegressor
from sklearn.neural_network import MLPRegressor
from sklearn.preprocessing import StandardScaler

from train_simulation import prepare_rows


ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--csv", type=Path, default=ROOT / "data/simulation_5550/full_1_to_3m.csv")
    parser.add_argument("--output", type=Path, default=ROOT / "UI/models/live-regressors.json")
    args = parser.parse_args()

    with args.csv.open(encoding="utf-8-sig", newline="") as stream:
        rows = [row for row in csv.DictReader(stream) if row["dataset_split"] == "train"
                and float(row["side_length_m"]) in (1, 2, 3)]
    if len(rows) < 7:
        parser.error("At least seven training windows from 1, 2 or 3 m squares are required.")
    inputs, coordinates = prepare_rows(rows)
    # The four RSSI means and square side encode the square's anchor positions.
    inputs = inputs[:, [0, 1, 2, 3, 6]]
    if not np.isfinite(inputs).all() or not np.isfinite(coordinates).all():
        parser.error("RSSI and target coordinates must be finite.")

    scaler = StandardScaler().fit(inputs)
    scaled = scaler.transform(inputs)
    ridge = Ridge(alpha=1).fit(scaled, coordinates)
    forest = RandomForestRegressor(n_estimators=32, max_depth=6, random_state=42).fit(inputs, coordinates)
    neighbours = KNeighborsRegressor(n_neighbors=7, weights="distance").fit(scaled, coordinates)
    mlp = MLPRegressor(hidden_layer_sizes=(16, 8), max_iter=1500, random_state=42).fit(scaled, coordinates)

    # Each forest node is either a two-coordinate leaf or a feature comparison.
    trees = []
    for estimator in forest.estimators_:
        tree = estimator.tree_
        trees.append([
            tree.value[node, :, 0].tolist() if tree.children_left[node] == -1 else [
                int(tree.feature[node]), float(tree.threshold[node]),
                int(tree.children_left[node]), int(tree.children_right[node])
            ]
            for node in range(tree.node_count)
        ])

    artifact = {
        "version": 1,
        "trainingWindows": len(rows),
        "measuredWindows": sum(row.get("data_origin") == "measured" for row in rows),
        "mean": scaler.mean_.tolist(),
        "scale": scaler.scale_.tolist(),
        "ridge": {"weights": ridge.coef_.tolist(), "bias": ridge.intercept_.tolist()},
        "forest": trees,
        "neighbours": {"count": neighbours.n_neighbors, "features": scaled.tolist(), "positions": coordinates.tolist()},
        "mlp": {"weights": [matrix.tolist() for matrix in mlp.coefs_],
                "biases": [vector.tolist() for vector in mlp.intercepts_]},
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(artifact, separators=(",", ":"), allow_nan=False) + "\n", encoding="utf8")
    print(f"Exported {len(rows)} training windows to {args.output}")


if __name__ == "__main__":
    main()
