---
pr: 14352
---

## OSS operational retention for `audit_logs.action_logs` and Enterprise per-tenant opt-off (#14352)

No database migration required.

- **Behaviour change (default 365-day retention for `action_logs`):** The `audit_logs` module now ships a scheduled OSS operational retention worker (`audit_logs:retention-prune` on queue `retention-prune`, daily at `03:00 UTC`) controlled by `OM_AUDIT_LOGS_ACTION_LOGS_RETENTION_DAYS`:
  - Unset or empty defaults to **365 days**.
  - Set `OM_AUDIT_LOGS_ACTION_LOGS_RETENTION_DAYS=0` to disable installation-wide action-log pruning (retaining prior keep-forever default behavior).
  - Any positive integer `>= 1` sets a custom installation-wide window in days. Invalid values fall back to `365` and log a one-time warning naming the variable.
  - The pruner deletes expired ordinary `action_logs` rows (including platform/system rows with `tenant_id IS NULL`) while preserving in-flight `undoing`/`redoing` rows and `privacy.*` / `data_exit.subject*` DSR evidence.
- **Enterprise `/backend/privacy` precedence & API change (`0` = explicit per-tenant opt-off):**
  - `GET /api/privacy/settings` adds additive `installationDefaultDays: number | null` on each retention class (populated declaratively from `PrivacyDataClass.retentionInstallationDefault`).
  - `PUT /api/privacy/settings` now accepts `0` in addition to `null` and `[minDays..36500]`:
    - `null` (empty field in `/backend/privacy`): inherit the active installation default when present (OSS worker prunes the tenant), or keep indefinitely when no installation default is active.
    - `0`: explicit per-tenant opt-off — both the OSS `audit_logs:retention-prune` worker and the Enterprise retention runner skip this tenant and keep records indefinitely.
    - `>= minDays` (`>= 90` for `action_logs`): custom per-tenant retention managed by Enterprise retention (skipped by the OSS worker).
  - Positive values below `minDays` (e.g. `1..89` for `action_logs`), negative integers, and values above `36500` continue to return HTTP `422`.
- **Action for existing installations:**
  - If you want to keep existing `action_logs` older than 365 days on upgrade, set `OM_AUDIT_LOGS_ACTION_LOGS_RETENTION_DAYS=0` before enabling the schedule (or set `0` per tenant in `/backend/privacy` on Enterprise).
  - New installations register the `audit_logs:retention-prune` schedule during `seedDefaults`. Existing installations that have not yet run the `configs.register-retention-schedules` upgrade action (`version 0.11.0`) can run it to register all declared operational retention schedules; installations that already ran `0.11.0` will not be re-prompted in the UI and should run `yarn mercato seed:defaults --module audit_logs` to register `audit_logs:retention-prune`.
