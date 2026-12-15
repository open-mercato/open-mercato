---
spec: .ai/specs/2026-12-15-destructive-database-reset-confirmation.md
---

## Confirm destructive database resets

`mercato init --reinstall` displays the PostgreSQL target, current schema and table count before proceeding. In a terminal, type the database name shown to confirm. Unattended reinstall now exits unless the caller supplies `--yes`. Update automation that deliberately resets a database.

| Environment | Unattended reinstall |
| --- | --- |
| Direct CLI | `mercato init --reinstall --yes` |
| Monorepo | `yarn reinstall -- --yes` |
| Monorepo reset and start | `yarn dev:greenfield --yes` |
| Standalone | `yarn reinstall --yes` or `yarn setup --reinstall --yes` |

For interactive monorepo reinstall, run `yarn workspace @open-mercato/app reinstall` to keep terminal input available. Greenfield displays its target and still requires `--yes` or `-y`. Use `yarn db:greenfield -- --yes` in the monorepo or `yarn db:greenfield --yes` in a standalone app.

With no `REDIS_KEY_PREFIX`, reinstall clears the logical Redis database selected by `REDIS_URL`. Set a distinct prefix for each app sharing a logical database to limit a reinstall to that app's prefixed keys.
