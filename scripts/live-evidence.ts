import { parseArgs } from "node:util";
import {
  EvidenceError,
  verifyFleetBurst,
  verifyTelemetry,
  workerOrigin,
} from "./lib/live-evidence";

const help = `Usage: npm run evidence:live -- fleet-burst [--callers 10]
       npm run evidence:live -- telemetry [--wait-seconds 60]

Set TESLABOT_URL and TESLABOT_MCP_TOKEN through your environment.
fleet-burst also requires TESLABOT_OPERATOR_TOKEN for the same account.
fleet-burst reads Tesla Fleet API data and can consume API budget.
telemetry reads only D1-backed cached observations and relay status. Neither mode wakes the car.`;

try {
  const { values, positionals } = parseArgs({
    options: {
      callers: { type: "string" },
      "wait-seconds": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
  });
  if (values.help) {
    console.log(help);
  } else {
    const [mode] = positionals;
    if (
      positionals.length !== 1 ||
      (mode !== "fleet-burst" && mode !== "telemetry")
    )
      throw new EvidenceError(help);
    const url = workerOrigin(process.env.TESLABOT_URL ?? "");
    const token = process.env.TESLABOT_MCP_TOKEN;
    if (!token || /[\r\n]/.test(token))
      throw new EvidenceError(
        "Set TESLABOT_MCP_TOKEN to the MCP bearer credential.",
      );
    let report;
    if (mode === "fleet-burst") {
      const operator = process.env.TESLABOT_OPERATOR_TOKEN;
      if (!operator || /[\r\n]/.test(operator))
        throw new EvidenceError(
          "Set TESLABOT_OPERATOR_TOKEN for the same account.",
        );
      if (values["wait-seconds"] !== undefined)
        throw new EvidenceError("--wait-seconds is only for telemetry.");
      report = await verifyFleetBurst(
        url,
        token,
        operator,
        Number(values.callers ?? 10),
      );
    } else {
      const seconds = Number(values["wait-seconds"] ?? 60);
      if (
        !Number.isInteger(seconds) ||
        seconds < 5 ||
        seconds > 300 ||
        values.callers !== undefined
      )
        throw new EvidenceError(
          "Use --wait-seconds between 5 and 300 for telemetry.",
        );
      report = await verifyTelemetry(url, token, seconds * 1000);
    }
    console.log(
      JSON.stringify(
        { checked_at: new Date().toISOString(), ...report },
        null,
        2,
      ),
    );
  }
} catch (error) {
  // Transport errors can carry remote response bodies. Do not print them.
  console.error(
    error instanceof EvidenceError
      ? error.message
      : "Live check failed; verify arguments, HTTPS reachability and credentials.",
  );
  process.exitCode = 1;
}
