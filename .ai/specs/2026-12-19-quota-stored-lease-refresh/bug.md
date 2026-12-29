# Quota recovery can claim a just-stored reservation and delete the uploaded object

## Reproduction
Test: `packages/core/src/modules/attachments/lib/__tests__/quota-service.stored-lease.test.ts`
(`AC-1: a reservation that just reached stored is not claimable by quota recovery before completeStandalone`).

Recorded command: `yarn workspace @open-mercato/core jest src/modules/attachments/lib/__tests__/quota-service.stored-lease.test.ts`

A reservation in `storing` whose lease is about to expire is moved to `stored` with `markStored()`. Once the original
`expires_at` passes, `claimExpired()` claims it as `recovering` (the test receives the claimed record instead of `null`).
In production the quota-recovery worker then deletes the just-written object and `release()` deletes the ledger row,
while the upload request's `completeStandalone()` / `completeAttachment()` fails with `quota_lease_lost`. A client that
stalls the upload body (or any slow upload) close to the 15-minute lease makes the window reachable.

Expected: reaching `stored` renews the lease, so recovery cannot claim the row in the two DB round trips between
`markStored()` and the completion call.

## Root cause
`packages/core/src/modules/attachments/lib/quota-service.ts` `markStored()` transitions `storing -> stored` without
refreshing `expires_at` (unlike `beginStorage()` and `claimPendingByUploadTokenHash()`, which set a fresh lease), while
`claimExpired()` deliberately accepts `stored` rows whose `expires_at <= now()`. The lease set when storage started is
therefore the only protection for the `stored` state, and it may already be spent by the time the object is written.

## Blast radius
Searched with `grep -rn "markStored\|claimExpired\|'stored'" packages/*/src --include='*.ts'` (excluding tests).
All transitions into `stored` go through the single `AttachmentQuotaService.markStored()`, so the one fix covers every caller:
- `packages/core/src/modules/attachments/api/put/storage-providers/[provider]/objects/signed-upload/[token].ts:134` - affected (reported site), fixed by AC-1.
- `packages/core/src/modules/attachments/api/route.ts:646` - affected (`completeAttachment` after `markStored`), fixed by AC-1.
- `packages/core/src/modules/attachments/lib/scoped-upload-service.ts:224` - affected, fixed by AC-1.
- `packages/core/src/modules/attachments/di.ts:151` - affected, fixed by AC-1.
- `packages/storage-s3/src/modules/storage_s3/api/put/storage-providers/s3/signed-upload/[token].ts:154`, `.../api/post/storage-providers/s3/upload.ts:193`, `.../lib/storage-service.ts:146` - affected, fixed by AC-1.
- Recovery workers (`attachments/workers/quota-recovery.ts`, `storage_s3/workers/quota-recovery.ts`) - not changed; they claim only through `claimExpired()`, which honors the renewed `expires_at`.

##### AC-1: Reaching stored renews the reservation lease
- WHEN an upload moves its reservation from `storing` to `stored` near the end of the original lease
- AND the original `expires_at` then passes before the upload calls its completion step
- THEN `claimExpired()` does not claim the reservation
- AND the upload's completion (`completeStandalone`) still commits it

## Follow-ups
- None
