---
spec: .ai/specs/2026-06-09-phone-calls-core-hub-and-tillio-provider.md
---

## Phone calls: versioned, encrypted call transcripts

**Action:** run `yarn db:migrate`, then run the upgrade action `phone_calls.seed-transcript-encryption-map` once per tenant.

- **Migration.** `Migration20261211093949_phone_calls` creates `phone_call_transcript_versions` (unique `phone_call_id` + `version`). No existing table changes; `phone_calls.active_transcript_version_id` already existed.
- **Encryption.** `segments`, `text` and `metadata` are encrypted. New tenants get the map at setup; existing tenants need the upgrade action (it requires the optional `upgrade_actions` module and `UPGRADE_ACTIONS_ENABLED`), or transcripts recorded after the upgrade are stored in plaintext.
- **ACL.** New feature `phone_calls.transcript.view` (depends on `phone_calls.view`). Roles granted `phone_calls.*` (the default `admin`) get it through the wildcard; `employee` does not; grant it explicitly to roles that should read transcripts.
- **Commands and events.** `phone_calls.transcript.record` (content-hash idempotent, undoable; audit and undo hold ids only) and `phone_calls.transcript.erase` (not undoable). Events `phone_calls.transcript.recorded` and `phone_calls.transcript.erased` carry ids and counts only and are broadcast to the browser.
- **Routes.** `GET /api/phone_calls/calls/:id/transcript` (`phone_calls.view` + `phone_calls.transcript.view`) and `DELETE /api/phone_calls/calls/:id/transcripts` (`phone_calls.manage` + `phone_calls.transcript.view`). `GET /api/phone_calls/calls/:id` adds `activeTranscript` (summary, no content).
- **Privacy.** `phone_calls/privacy.ts` registers the transcript table (`phone_calls.transcripts`, handler `phoneCallsTranscriptPrivacyHandler`): count and export by participant email or phone. Erasure of a person's transcripts is served by the `DELETE` route until the Phase 7 subscriber lands.
- **Rollback.** Drop `phone_call_transcript_versions` and set `phone_calls.active_transcript_version_id` to `NULL`; older versions ignore both.
