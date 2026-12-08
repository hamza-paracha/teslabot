import { setTimeout as sleep } from "node:timers/promises";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { z } from "zod";

const observation = z.object({
  vehicle: z.object({ id: z.string().min(1) }),
  data: z.object({
    source: z.string(),
    retrieved_at: z.iso.datetime(),
    cache_hit: z.boolean(),
    refresh_error: z.string().optional(),
    sections: z.record(
      z.string(),
      z.object({
        observed_at: z.iso.datetime().nullable(),
        is_stale: z.boolean(),
      }),
    ),
  }),
});
const status = z.object({
  connected: z.literal(true),
  vehicle_selected: z.literal(true),
  commands_enabled: z.literal(false),
  usage: z.array(
    z.object({
      category: z.enum(["metadata", "data"]),
      requests: z.number().int().nonnegative(),
    }),
  ),
});
const telemetryStatus = z.object({
  enabled: z.literal(true),
  state: z.object({ last_record_at: z.iso.datetime() }),
});
type Observation = z.infer<typeof observation>;

export class EvidenceError extends Error {}

function requireEvidence(check: unknown, detail: string): asserts check {
  if (!check) throw new EvidenceError(detail);
}

export function workerOrigin(value: string): URL {
  const url = URL.parse(value);
  requireEvidence(
    url?.protocol === "https:" &&
      !url.username &&
      !url.password &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash,
    "Set TESLABOT_URL to the deployed Worker HTTPS origin, without a path.",
  );
  return url;
}

async function read(
  url: URL,
  path: string,
  token: string,
  fetcher: typeof fetch,
) {
  const response = await fetcher(new URL(path, url), {
    headers: { Authorization: `Bearer ${token}`, "Cache-Control": "no-cache" },
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  if (response.status === 404 && path === "/api/vehicle/cached") return null;
  requireEvidence(response.ok, `${path} returned HTTP ${response.status}.`);
  return (await response.json()) as unknown;
}

function parseObservation(value: unknown): Observation {
  const parsed = observation.safeParse(value);
  requireEvidence(
    parsed.success,
    "The Worker did not return observation metadata.",
  );
  return parsed.data;
}

async function reservations(url: URL, token: string, fetcher: typeof fetch) {
  const parsed = status.safeParse(
    await read(url, "/auth/status", token, fetcher),
  );
  requireEvidence(
    parsed.success,
    "Use an operator credential for a connected, selected vehicle.",
  );
  return parsed.data.usage.reduce(
    (counts, row) => {
      counts[row.category] += row.requests;
      return counts;
    },
    { metadata: 0, data: 0 },
  );
}

export async function verifyFleetBurst(
  url: URL,
  token: string,
  operator: string,
  callers: number,
  fetcher: typeof fetch = fetch,
) {
  requireEvidence(
    Number.isInteger(callers) && callers >= 2 && callers <= 25,
    "Choose between 2 and 25 callers.",
  );
  const client = new Client({
    name: "teslabot-live-evidence",
    version: "1.0.0",
  });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", url), {
        fetch: fetcher,
        requestInit: {
          headers: { Authorization: `Bearer ${token}` },
          redirect: "error",
        },
      }),
    );
    const { tools } = await client.listTools();
    requireEvidence(
      tools.some((tool) => tool.name === "tesla_get_snapshot"),
      "Hosted MCP does not advertise tesla_get_snapshot.",
    );

    const month = new Date().toISOString().slice(0, 7);
    const before = await reservations(url, operator, fetcher);
    const started = performance.now();
    const calls = await Promise.allSettled(
      Array.from({ length: callers }, async () => {
        const start = performance.now();
        const result = await client.callTool({
          name: "tesla_get_snapshot",
          arguments: { sections: ["battery"] },
        });
        return { result, elapsedMs: Math.round(performance.now() - start) };
      }),
    );
    const burstMs = Math.round(performance.now() - started);
    const samples = calls.map((call) => {
      requireEvidence(
        call.status === "fulfilled" && !call.value.result.isError,
        "A snapshot read failed. Check that the vehicle is already online and within its API budget.",
      );
      return {
        ...parseObservation(call.value.result.structuredContent),
        elapsedMs: call.value.elapsedMs,
      };
    });
    const after = await reservations(url, operator, fetcher);
    requireEvidence(
      month === new Date().toISOString().slice(0, 7),
      "The account usage window changed mid-run.",
    );
    const freshReads = samples.filter(({ data }) => !data.cache_hit);
    requireEvidence(
      freshReads.length !== 0,
      "The burst only hit the cache. Let it expire naturally and retry with other readers paused.",
    );
    requireEvidence(
      freshReads.length === 1,
      "More than one caller returned a fresh fetch.",
    );
    const refresh = freshReads[0]!;
    // The operator's counters must be for the same car and observation as MCP.
    const cached = parseObservation(
      await read(url, "/api/vehicle/cached", operator, fetcher),
    );
    requireEvidence(
      [...samples, cached].every(
        ({ vehicle, data }) =>
          vehicle.id === refresh.vehicle.id &&
          data.retrieved_at === refresh.data.retrieved_at &&
          data.source === "tesla_fleet_api" &&
          !data.refresh_error &&
          data.sections.battery?.is_stale === false &&
          !!data.sections.battery.observed_at,
      ),
      "The readings did not share one fresh Fleet API battery observation on the same account.",
    );
    const delta = {
      metadata: after.metadata - before.metadata,
      data: after.data - before.data,
    };
    requireEvidence(
      delta.metadata === 1 && delta.data === 1,
      "Account usage did not increase by exactly one vehicle-state and one vehicle-data reservation.",
    );
    return {
      check: "fleet-api-burst",
      transport: "hosted_mcp",
      tools: tools.length,
      callers,
      fresh_fetches: freshReads.length,
      cache_hits: callers - freshReads.length,
      account_reservations: delta,
      burst_ms: burstMs,
      read_samples_ms: samples.map(({ elapsedMs }) => elapsedMs),
    };
  } finally {
    await client.close();
  }
}

export async function verifyTelemetry(
  url: URL,
  token: string,
  waitMs: number,
  fetcher: typeof fetch = fetch,
  pollMs = 3000,
) {
  const until = performance.now() + waitMs;
  let previous: { observation: Observation; relayTime: string } | undefined;
  let vehicleId: string | undefined;
  do {
    const data = await read(url, "/api/vehicle/cached", token, fetcher);
    if (data !== null) {
      const sample = parseObservation(data);
      requireEvidence(
        !vehicleId || sample.vehicle.id === vehicleId,
        "The selected vehicle changed during polling.",
      );
      vehicleId = sample.vehicle.id;
      if (sample.data.source === "tesla_fleet_telemetry") {
        const relay = telemetryStatus.safeParse(
          await read(url, "/api/telemetry", token, fetcher),
        );
        const relayTime = relay.success
          ? relay.data.state.last_record_at
          : null;
        if (previous && relayTime && relayTime > previous.relayTime) {
          for (const [section, value] of Object.entries(sample.data.sections)) {
            const before =
              previous.observation.data.sections[section]?.observed_at;
            if (
              section === "location" ||
              !before ||
              value.is_stale ||
              !value.observed_at
            )
              continue;
            const advance = Date.parse(value.observed_at) - Date.parse(before);
            if (advance > 0) {
              return {
                check: "advancing-fleet-telemetry",
                source: "tesla_fleet_telemetry",
                source_clock_advance_ms: advance,
                tesla_api_calls_from_probe: 0,
              };
            }
          }
        }
        if (relayTime && (!previous || relayTime > previous.relayTime))
          previous = { observation: sample, relayTime };
      } else {
        previous = undefined;
      }
    }
    const remaining = until - performance.now();
    if (remaining <= 0) break;
    await sleep(Math.min(pollMs, remaining));
  } while (performance.now() < until);
  throw new EvidenceError(
    "No advancing non-location telemetry was observed in the cache.",
  );
}
