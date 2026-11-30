"""Compare two Random Forest sizes on the mixed measured and simulated CSV."""

import argparse
import csv
from pathlib import Path

import joblib
import numpy as np
from sklearn.ensemble import RandomForestRegressor
from sklearn.model_selection import GroupKFold
from sklearn.neighbors import KNeighborsRegressor
from sklearn.neural_network import MLPRegressor
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler


CSV_PATH = Path(__file__).resolve().parents[1] / "data/simulation_5550/full.csv"
RSSI_COLUMNS = [f"rssi_mean_{board:02d}" for board in range(1, 5)]


def prepare_rows(rows):
    """Build 12 inputs and two target coordinates per row, in metres."""
    inputs, coords = [], []
    for row in rows:
        side = float(row["side_length_m"])
        # The CSV specifies squares. Derive the receiver positions in board order.
        # Board 01 is the origin, with positive x right and positive y down.
        receiver_coords = [0, 0, side, 0, 0, side, side, side]
        readings = [float(row[column]) for column in RSSI_COLUMNS]
        inputs.append(readings + receiver_coords)
        # The device position is the label. It is never a model input.
        coords.append([float(row["target_x_m"]), float(row["target_y_m"])])
    return np.array(inputs), np.array(coords)


def report(name, predictions, test_coords, test_sizes):
    # Convert the two coordinate errors into a single distance in metres.
    errors = np.linalg.norm(predictions - test_coords, axis=1)
    print(name)
    for side in [None, *sorted(set(test_sizes))]:
        subset = errors if side is None else errors[test_sizes == side]
        label = "Overall" if side is None else f"{side:g} m square"
        median, p90 = np.percentile(subset, [50, 90])
        print(f"  {label:12} median {median:.3f} m | 90th percentile {p90:.3f} m")


def compare_mlp(train_rows, train_inputs, train_coords, test_inputs, test_coords):
    train_sizes = train_inputs[:, 6, None]
    test_sizes = test_inputs[:, 6, None]
    # Each target ID represents the same relative position across all sizes.
    groups = [row["target_id"] for row in train_rows]
    folds = list(GroupKFold(n_splits=5).split(train_inputs, groups=groups))
    configurations = [
        ("Original MLP", False, False),
        ("Relative RSSI added", True, False),
        ("Normalized target coordinates", False, True),
        ("Both changes", True, True),
    ]

    def features(inputs, relative):
        if not relative:
            return inputs
        readings = inputs[:, :4]
        return np.column_stack((inputs, readings - readings.mean(axis=1, keepdims=True)))

    def fit(inputs, coords):
        model = make_pipeline(StandardScaler(), MLPRegressor(
            hidden_layer_sizes=(16, 8), max_iter=1500, random_state=42,
        ))
        return model.fit(inputs, coords)

    scores = []
    for name, relative, normalized in configurations:
        inputs = features(train_inputs, relative)
        coords = train_coords / train_sizes if normalized else train_coords
        errors = np.empty(len(train_rows))
        for training, validation in folds:
            model = fit(inputs[training], coords[training])
            predictions = model.predict(inputs[validation])
            if normalized:
                predictions *= train_sizes[validation]
            errors[validation] = np.linalg.norm(predictions - train_coords[validation], axis=1)
        median, p90 = np.percentile(errors, [50, 90])
        scores.append((p90, median))
        print(f"Validation | {name}: median {median:.3f} m | 90th percentile {p90:.3f} m")

    # Select by the validation 90th percentile, then use the test set once.
    winner = min(range(len(scores)), key=scores.__getitem__)
    for index in dict.fromkeys((0, winner)):
        name, relative, normalized = configurations[index]
        coords = train_coords / train_sizes if normalized else train_coords
        model = fit(features(train_inputs, relative), coords)
        predictions = model.predict(features(test_inputs, relative))
        if normalized:
            predictions *= test_sizes
        report(f"Test | {name}", predictions, test_coords, test_sizes.ravel())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--csv", type=Path, default=CSV_PATH)
    parser.add_argument("--save-small", type=Path, help="Save the fitted small forest.")
    parser.add_argument("--compare", action="store_true", help="Also evaluate k-NN and a small neural network.")
    parser.add_argument("--tune-mlp", action="store_true", help="Compare MLP input and target transformations.")
    args = parser.parse_args()
    with args.csv.open(encoding="utf-8-sig", newline="") as stream:
        rows = list(csv.DictReader(stream))

    # Keep the CSV's fixed split so related windows cannot be randomly mixed.
    train_rows = [row for row in rows if row["dataset_split"] == "train"]
    test_rows = [row for row in rows if row["dataset_split"] == "test"]
    train_inputs, train_coords = prepare_rows(train_rows)
    test_inputs, test_coords = prepare_rows(test_rows)
    test_sizes = np.array([float(row["side_length_m"]) for row in test_rows])
    print(f"{len(train_rows)} training rows and {len(test_rows)} test rows")
    print("Test origins:", ", ".join(sorted({row["data_origin"] for row in test_rows})))
    if args.tune_mlp:
        compare_mlp(train_rows, train_inputs, train_coords, test_inputs, test_coords)
        return

    centre_coords = np.column_stack((test_sizes / 2, test_sizes / 2))
    report("Square centre baseline", centre_coords, test_coords, test_sizes)

    # Set both configurations up front and evaluate them on the same rows.
    for name, trees, depth in [("Small forest", 32, 6), ("Larger forest", 128, 14)]:
        model = RandomForestRegressor(n_estimators=trees, max_depth=depth, random_state=42)
        # Two label columns teach one forest to return an (x, y) pair.
        model.fit(train_inputs, train_coords)
        pred_coords = model.predict(test_inputs)
        report(name, pred_coords, test_coords, test_sizes)
        if name == "Small forest" and args.save_small:
            args.save_small.parent.mkdir(parents=True, exist_ok=True)
            joblib.dump(model, args.save_small)
            print(f"Saved small forest to {args.save_small}")

    if args.compare:
        # Fit scaling only on training inputs. This keeps RSSI and coordinate
        # units from dominating the distance calculation or network training.
        alternatives = [
            ("k-NN (7 neighbors)", KNeighborsRegressor(n_neighbors=7, weights="distance")),
            ("Small MLP (16 and 8 hidden units)", MLPRegressor(
                hidden_layer_sizes=(16, 8), max_iter=1500, random_state=42,
            )),
        ]
        for name, estimator in alternatives:
            model = make_pipeline(StandardScaler(), estimator)
            model.fit(train_inputs, train_coords)
            report(name, model.predict(test_inputs), test_coords, test_sizes)


if __name__ == "__main__":
    main()
