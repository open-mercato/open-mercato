---
title: "Enterprise Application Performance Monitoring (APM) module"
date: 2026-12-20
type: feature
audience: operators, developers
packages:
  - "@open-mercato/enterprise"
  - "@open-mercato/ui"
  - "@open-mercato/core"
---

# Enterprise Application Performance Monitoring (APM)

Added the opt-in commercial **Enterprise APM** module (`packages/enterprise/src/modules/apm`) providing a single-screen installation-wide health and performance dashboard at **Settings → System → Performance Monitoring** (`/backend/config/performance-monitoring`) backed exclusively by a dedicated external PostgreSQL 15+ database.

## Enabling Enterprise APM

1. Provision a dedicated external PostgreSQL 15+ database (for local development, run `docker compose --profile apm up -d` to start the optional `apm-postgres` service on port `5433`).
2. Set the activation flags and external connection URL:
   - `OM_ENABLE_ENTERPRISE_MODULES=true`
   - `OM_ENABLE_ENTERPRISE_MODULES_APM=true`
   - `OM_APM_DATABASE_URL=postgres://postgres:postgres@localhost:5433/open-mercato-apm`
3. Re-run `yarn generate` and rebuild the app so the opt-in module routes, CLI command, and lazy worker bootstrap are registered.
4. Migrations apply automatically on startup (`OM_APM_AUTO_MIGRATE=true`), or run `yarn mercato apm migrate` manually.

## Safety & Isolation Notes

- **Zero main-DB writes:** Guard L1 hard-blocks `OM_APM_DATABASE_URL` if it targets the main application database or any database containing Open Mercato application tables.
- **Production cluster isolation:** Guard L2 blocks startup and `yarn mercato apm migrate` in `NODE_ENV=production` if `OM_APM_DATABASE_URL` shares a PostgreSQL cluster with `DATABASE_URL` unless `OM_APM_ALLOW_SHARED_PG_CLUSTER=true` is explicitly set.
- **Emergency kill switch:** Set `OM_APM_ENABLED=false` to pause in-process collection while keeping historical performance data viewable in a non-green historical view.
