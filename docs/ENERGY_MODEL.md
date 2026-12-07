# Energy model

`tesla_plan_trip` used to assume battery use is linear in Tesla's reported range, corrected by one learned ratio per car. That misses the two things that move consumption most on a given day: outside temperature and how slow the drive is. The planner now scales rated use by a factor fitted on recorded trips, and this page is the evidence for it, including where it does not help.

## Result

Every method below was replayed over the same 431 recorded trips. "Under-predicted" is the share of trips that used over 15% more energy than predicted, the error that leaves a driver short.

| Method                                         | Median abs. error | Under-predicted | Under-predicted below 0 °C |
| ---------------------------------------------- | ----------------- | --------------- | -------------------------- |
| Rated consumption only                         | 25.4%             | 28.5%           | 82.8%                      |
| Before: rated + learned ratio                  | 24.7%             | 16.5%           | 48.4%                      |
| Model alone, no learned ratio                  | 32.0%             | 8.1%            | 10.9%                      |
| After, temperature only (no driving time)      | 22.8%             | 14.6%           | 40.6%                      |
| **After, temperature + speed + learned ratio** | **20.6%**         | **12.3%**       | **20.3%**                  |

![Under-predicted trips by temperature](images/energy-underestimates.png)

What the numbers say:

- The gain is in the cold. Below 0 °C (64 trips) under-predicted trips fall from 48.4% to 20.3% and median error from 23.2% to 13.2%.
- Above 10 °C there is no gain. Under-predicted trips are 5.7% against 4.5% at 10 to 20 °C and 11.9% against 9.7% above 20 °C: slightly worse, on 88 and 134 trips.
- Most of the gain needs the driving time. With temperature alone, which is what the planner applies when a leg has no `duration_minutes`, sub-zero under-prediction only falls from 48.4% to 40.6%.
- The model is not usable without the learned ratio. On its own it has a higher median error than rated consumption (32.0% against 25.4%) because it over-predicts by 26.8% in total energy. It is a prior that the car's own trips correct.
- The combined method still over-predicts total energy by 10.4%. That is by design: an estimate is never allowed below rated use.

Full scorecard, with energy-weighted error and bias per temperature band: [`analysis/scorecard.json`](../analysis/scorecard.json).

## Data

[Vehicle Energy Dataset](https://github.com/gsoh/VED) (Oh, LeBlanc and Peng, 2020): 383 cars logged in Ann Arbor, Michigan from November 2017 to November 2018. Three are battery EVs, all 2013 Nissan Leafs. `analysis/extract_trips.py` integrates battery current times voltage over each trip and writes one row per trip to `analysis/data/ved_ev_trips.csv` (504 trips).

Dropped before fitting: trips under 1 km or 2 minutes, trips with net energy at or below zero, and the third car, which has 10 trips. That leaves 431 trips from two cars, from -14 °C to 36 °C.

## Model

Battery energy per km at outside temperature `T` and trip-average speed `v`:

```
Wh/km = base + per_hour / v + aero * (v / 100)^2
      + heat_per_hour * max(0, 18 - T) / v + heat_per_km * max(0, 18 - T)
      + cool_per_hour * max(0, T - 25) / v
```

The `/ v` terms are loads that run per hour (cabin heating, cooling, electronics), so they cost more per km on a slow drive. Six coefficients plus a scale for the second car, fitted with a robust loss on log error.

![Energy per km against outside temperature](images/energy-temperature.png)

The planner does not use the absolute Wh/km. It uses the ratio to the same drive at 20 °C, so the factor is 1 in mild weather and rises with cold, heat and slowness:

```
factor(T, v) = Wh/km(T, v) / Wh/km(20 °C, v)       v clamped to 15..90 km/h
used % = rated % x max(1, factor x learned ratio)   capped at 2.5
```

The learned ratio is the median of actual to modelled use over the car's last 50 comparable trips, applied from the third trip, limited to 0.5 to 2. It used to be floored at 1. It can now fall below 1 so a car that does better than the model pulls the correction back; the floor moved to the total. Keeping the old floor leaves the over-prediction uncorrected (32.4% median error, the `ablation_learned_ratio_floored_at_1` row in the scorecard).

`cautious_final_percentage` multiplies predicted use by 1.096, the 80th percentile of actual over predicted energy in the replay. `margin` is `tight` when the plan clears the reserve on the expected estimate but not on the cautious one.

## How it was scored

- The conditions factor for each trip comes from a model fitted on the other four folds. Folds are fixed two-week blocks, so a trip is never scored by a model that saw it or its neighbours.
- The learned ratio is replayed in time order per car, the way the planner sees it: only earlier trips, applied from the third.
- "Rated" is the 2013 Leaf's EPA rating (29 kWh/100 mi from the wall) at 85% charging efficiency, 153 Wh/km. It is a fixed external constant, as Tesla's rated range is.
- `tests/consumption.test.ts` checks that the TypeScript model ships the fitted coefficients and reproduces the Python factor at 35 temperature and speed points.

## Limits

- **No Tesla data.** Two cars of one 2013 model in one city. The fitted cold penalty is a Leaf's. Whether it transfers to a Tesla, in particular one with a heat pump, is untested here. The learned ratio is the only thing that adapts it to the actual car, and it needs three recorded trips.
- **Short, slow trips.** Median 4 km, longest 21 km, mostly 15 to 60 km/h average, 15 trips above 60 km/h. Short trips are dominated by warming the cabin. Long highway drives are outside the data; the speed clamp stops the factor changing there, it does not validate it.
- **The default speed is a judgment call.** A leg without `duration_minutes` is treated as 90 km/h, the smallest correction the model gives. This was chosen, not fitted: at the dataset's typical speeds the Leaf-derived cold penalty looked too large to apply to an unknown drive. The "temperature only" row is what that default achieves on this data.
- **Not a strict forecast.** The conditions factor is cross-validated, not fitted only on past trips, so it has seen later trips by the same two cars. The 18 °C and 25 °C thresholds and the trip filters were chosen once on the earlier 70% of trips and not tuned inside the folds.
- **The cautious margin is in-sample.** 1.096 is a percentile of the same replay, and the predictions it sits on already run high. "One trip in five exceeded it" is a statement about these trips.
- Wind, rain, elevation, payload, driving style and battery temperature are not modelled.

## Reproduce

```sh
pip install pandas numpy scipy matplotlib
python analysis/fit_model.py        # scorecard, analysis/model.json, charts
```

To rebuild the trip table from the raw logs (about 3 GB unpacked), see the header of `analysis/extract_trips.py`.
