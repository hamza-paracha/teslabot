import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { normalize } from "../src/tesla/normalization";
import {
  CONSUMPTION_MODEL,
  conditionFactor,
  MAX_CONSUMPTION_FACTOR,
} from "../src/context/consumption";
import { assessTrip, mergeTrip, recordOutcome } from "../src/context/trip";

const fitted = JSON.parse(
  readFileSync(new URL("../analysis/model.json", import.meta.url), "utf8"),
);
const id = "a".repeat(24);
// 80% with 400 km of reported range: 0.2% of battery per km.
const reading = (outsideC?: number, at = Date.now()) =>
  normalize(
    {
      charge_state: {
        battery_level: 80,
        battery_range: 400 / 1.609344,
        charging_state: "Disconnected",
        timestamp: at,
      },
      climate_state: { inside_temp: 18, outside_temp: outsideC, timestamp: at },
      vehicle_state: { locked: true, timestamp: at },
    },
    id,
    "Car",
    false,
  );
const plan = (input: Parameters<typeof mergeTrip>[1]) =>
  mergeTrip(null, input, "b".repeat(24), id);

describe("consumption model", () => {
  it("ships exactly the coefficients the analysis fitted", () => {
    expect(CONSUMPTION_MODEL).toMatchObject({
      ...fitted.coefficients,
      heat_below_c: fitted.heat_below_c,
      cool_above_c: fitted.cool_above_c,
      mild_c: fitted.mild_c,
      speed_domain_kmh: fitted.speed_domain_kmh,
      temperature_domain_c: fitted.temperature_domain_c,
      residual_p80: fitted.residual_ratio.p80,
    });
  });
  it("reproduces the Python model at every fixture point", () => {
    expect(fitted.fixtures).toHaveLength(35);
    for (const point of fitted.fixtures)
      expect(
        conditionFactor(point.temperature_c, point.speed_kmh),
        JSON.stringify(point),
      ).toBeCloseTo(point.factor, 3);
  });
  it("never predicts less than rated use and costs more as it gets colder or slower", () => {
    for (let c = -40; c <= 55; c += 1)
      for (const v of [null, 1, 15, 40, 90, 200]) {
        expect(conditionFactor(c, v)).toBeGreaterThanOrEqual(1);
        if (c < 18) {
          expect(conditionFactor(c - 1, v)).toBeGreaterThan(
            conditionFactor(c, v),
          );
          expect(conditionFactor(c, 20)).toBeGreaterThan(
            conditionFactor(c, 80),
          );
        }
      }
    expect(conditionFactor(20, 50)).toBe(1);
    // Outside the speeds the data covers the factor stops changing.
    expect(conditionFactor(-5, 200)).toBe(conditionFactor(-5, 90));
    expect(conditionFactor(-5, 2)).toBe(conditionFactor(-5, 15));
  });
});

describe("trip conditions", () => {
  const route = { legs: [{ to: "Cottage", distance_km: 100 }] };
  it("matches the rated estimate when no temperature is known", () => {
    const result = assessTrip(plan(route), reading());
    expect(result).toMatchObject({
      estimated_battery_used_percentage: 20,
      rated_battery_used_percentage: 20,
      modelled_battery_used_percentage: 20,
      estimated_final_percentage: 60,
      conditions: {
        applied: false,
        outside_temperature_c: null,
        temperature_source: null,
        consumption_factor: 1,
      },
    });
    expect(result.cautious_final_percentage).toBe(
      Math.round((80 - 20 * CONSUMPTION_MODEL.residual_p80) * 10) / 10,
    );
    expect(result.missing_context.join(" ")).toContain("outside_temperature_c");
  });
  it("uses the car's own outside sensor, and a supplied forecast over it", () => {
    const sensed = assessTrip(plan(route), reading(-10));
    expect(sensed.conditions).toMatchObject({
      applied: true,
      outside_temperature_c: -10,
      temperature_source: "vehicle_outside_sensor",
      within_validated_range: true,
    });
    expect(sensed.estimated_battery_used_percentage).toBeCloseTo(
      20 * conditionFactor(-10, null),
      1,
    );
    const forecast = assessTrip(
      plan({ ...route, outside_temperature_c: 20 }),
      reading(-10),
    );
    expect(forecast.conditions).toMatchObject({
      outside_temperature_c: 20,
      temperature_source: "supplied_by_caller",
      consumption_factor: 1,
    });
    expect(
      assessTrip(plan({ ...route, outside_temperature_c: -30 }), reading())
        .conditions.within_validated_range,
    ).toBe(false);
  });
  it("charges a slow cold leg more than a fast one of the same length", () => {
    const result = assessTrip(
      plan({
        outside_temperature_c: -5,
        legs: [
          { to: "Across town", distance_km: 30, duration_minutes: 60 },
          { to: "Highway stop", distance_km: 30, duration_minutes: 20 },
        ],
      }),
      reading(),
    );
    const [slow, fast] = result.legs;
    expect(slow).toMatchObject({ average_speed_kmh: 30 });
    expect(slow.consumption_factor).toBeCloseTo(conditionFactor(-5, 30), 3);
    expect(fast.consumption_factor).toBeCloseTo(conditionFactor(-5, 90), 3);
    expect(slow.consumption_factor!).toBeGreaterThan(fast.consumption_factor!);
    expect(result.estimated_final_percentage).toBeCloseTo(
      80 - 6 * (conditionFactor(-5, 30) + conditionFactor(-5, 90)),
      1,
    );
    expect(result.missing_context).toEqual([]);
  });
  it("flags a plan that only clears the reserve on the expected estimate", () => {
    // 20 C: 250 km uses 50%, leaving 30%; the cautious estimate leaves 25.2%.
    const at = (reserve: number) =>
      assessTrip(
        plan({
          outside_temperature_c: 20,
          reserve_percentage: reserve,
          legs: [{ to: "Far", distance_km: 250 }],
        }),
        reading(),
      );
    expect(at(20)).toMatchObject({
      assessment: "within_reserve",
      cautious_final_percentage: 25.2,
      margin: "comfortable",
    });
    expect(at(28)).toMatchObject({
      assessment: "within_reserve",
      margin: "tight",
    });
    expect(at(35)).toMatchObject({
      assessment: "charging_recommended",
      margin: null,
    });
  });
  it("lets the car's own trips pull the model back, but never below rated use", () => {
    const outcomes = [0.7, 0.75, 0.8].map(
      (consumption_ratio) =>
        ({
          vehicle_id: id,
          consumption_ratio,
          charged_during_trip: false,
        }) as never,
    );
    const cold = assessTrip(
      plan({ ...route, outside_temperature_c: -10 }),
      reading(),
      outcomes,
    );
    expect(cold.calibration.applied_factor).toBe(0.75);
    expect(cold.conditions.consumption_factor).toBeCloseTo(
      conditionFactor(-10, null) * 0.75,
      3,
    );
    const mild = assessTrip(
      plan({ ...route, outside_temperature_c: 20 }),
      reading(),
      outcomes,
    );
    expect(mild.estimated_battery_used_percentage).toBe(20);
    const extreme = assessTrip(
      plan({
        outside_temperature_c: -45,
        legs: [{ to: "Slow", distance_km: 10, duration_minutes: 120 }],
      }),
      reading(),
    );
    expect(extreme.legs[0].consumption_factor).toBe(MAX_CONSUMPTION_FACTOR);
  });
  it("scores an outcome against the modelled use, not the rated use", () => {
    const trip = plan({ ...route, outside_temperature_c: -10 });
    const result = assessTrip(trip, reading());
    const modelled = result.modelled_battery_used_percentage!;
    expect(modelled).toBeGreaterThan(20);
    const outcome = recordOutcome(
      {
        ...trip,
        assessed_start_percentage: 80,
        assessed_used_percentage: result.rated_battery_used_percentage,
        assessed_modelled_percentage: modelled,
      },
      {
        trip_id: trip.id,
        actual_end_percentage: 80 - modelled,
        charged_during_trip: false,
      },
      null,
    );
    expect(outcome.consumption_ratio).toBeCloseTo(1, 2);
  });
});
