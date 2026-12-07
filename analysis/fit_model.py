"""Fit and evaluate the trip-consumption model that TeslaBot's planner uses.

    python analysis/fit_model.py            # prints the scorecard, writes model.json + charts

Input is analysis/data/ved_ev_trips.csv (see extract_trips.py). Everything is
deterministic: no random seeds, folds are fixed two-week blocks.
"""

import json
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
from scipy.optimize import least_squares

HERE = Path(__file__).parent
DOCS = HERE.parent / "docs" / "images"
HEAT_BELOW_C, COOL_ABOVE_C = 18.0, 25.0
MILD_C = 20.0
DEFAULT_SPEED_KMH = 90.0
# 2013 Nissan Leaf EPA rating, 29 kWh/100 mi from the wall, at 85% charging
# efficiency: the fixed "rated" consumption a range estimate is built on.
RATED_WH_KM = 290 / 1.609344 * 0.85
NAMES = ["base", "per_hour", "aero", "heat_per_hour", "heat_per_km", "cool_per_hour"]
BANDS = [(-20, 0), (0, 10), (10, 20), (20, 40)]


def load() -> pd.DataFrame:
    t = pd.read_csv(HERE / "data" / "ved_ev_trips.csv")
    # Short hops are dominated by a cold start and sensor rounding; vehicle 541 has 10 trips.
    t = t[(t.distance_km >= 1) & (t.duration_s >= 120) & (t.energy_wh > 0)]
    t = t[t.vehicle != 541].sort_values("day").reset_index(drop=True)
    t["speed"] = t.distance_km / (t.duration_s / 3600)
    t["wh_km"] = t.energy_wh / t.distance_km
    t["fold"] = (t.day // 14).astype(int) % 5
    return t


def wh_per_km(p, temp_c, speed):
    """Battery energy per km at an outside temperature and trip-average speed."""
    base, per_hour, aero, heat_per_hour, heat_per_km, cool_per_hour = p[:6]
    cold = np.clip(HEAT_BELOW_C - temp_c, 0, None)
    hot = np.clip(temp_c - COOL_ABOVE_C, 0, None)
    return (
        base
        + per_hour / speed
        + aero * (speed / 100) ** 2
        + heat_per_hour * cold / speed
        + heat_per_km * cold
        + cool_per_hour * hot / speed
    )


def fit(d: pd.DataFrame) -> np.ndarray:
    """Robust fit in log space; the last parameter scales the second car."""

    def residual(p):
        scale = np.where(d.vehicle == 455, p[6], 1.0)
        return np.log(wh_per_km(p, d.oat_c, d.speed) * scale) - np.log(d.wh_km)

    start = [110, 100, 10, 100, 1, 100, 0.8]
    bounds = ([20, 0, 0, 0, 0, 0, 0.4], [400, 3000, 300, 2000, 20, 2000, 1.5])
    return least_squares(residual, start, bounds=bounds, loss="soft_l1", f_scale=0.2).x


def condition_factor(p, temp_c, speed):
    """How much more energy per km than the same drive at 20 C. Always >= 1."""
    speed = np.clip(speed, 15, 90)
    return wh_per_km(p, temp_c, speed) / wh_per_km(p, MILD_C, speed)


def walk_forward(t: pd.DataFrame, factor: np.ndarray, floor_residual: bool) -> np.ndarray:
    """Replay trips in time order the way the planner sees them.

    Prediction = rated x conditions factor x the car's learned ratio, where the
    ratio is the median of actual/predicted over its last 50 trips once it has 3.
    """
    history: dict[int, list[float]] = {}
    out = np.empty(len(t))
    for i, row in enumerate(t.itertuples()):
        past = history.setdefault(row.vehicle, [])
        learned = float(np.median(past[-50:])) if len(past) >= 3 else 1.0
        if floor_residual:
            learned = max(1.0, learned)
        total = min(2.5, max(1.0, factor[i] * min(2.0, max(0.5, learned))))
        out[i] = RATED_WH_KM * total
        past.append(row.wh_km / (RATED_WH_KM * factor[i]))
    return out


def score(pred: np.ndarray, d: pd.DataFrame) -> dict:
    rel = pred / d.wh_km.to_numpy() - 1
    err = pred * d.distance_km.to_numpy() - d.energy_wh.to_numpy()
    return {
        "trips": int(len(d)),
        "median_abs_error_pct": round(float(np.median(np.abs(rel)) * 100), 1),
        "energy_weighted_abs_error_pct": round(float(np.abs(err).sum() / d.energy_wh.sum() * 100), 1),
        "bias_pct": round(float(err.sum() / d.energy_wh.sum() * 100), 1),
        # The failure that strands a driver: the trip used over 15% more than predicted.
        "underestimated_by_15_pct": round(float(np.mean(rel < -0.15) * 100), 1),
    }


def main() -> None:
    t = load()
    # Out-of-fold conditions factor for every trip: no trip is scored by a model that saw it.
    factor = np.empty(len(t))
    no_duration = np.empty(len(t))
    for k in range(5):
        held = t.fold == k
        p = fit(t[~held])
        factor[held] = condition_factor(p, t.oat_c[held], t.speed[held])
        # What the planner applies when the caller gives no driving time.
        no_duration[held] = condition_factor(p, t.oat_c[held], DEFAULT_SPEED_KMH)
    methods = {
        "rated": np.full(len(t), RATED_WH_KM),
        "rated_plus_learned_ratio": walk_forward(t, np.ones(len(t)), floor_residual=True),
        "conditions_model": np.clip(RATED_WH_KM * factor, None, RATED_WH_KM * 2.5),
        "conditions_model_plus_learned_ratio": walk_forward(t, factor, floor_residual=False),
        # Ablations: the old floor on the learned ratio, and no driving time supplied.
        "ablation_learned_ratio_floored_at_1": walk_forward(t, factor, floor_residual=True),
        "ablation_temperature_only": walk_forward(t, no_duration, floor_residual=False),
    }
    card = {name: {"all": score(pred, t)} for name, pred in methods.items()}
    for lo, hi in BANDS:
        band = ((t.oat_c > lo) & (t.oat_c <= hi)).to_numpy()
        for name, pred in methods.items():
            card[name][f"{lo}..{hi}C"] = score(pred[band], t[band])

    final = fit(t)
    best = methods["conditions_model_plus_learned_ratio"]
    ratio = t.wh_km.to_numpy() / best
    model = {
        "source": "VED (github.com/gsoh/VED), 2 x 2013 Nissan Leaf, Ann Arbor MI, Nov 2017 - Nov 2018",
        "trips": int(len(t)),
        "heat_below_c": HEAT_BELOW_C,
        "cool_above_c": COOL_ABOVE_C,
        "mild_c": MILD_C,
        "speed_domain_kmh": [15, 90],
        "temperature_domain_c": [round(float(t.oat_c.min())), round(float(t.oat_c.max()))],
        "coefficients": {n: round(float(v), 3) for n, v in zip(NAMES, final)},
        # Actual / predicted quantiles of the best walk-forward method: the cautious margin.
        "residual_ratio": {f"p{q}": round(float(np.quantile(ratio, q / 100)), 3) for q in (50, 80, 90)},
        "fixtures": [
            {"temperature_c": c, "speed_kmh": v, "factor": round(float(condition_factor(final, c, v)), 4)}
            for c in (-15, -5, 0, 10, 20, 30, 35)
            for v in (10, 25, 50, 80, 120)
        ],
    }
    (HERE / "model.json").write_text(json.dumps(model, indent=2) + "\n")
    (HERE / "scorecard.json").write_text(json.dumps(card, indent=2) + "\n")

    print(json.dumps(model["coefficients"]), model["residual_ratio"])
    rows = pd.DataFrame({n: {b: f"{s['median_abs_error_pct']} / {s['underestimated_by_15_pct']}" for b, s in v.items()} for n, v in card.items()}).T
    print("median abs error % / share of trips underestimated by >15%")
    print(rows.to_string())
    charts(t, final, methods)


def charts(t, p, methods) -> None:
    DOCS.mkdir(parents=True, exist_ok=True)
    plt.rcParams.update({"font.size": 11, "axes.spines.top": False, "axes.spines.right": False, "figure.dpi": 140})
    ink, red, blue, grey = "#171a20", "#e31937", "#3e6ae1", "#9aa0a6"

    fig, ax = plt.subplots(figsize=(8, 4.6))
    ax.scatter(t.oat_c, t.wh_km, s=10, c=grey, alpha=0.55, label=f"{len(t)} recorded trips")
    temps = np.linspace(-15, 35, 200)
    for speed, colour in ((25, red), (50, ink), (80, blue)):
        ax.plot(temps, wh_per_km(p, temps, speed), c=colour, lw=2, label=f"model at {speed} km/h average")
    ax.axhline(RATED_WH_KM, c=grey, ls="--", lw=1)
    ax.text(34.5, RATED_WH_KM + 6, "rated", ha="right", c="#5c5e62")
    ax.set(ylim=(50, 450), xlabel="Outside temperature (°C)", ylabel="Battery energy (Wh/km)", title="Cold costs the most on slow trips")
    ax.legend(frameon=False)
    fig.tight_layout()
    fig.savefig(DOCS / "energy-temperature.png")

    fig, ax = plt.subplots(figsize=(8, 4.2))
    labels = [f"{lo} to {hi} °C" for lo, hi in BANDS]
    shown = [("rated_plus_learned_ratio", "Before: rated range + learned ratio", grey), ("conditions_model_plus_learned_ratio", "After: conditions model + learned ratio", red)]
    for j, (name, label, colour) in enumerate(shown):
        vals = []
        for lo, hi in BANDS:
            band = ((t.oat_c > lo) & (t.oat_c <= hi)).to_numpy()
            vals.append(score(methods[name][band], t[band])["underestimated_by_15_pct"])
        bars = ax.bar(np.arange(len(BANDS)) + (j - 0.5) * 0.38, vals, 0.36, color=colour, label=label)
        ax.bar_label(bars, fmt="%.0f%%", padding=2)
    ax.set_xticks(np.arange(len(BANDS)), labels)
    ax.set(ylabel="Trips that used >15% more than predicted", title="Under-predicted trips by temperature")
    ax.legend(frameon=False)
    fig.tight_layout()
    fig.savefig(DOCS / "energy-underestimates.png")


if __name__ == "__main__":
    main()
