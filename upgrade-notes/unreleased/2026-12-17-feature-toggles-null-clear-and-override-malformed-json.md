## Feature toggles null-clear and malformed override payload responses

No database migration.

- `PUT /api/feature_toggles/global` (command `feature_toggles.global.update`) now clears `description` or `category` when the caller explicitly passes `null`. Previously, `null` was ignored and the stored value was kept. Callers that intend to leave either field unchanged should omit it from the payload. The admin edit form and existing stored data are unaffected.
- `PUT /api/feature_toggles/overrides` now returns `400 { "error": "Invalid payload", "details": ... }` instead of `500 { "error": "Failed to update override" }` when the request body is empty or not valid JSON. No stored data is affected.
