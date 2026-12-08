# Verification

These development checks do not require an owner sign-in.

## Repeatable checks

```sh
npm ci
npm run check
npm run plugin:build
```

The check command runs formatting, TypeScript, Vitest and a Worker dry-run build. It makes no live Tesla requests.

GitHub Actions also runs `npm run smoke:workerd` against a local Worker with fresh D1 storage. It checks health, hosted MCP authorization and a tool call, and a cron event without Tesla credentials. A separate CI job runs the Python telemetry relay suite.

The integrated `account-to-agent workflow` test in `tests/workflow.test.ts` uses real application route handlers, a local Cloudflare D1 database, application encryption and an official MCP client/server transport. Shared fixtures and database lifecycle live in `tests/helpers/app.ts`; endpoint tests remain in `tests/integration.test.ts`. Only Tesla's network responses are mocked. The workflow checks:

1. Authorization URL requests a fresh login; state and a browser-bound cookie come from the real login route.
2. The callback exchanges a fixture authorization code and establishes an admin session.
3. Discovery returns an opaque identifier without the VIN; a sole vehicle still requires explicit selection.
4. The MCP client requests battery data through the actual Worker routes and normalizes a fixture vehicle response.
5. Repeated reads use the cache. Trip and calendar/weather planning reuse the same observation without additional Tesla calls.
6. A near departure with cold forecast and insufficient estimated reserve produces review suggestions, never vehicle commands or actual notifications.
7. Responses exclude fixture Tesla tokens, backend credentials and VIN; persisted records do not contain the plaintext refresh token.
8. Expired tokens refresh and persist the rotated refresh token.
9. Disconnect removes the owner credentials and invalidates the browser session; subsequent battery reads fail.

Other tests cover state expiry/replay and wrong-browser rejection, denied consent, partner registration, permissions, sleeping/offline vehicles, timeouts, rate limits, budgets, stale data, route assumptions, sensor availability, quiet hours across DST, cancellation/recurring instances and delivery deduplication.

## Without a Tesla

These commands use a local D1 database, freshly generated credentials and a synthetic Tesla upstream. They make no network requests. `npm test` runs the same scenarios.

- `npm run demo` asks "Can I make the round trip?" through the real `tesla_plan_trip` MCP tool, Worker routes, cache and trip planner. It follows the same saved trip while the car is online, asleep with a three-hour-old reading, and back online. It then injects a local D1 write failure for one telemetry account and resends the same batch to the Worker with the same idempotency key. Use `--scenario fresh|asleep` for the standalone trip scenarios and `--json` for structured output.
- `npm run bench` measures parallel cold, warm, mixed and sleeping-car reads. It reports Tesla requests and p50/p95 latency along with the command and environment, and exits non-zero if the cache, shared refresh or request budget invariants fail. See [benchmarks](BENCHMARKS.md).
- `npm run sandbox` runs the deployed bundle (`wrangler deploy --dry-run`) in workerd with a local D1 database, against a mock Tesla: OAuth consent and token endpoint, the Fleet API with every field teslabot reads, the telemetry signer and a notification inbox. A scripted journey checks the owner connecting and signing in with Tesla, vehicle selection, all eight tools over hosted `/mcp`, caching and a sleeping car (no wake), token refresh and rotation, cron alerts and deduplication, live-data ingest, an invited driver's isolation, account deletion and disconnect. It also checks that nothing reaches the network and that no tool output or D1 row holds a VIN, token or secret. Add `--location` for `ENABLE_LOCATION=true`. `--serve` keeps it running at `http://localhost:8787` with a mock Tesla sign-in page and a control panel at `/__mock/` for changing the simulated cars, running the cron and reading delivered notifications.
- `npm run telemetry:replay` replays a synthetic drive through the telemetry ingest path and alert runner. It checks the final per-account reading and reminder count against [the fixture](../tests/fixtures/telemetry-drive.json); see [live data](TELEMETRY_SETUP.md#testing).

## Safe deployed checks

For an operator with the deployed public key available locally:

```sh
TESLABOT_URL=https://YOUR_DEPLOYED_HOST npm run smoke
```

This verifies health, exact public-key matching, blocked unauthenticated sensitive routes and absence of a private-key endpoint. It makes no Tesla API calls.

With the private MCP configuration supplied securely, `npm run plugin:verify` launches the built stdio MCP server and lists authorized vehicles through the real backend. That can contact Tesla. It does not wake or control the vehicle. Never run it as part of uncredentialed CI, and never commit the configuration.

### Record live evidence

These opt-in checks target a deployed Worker connected to a real Tesla. The
existing mocked tests and benchmark still run independently. Set `TESLABOT_URL`
and load the account's `TESLABOT_MCP_TOKEN` into your environment from your
secret store. Supply `TESLABOT_OPERATOR_TOKEN` for the same account for the
burst check. Do not paste credentials into the command or publish them.

```sh
npm run evidence:live -- telemetry --wait-seconds 90
npm run evidence:live -- fleet-burst --callers 10
```

- **Telemetry:** Reads cached observations and cached relay status, without
  contacting Tesla. Passes when both the relay's receipt time and a non-location
  section's source time advance for the selected vehicle and the newer reading
  is fresh. Run while the configured vehicle is already sending telemetry.
  A static cached reading, stale data, or Fleet API data alone are not
  evidence of a live stream.
- **Fleet burst:** Pause other readers for this account, let the cache expire
  naturally, and run while the vehicle is already online. The script sends one
  concurrent burst to the hosted MCP snapshot tool. It requires one fresh
  Fleet API observation, the remaining reads hitting that same observation,
  and exactly one metadata and one data reservation in the Worker counters.
  The reads can consume Tesla API budget and refresh expired OAuth tokens;
  they do not clear the cache, wake the car, or send vehicle commands.

Successful output contains counts and timing only, not vehicle identifiers,
readings, locations, tokens, or response bodies. The script fails instead of
reporting a pass if the conditions are not met. A burst shows observed request
sharing for one account in one run, not Tesla billing, production p95, or a
before/after improvement. For an actual latency comparison, repeat on both
versions under comparable conditions and report the sample size and setup.
The report gives the individual read durations rather than a percentile from
a single burst.

## Deployment acceptance checklist

For each installation:

1. Run the production smoke check for HTTPS, public-key matching and route protection.
2. Complete Tesla OAuth and explicitly select an authorized vehicle.
3. Compare a timestamped battery reading with the Tesla app.
4. Invoke a read-only tool from the intended MCP host.
5. Test a calendar briefing on demand with the host's route and weather tools.
6. Configure scheduling and notification delivery in the host, using the user's opt-in preferences.

Vehicle commands and automatic wake requests are outside the read-only integration.
