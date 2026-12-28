---
pr: 13315
spec: .ai/specs/2026-08-14-availability-contract.md
---

## Availability: expiring abandoned checkout holds and checking them against `wms`

Additive. The jobs run as soon as the schedules exist, but they find nothing until checkout writes holds in a later release.

- Two new queue workers, one schedule each per tenant when the `scheduler` module is enabled: `availability-expire-reservations` (every 60 seconds) expires active checkout holds past their TTL and releases their `wms` rows; `availability-reconcile-reservations` (every hour) compares holds with their `wms` rows. The drift check releases an active hold that lost a row, releases old checkout rows that no active or committed hold of their session lists (including the rows a `stock_lost` hold kept), converts the checkout rows of a committed hold to the order, and reports a committed hold that lost a row. It reads only holds committed in the last 7 days. Every finding is reported through telemetry under an `availability.drift.*` code.
- New tenants get both schedules from `setup.ts`. **Existing tenants:** run the `availability.register-reservation-sweep-schedules` upgrade action (version `0.12.0`, once per tenant) from the upgrade banner or the upgrade-actions CLI with `UPGRADE_ACTIONS_ENABLED=true`. Without it no abandoned hold is ever freed. The action keeps a schedule that already exists, so a sweep an operator disabled stays disabled.
- New event id `availability.reservation.expired` (persistent). A hold the drift check releases emits `availability.reservation.released` with reason `reconciled`.
- `availability` now declares `scheduler` in `optionalRequires`. Without it no schedule is registered and the workers never run.
- The `wmsReservationService` DI service gains the `@internal` `listActiveReservationsBySourceType`, used only by the drift check.

This upgrade requires no database migration.
