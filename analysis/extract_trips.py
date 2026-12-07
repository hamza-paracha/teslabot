"""Aggregate the pure-EV trips in the Vehicle Energy Dataset (VED) to one row per trip.

VED (Oh, LeBlanc, Peng; IEEE T-ITS 2020, Apache-2.0) logs 383 cars in Ann Arbor,
Michigan from Nov 2017 to Nov 2018. Three of them are battery EVs (2013 Nissan Leaf).
Download and unpack https://github.com/gsoh/VED `Data/VED_DynamicData_Part{1,2}.7z`
into one directory of weekly CSVs, then:

    python analysis/extract_trips.py /path/to/csv analysis/data/ved_ev_trips.csv
"""

import glob
import sys

import numpy as np
import pandas as pd

EV_IDS = {10, 455, 541}  # EngineType == "EV" in VED_Static_Data_PHEV&EV.xlsx
COLUMNS = {
    "DayNum": "day",
    "VehId": "vehicle",
    "Trip": "trip",
    "Timestamp(ms)": "ms",
    "Vehicle Speed[km/h]": "speed",
    "OAT[DegC]": "oat",
    "Air Conditioning Power[Watts]": "ac_w",
    "Heater Power[Watts]": "heater_w",
    "HV Battery Current[A]": "amps",
    "HV Battery SOC[%]": "soc",
    "HV Battery Voltage[V]": "volts",
}
MAX_GAP_S = 10  # a longer gap between samples is not integrated across


def trip_row(g: pd.DataFrame) -> dict:
    g = g.sort_values("ms")
    dt = np.diff(g["ms"].to_numpy()) / 1000.0
    dt = np.where(dt > MAX_GAP_S, 0.0, dt)
    left = lambda name: g[name].to_numpy()[:-1]
    # Battery current is negative while discharging.
    battery_wh = float(np.nansum(-left("amps") * left("volts") * dt) / 3600)
    return {
        "vehicle": int(g["vehicle"].iloc[0]),
        "trip": int(g["trip"].iloc[0]),
        "day": round(float(g["day"].iloc[0]), 4),
        "duration_s": round(float(dt.sum()), 1),
        "distance_km": round(float(np.nansum(left("speed") * dt) / 3600), 3),
        "energy_wh": round(battery_wh, 1),
        "heater_wh": round(float(np.nansum(left("heater_w") * dt) / 3600), 1),
        "ac_wh": round(float(np.nansum(left("ac_w") * dt) / 3600), 1),
        "oat_c": round(float(g["oat"].mean()), 2),
        "soc_start": float(g["soc"].iloc[0]),
        "soc_end": float(g["soc"].iloc[-1]),
        "stop_share": round(float(np.sum(dt[left("speed") < 1]) / max(dt.sum(), 1)), 3),
    }


def main(source: str, out: str) -> None:
    rows = []
    for path in sorted(glob.glob(f"{source}/*.csv")):
        df = pd.read_csv(path, usecols=list(COLUMNS)).rename(columns=COLUMNS)
        df = df[df["vehicle"].isin(EV_IDS)]
        rows += [trip_row(g) for _, g in df.groupby(["vehicle", "trip"]) if len(g) > 2]
    trips = pd.DataFrame(rows).sort_values(["day", "vehicle", "trip"])
    trips.to_csv(out, index=False)
    print(f"{len(trips)} EV trips -> {out}")


if __name__ == "__main__":
    main(*sys.argv[1:3])
