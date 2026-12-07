// Trip-consumption model fitted on recorded EV trips; see docs/ENERGY_MODEL.md.
// Coefficients are copied from analysis/model.json and pinned by tests/consumption.test.ts.
export const CONSUMPTION_MODEL = {
  base: 91.419,
  per_hour: 1058.186,
  aero: 105.044,
  heat_per_hour: 114.506,
  heat_per_km: 1.057,
  cool_per_hour: 77.256,
  heat_below_c: 18,
  cool_above_c: 25,
  mild_c: 20,
  speed_domain_kmh: [15, 90],
  temperature_domain_c: [-14, 36],
  // Actual / predicted energy over the replayed trips: the cautious margin.
  residual_p80: 1.096,
} as const;

// Without a routed duration, assume the fast end of the validated range: the
// smallest correction, so the model adds only what holds at any speed.
export const DEFAULT_SPEED_KMH = 90;
export const MAX_CONSUMPTION_FACTOR = 2.5;

const clamp = (value: number, [low, high]: readonly [number, number]) =>
  Math.min(high, Math.max(low, value));

function whPerKm(temperatureC: number, speedKmh: number) {
  const m = CONSUMPTION_MODEL;
  const cold = Math.max(0, m.heat_below_c - temperatureC);
  const hot = Math.max(0, temperatureC - m.cool_above_c);
  return (
    m.base +
    m.per_hour / speedKmh +
    m.aero * (speedKmh / 100) ** 2 +
    (m.heat_per_hour * cold) / speedKmh +
    m.heat_per_km * cold +
    (m.cool_per_hour * hot) / speedKmh
  );
}

// Energy per km relative to the same drive at 20 C. Never below 1: heating and
// cooling only add load, and speed is clamped to the range the data covers.
export function conditionFactor(temperatureC: number, speedKmh: number | null) {
  const speed = clamp(
    speedKmh ?? DEFAULT_SPEED_KMH,
    CONSUMPTION_MODEL.speed_domain_kmh,
  );
  return (
    whPerKm(temperatureC, speed) / whPerKm(CONSUMPTION_MODEL.mild_c, speed)
  );
}

export const withinTemperatureDomain = (temperatureC: number) =>
  temperatureC >= CONSUMPTION_MODEL.temperature_domain_c[0] &&
  temperatureC <= CONSUMPTION_MODEL.temperature_domain_c[1];
