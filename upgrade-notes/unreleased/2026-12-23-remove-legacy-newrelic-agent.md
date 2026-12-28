---
pr: 14127
spec: .ai/specs/2026-04-29-telemetry-and-otel.md
---

## Legacy New Relic host-agent preload and root config removed (#14127)

No database migration.

Following the deprecation notice shipped in `0.11.0` (#12171, `earliest-removal=0.12.0`), Open Mercato `0.12.0` removes the legacy New Relic Node.js host-agent integration:

- Removed the root `newrelic.js` config file and its Docker image copies (`Dockerfile`, `docker/preview/Dockerfile`).
- Removed `applyLegacyNewRelicAgentPreload` (along with `LEGACY_NEW_RELIC_AGENT_DEPRECATION_WARNING` and `resetLegacyNewRelicWarningForTests`) from `packages/cli/src/lib/server-process-environment.ts`. Setting `NEW_RELIC_LICENSE_KEY` no longer automatically injects `-r newrelic` into `NODE_OPTIONS` during `mercato server start` / `mercato server dev`.
- Removed the bundled `newrelic` dependency from the monorepo root `package.json`, `apps/mercato/package.json`, and `packages/create-app/template/package.json.template` (along with orphaned `@newrelic/*` and `@datadog/pprof` `dependenciesMeta` entries), and removed the legacy `NEW_RELIC_*` environment passthroughs from `.env.example` and fullapp Docker Compose files.
- `buildServerProcessEnvironment` now preserves operator-configured `NODE_OPTIONS` untouched (it no longer strips manual `-r newrelic` / `--require=newrelic` entries). Its optional second `warn` parameter is retained as a `@deprecated` no-op in `0.12.0` (`earliest-removal=0.13.0`) so existing two-argument TypeScript callers keep compiling; update call sites to `buildServerProcessEnvironment(environment)`.

`TELEMETRY_BACKEND=newrelic` in `@open-mercato/telemetry` is **not affected** — it exports traces, metrics, and logs over standard OTLP without requiring the `newrelic` package.

### Operator migration

Pick one before deploying `0.12.0`:

- **Recommended: export over OTLP.** Unset `NEW_RELIC_LICENSE_KEY`, and configure `TELEMETRY_BACKEND=newrelic`, `OTEL_EXPORTER_OTLP_ENDPOINT` (`https://otlp.nr-data.net`, or `https://otlp.eu01.nr-data.net` for EU accounts), and `OTEL_EXPORTER_OTLP_HEADERS=api-key=<your-ingest-license-key>`. Run `yarn mercato telemetry init` if your app is not wired for `@open-mercato/telemetry` yet. See the [telemetry guide](../../apps/docs/docs/framework/runtime/telemetry.mdx).
- **Keep the New Relic APM host agent yourself.** Install `newrelic` in your app's own `dependencies`, provide your own `newrelic.js` (make sure credential/signature request headers such as `cookie`, `authorization`, `x-api-key`, `x-sudo-token`, `x-webhook-signature`, and `svix-signature` are excluded and log forwarding stays disabled unless logs are reviewed for PII/secrets), and pass `NODE_OPTIONS="-r newrelic"` in your runtime environment.
