---
kind: upgrade-note
---

## Planner rule and rule-set writes flag unresolvable `timezone` values (#7034)

No database migration.

The `timezone` deprecation introduced for the availability replace endpoints (#5868) now also covers rules and rule sets: `POST`/`PUT /api/planner/availability` and `POST`/`PUT /api/planner/availability-rule-sets` still store an unresolvable `timezone` as given, but log the same `[deprecated]` warning, because everything that reads the value back falls back to UTC. Updates warn only when the request carries `timezone`.

The schemas (`plannerAvailabilityRuleCreateSchema`, `plannerAvailabilityRuleUpdateSchema`, `plannerAvailabilityRuleSetCreateSchema`, `plannerAvailabilityRuleSetUpdateSchema`) are unchanged and will start returning `400` in the same future minor release as the replace endpoints.

**Action for API callers:** send a valid IANA zone name (anything `Intl.DateTimeFormat` accepts, e.g. `Europe/Warsaw`, `UTC`, `Etc/GMT+2`). Look for `Unresolvable availability timezone` warnings in the `planner` logs to find affected callers.
