---
spec: .ai/specs/2026-06-09-phone-calls-core-hub-and-tillio-provider.md
---

## Phone calls: call detail page and `web` direction

No database migration.

- `PhoneCallDirection` (`@open-mercato/shared/modules/phone_calls/types`) and `phoneCallDirectionSchema` gain `'web'` for conversations held in a browser or app with no phone leg. Code that switches exhaustively over the type must handle the new value; the `direction` column is `text`, so stored rows are unaffected.
- New read route `GET /api/phone_calls/calls/:id` (guard `phone_calls.view`) returns `{ call, participants }`, organization-scoped; another organization's call is a `404`. The recording link and raw provider payload are not part of the response. `GET /api/phone_calls/calls?id=<uuid>` keeps working.
- New backend page `/backend/phone_calls/[id]`, linked from the call list rows, with the injection spot `detail:phone_calls.call:sections` for provider-owned sections.
