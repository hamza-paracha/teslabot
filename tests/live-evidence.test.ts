import { describe, expect, it, vi } from "vitest";
import {
  verifyFleetBurst,
  verifyTelemetry,
} from "../scripts/lib/live-evidence";
import app from "../src/index";
import { hash } from "../src/security/crypto";
import { e, fixture, origin, req, store, tokens, vin } from "./helpers/app";

const id = "a".repeat(24);
const worker: typeof fetch = (input, init) =>
  app.fetch(new Request(input, init), e);

describe("live evidence with an isolated Worker and mock upstream", () => {
  it("counts a cold hosted MCP refresh but rejects a warm burst as evidence", async () => {
    await store.putMany({ selected: { id, vin }, owner_tokens: tokens() });
    const upstream = vi.fn(async (input: RequestInfo | URL) => {
      const now = Date.now();
      return Response.json({
        response: String(input).includes("/vehicle_data")
          ? {
              charge_state: { ...fixture.charge_state, timestamp: now },
              climate_state: { ...fixture.climate_state, timestamp: now },
              vehicle_state: { ...fixture.vehicle_state, timestamp: now },
            }
          : { vin, state: "online", display_name: "Car" },
      });
    });
    vi.stubGlobal("fetch", upstream);
    const run = () =>
      verifyFleetBurst(
        new URL(origin),
        e.MCP_TOKEN!,
        e.ADMIN_TOKEN!,
        5,
        worker,
      );
    const report = await run();
    expect(report).toMatchObject({
      transport: "hosted_mcp",
      tools: 8,
      callers: 5,
      fresh_fetches: 1,
      cache_hits: 4,
      account_reservations: { metadata: 1, data: 1 },
    });
    expect(report.read_samples_ms).toHaveLength(5);
    expect(JSON.stringify(report)).not.toContain(id);
    await expect(run()).rejects.toThrow("only hit the cache");
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("requires an advancing telemetry section without requesting Tesla data", async () => {
    const upstream = vi.fn();
    vi.stubGlobal("fetch", upstream);
    const now = Date.now();
    const token = "t".repeat(48);
    e.TELEMETRY_INGEST_TOKEN = token;
    await store.putMany({
      selected: { id, vin },
      telemetry_state: {
        enabled_at: new Date(now).toISOString(),
        expires_at: new Date(now + 86400000).toISOString(),
        last_record_at: null,
        connected: null,
        rotated_at: null,
      },
    });
    await e.DB.prepare(
      "INSERT INTO telemetry_vehicles(vin_hash,account,vehicle_id,created) VALUES(?,?,?,?)",
    )
      .bind(await hash("vin:" + vin), "", id, now)
      .run();
    const ingest = async (time: number, charge: number) => {
      const response = await req(
        "/telemetry/ingest",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            records: [
              {
                topic: "tesla_V",
                payload: {
                  vin,
                  createdAt: new Date(time).toISOString(),
                  data: [
                    { key: "BatteryLevel", value: { doubleValue: charge } },
                  ],
                },
              },
            ],
          }),
        },
        false,
      );
      expect(response.status).toBe(200);
    };
    await ingest(now - 1000, 70);
    await expect(
      verifyTelemetry(new URL(origin), e.MCP_TOKEN!, 0, worker),
    ).rejects.toThrow("No advancing");
    let polls = 0;
    const changing: typeof fetch = async (input, init) => {
      if (
        new URL(String(input)).pathname === "/api/vehicle/cached" &&
        ++polls === 2
      )
        await ingest(now, 71);
      return worker(input, init);
    };
    await expect(
      verifyTelemetry(new URL(origin), e.MCP_TOKEN!, 2000, changing, 1),
    ).resolves.toMatchObject({
      check: "advancing-fleet-telemetry",
      source_clock_advance_ms: 1000,
      tesla_api_calls_from_probe: 0,
    });
    expect(upstream).not.toHaveBeenCalled();
  });
});
