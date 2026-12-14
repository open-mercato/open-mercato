---
pr: 12406
---

## pg connect spans no longer exported under OTLP (#12406)

No database migration. Applies only with `TELEMETRY_BACKEND=otlp` (or `signoz` / `newrelic`).

- **Behaviour change.** The pg instrumentation now runs with `ignoreConnectSpans: true`, so traces no longer contain `pg-pool.connect` / `pg.connect` spans. `pg.query` spans are unchanged.
- **Action:** dashboards or alerts built on those spans should use the `om.db.pool.wait_time` metric for pool wait time.
