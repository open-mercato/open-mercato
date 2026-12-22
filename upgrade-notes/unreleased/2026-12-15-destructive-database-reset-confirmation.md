---
spec: .ai/specs/2026-12-15-destructive-database-reset-confirmation.md
---

## Confirm destructive database resets

`mercato init --reinstall` displays the PostgreSQL target, current schema and table count before proceeding. In a terminal, type the database name shown to confirm. Legacy unattended reinstall without `--yes` remains accepted throughout the 0.12.x compatibility bridge and prints a localized deprecation warning before mutation. It still erases the displayed target without prompting: audit DATABASE_URL and Redis scope before running existing automation. Explicit `--yes` suppresses the warning. Update automation that deliberately resets a database now.

Implicit non-terminal approval is deprecated, with **earliest-removal=0.13.0**, after at least one minor bridge release has shipped. A future removal change will require `--yes` and document the removal; this change has no automatic cutoff. Terminal invocations require the exact database name or `--yes` already. No security-exception waiver is used. No database migration or configuration-default change.

| Environment | Unattended reinstall |
| --- | --- |
| Direct CLI | `mercato init --reinstall --yes` |
| Monorepo | `yarn reinstall -- --yes` |
| Monorepo reset and start | `yarn dev:greenfield --yes` |
| Standalone | `yarn reinstall --yes` or `yarn setup --reinstall --yes` |

For interactive monorepo reinstall, run `yarn workspace @open-mercato/app reinstall` to keep terminal input available. Greenfield displays its target and still requires `--yes` or `-y`. Use `yarn db:greenfield -- --yes` in the monorepo or `yarn db:greenfield --yes` in a standalone app.

With no `REDIS_KEY_PREFIX`, reinstall clears the logical Redis database selected by `REDIS_URL`. Set a distinct prefix for each app sharing a logical database to limit a reinstall to that app's prefixed keys.
