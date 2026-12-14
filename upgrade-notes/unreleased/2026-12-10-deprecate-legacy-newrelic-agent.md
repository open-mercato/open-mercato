---
pr: 12171
spec: .ai/specs/2026-04-29-telemetry-and-otel.md
---

## Legacy New Relic agent preload deprecated (#12171)

**Deprecation, no behaviour change in 0.11.x.** Setting `NEW_RELIC_LICENSE_KEY` still makes `mercato server start` and `mercato server dev` preload the legacy New Relic Node agent (`-r newrelic`), and `newrelic` stays in the root, `apps/mercato` and standalone-template `package.json`. The CLI now prints a one-time `[deprecated]` warning when it adds that preload.

Earliest removal: **0.12.0**. That release drops the automatic preload, the bundled `newrelic` dependency and the repository `newrelic.js`. `TELEMETRY_BACKEND=newrelic` in `@open-mercato/telemetry` is not affected; it exports over OTLP and does not use the `newrelic` package.

Before upgrading to 0.12.0, pick one:

- **Recommended: export over OTLP.** Unset `NEW_RELIC_LICENSE_KEY` and set `TELEMETRY_BACKEND=newrelic`, `OTEL_EXPORTER_OTLP_ENDPOINT` (`https://otlp.nr-data.net`, or `https://otlp.eu01.nr-data.net` for EU accounts) and `OTEL_EXPORTER_OTLP_HEADERS=api-key=<your license key>`. Run `yarn mercato telemetry init` if the app has no telemetry wiring yet. See the [telemetry guide](../../apps/docs/docs/framework/runtime/telemetry.mdx).
- **Keep the APM agent yourself.** Add `newrelic` to your app's own `dependencies`, keep or copy a `newrelic.js` config (the repository's copy excludes credential headers and disables log forwarding by default), and put `-r newrelic` in `NODE_OPTIONS`. Note that while the bridge exists, `mercato server` removes a manual `-r newrelic` from `NODE_OPTIONS` when `NEW_RELIC_LICENSE_KEY` is unset; keep the key set until you upgrade to 0.12.0.
