# Scheduler Trigger Providers QA

Verify all scheduler trigger provider profiles (`default`, `open-mercato/local`, `open-mercato/bullmq`, and `open-mercato/postgres`), the superadmin-only health API and UI panel, two-controller PostgreSQL concurrency/crash recovery, and CLI status output.

## Prerequisites

- Node 24, Yarn, Docker, and Playwright Chromium (`yarn playwright install chromium`)
- Built workspace packages and generated registries:

```bash
yarn install --immutable
yarn build:packages
yarn generate
yarn build:packages
```

## Full Automated QA Run (Unit + Real PostgreSQL + Ephemeral Browser + Screenshots)

```bash
yarn tsx scripts/qa/scheduler-trigger-providers.ts --artifacts .ai/qa/test-results/scheduler-trigger-providers
```

| Profile | `OM_SCHEDULER_TRIGGER_PROVIDER` | `QUEUE_STRATEGY` | What is verified |
| --- | --- | --- | --- |
| `default` | *(unset)* | *(unset / local)* | Stock local/BullMQ compatibility, `GET /api/scheduler/trigger-status` RBAC/sanitization, CLI `mercato scheduler status`, UI panel states & `403` hiding |
| `local` | `open-mercato/local` | `local` | Local trigger provider package (`@open-mercato/scheduler-provider-local`) contract, settings validation, health check, and browser UI panel |
| `bullmq` | `open-mercato/bullmq` | `async` | BullMQ trigger provider package (`@open-mercato/scheduler-provider-bullmq`) contract, Redis-backed browser app, superadmin status panel & table continuity |
| `postgres` | `open-mercato/postgres` | `async` | PostgreSQL active-clock provider package (`@open-mercato/scheduler-provider-postgres`) contract, two-controller real PostgreSQL `SKIP LOCKED` + crash-after-claim + stale-claim `attention_required` + batched pruning, `AUTO_SPAWN_SCHEDULER=true` under `async`, browser UI states |

## Focused Commands

Run unit + real Testcontainers PostgreSQL two-controller qualification without booting the browser app:

```bash
yarn tsx scripts/qa/scheduler-trigger-providers.ts --provider postgres --unit-only
```

Run browser QA and screenshot capture for one provider profile:

```bash
yarn tsx scripts/qa/scheduler-trigger-providers.ts --provider default --browser-only --artifacts .ai/qa/test-results/scheduler-trigger-providers
yarn tsx scripts/qa/scheduler-trigger-providers.ts --provider local --browser-only --artifacts .ai/qa/test-results/scheduler-trigger-providers
yarn tsx scripts/qa/scheduler-trigger-providers.ts --provider bullmq --browser-only --artifacts .ai/qa/test-results/scheduler-trigger-providers
yarn tsx scripts/qa/scheduler-trigger-providers.ts --provider postgres --browser-only --artifacts .ai/qa/test-results/scheduler-trigger-providers
```

## Expected Screenshot Evidence

Each `--browser-only` / full profile run writes non-empty PNG screenshots under `<artifacts>/<profile>/screenshots/` plus `<artifacts>/<profile>/environment.json`:

1. `superadmin-healthy-status.png` — Superadmin on `/backend/config/scheduled-jobs` seeing the `Recurring triggers` panel (`Healthy`/`Unknown` live state) above the schedule list.
2. `superadmin-degraded-status.png` — Degraded trigger provider state with warning Alert, sanitized `reasonCode` (`attention_required`), and intact schedule table.
3. `superadmin-unknown-fallback.png` — `503` status failure falling back to local `Unknown` state while the scheduled jobs list stays usable.
4. `superadmin-mobile-status.png` — Mobile (`390×844`) responsive layout verification.
5. `non-superadmin-panel-hidden.png` — Non-superadmin (`admin`) viewer seeing the scoped job list with zero `/api/scheduler/trigger-status` requests and no trigger status panel mounted.

## Manual CLI Spot Checks

```bash
# Check baseline & Trigger Provider health block (including Reason and Attention Required)
yarn mercato scheduler status

# Run PostgreSQL active-clock controller explicitly
OM_SCHEDULER_TRIGGER_PROVIDER=open-mercato/postgres QUEUE_STRATEGY=async yarn mercato scheduler start
```
