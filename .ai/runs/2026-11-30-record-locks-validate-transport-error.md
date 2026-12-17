# Record locks: do not report a validate outage as a conflict

Refs #10144 (Phase 0 follow-up), Refs #8967 (PR #8986 fixed only the 409 save-error path).

## Goal

When `/api/record_locks/validate` fails with a server error (status >= 500) or a transport/network error, the record-lock `onBeforeSave` handler must surface a translated "validation temporarily unavailable" error instead of opening the "Record conflict detected" dialog. Genuine lock conflicts keep their current behavior byte-for-byte.

## Scope

- `packages/enterprise/src/modules/record_locks/widgets/injection/record-locking/widget.client.tsx` — `validateBeforeSave` classifies a 5xx without a conflict payload, or a thrown `apiCall`, as `code: 'record_lock_validation_unavailable'` and leaves the lock/conflict form state untouched.
- `.../record-locking/widget.ts` — `onBeforeSave` returns `{ ok: false, message: 'record_locks.errors.validation_unavailable', details: { code } }` for that code (both the `formId` and no-`formId` paths) without writing conflict state.
- `record_locks/i18n/{en,de,es,ko,pl}.json` — new key.
- Unit tests: 5xx, network error, genuine conflict.

## Non-goals

- 4xx responses (400/401/403) keep today's mapping (out of scope; the brief targets server/transport failures only).
- No changes to `packages/ui` (CrudForm already translates an i18n-key `message`, as `gateway_stripe` relies on).
- No changes to PR #9995 (also edits these files) — keep the diff minimal for rebase.

## Implementation Plan

### Phase 1: Classify and surface validate outages

1. Classify validate 5xx / network failures in `validateBeforeSave` and map them in `onBeforeSave`, with i18n keys.
2. Unit tests for 5xx, network error, and genuine conflict.

## Risks

- PR #9995 touches the same files; overlap is limited to a few added lines.
- `useGuardedMutation` callers receive the i18n key as the thrown message (same as existing `gateway_stripe` precedent); CrudForm translates it.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Classify and surface validate outages

- [x] 1.1 Classify validate outages and surface translated error — a098aed01d
- [x] 1.2 Unit tests for 5xx, network error, and genuine conflict — 5f93a48033
