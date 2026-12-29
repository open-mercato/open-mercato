# Authenticated form attachment upload stores files for fields the participant's role cannot edit

## Reproduction
Test: `packages/core/src/modules/forms/__tests__/authenticated-attachment-route.test.ts`
(recorded with `repro --command "cd packages/core && npx jest src/modules/forms/__tests__/authenticated-attachment-route.test.ts"`).

A customer-portal participant with an active `FormSubmissionActor` row (role `patient`) sends
`POST /api/forms/form-submissions/:id/attachments` with `field_key=shared_scan` (editable only by
`clinician`) or `field_key=private_scan` (editable and visible only to `clinician`).
Expected: 404 `NOT_FOUND`, nothing stored (what `POST /api/forms/public/submissions/:id/attachments`
returns for the same request). Actual: 201, `storeUpload` persists a `FormAttachment` for the field.

## Root cause
`packages/core/src/modules/forms/api/form-submissions/[id]/attachments/route.ts` authorizes only on
the existence of an active `FormSubmissionActor` row and then resolves the upload config for the
client-named `field_key`. It never resolves the role policy of the submission's pinned form version, so
`policy.canWrite(fieldKey)` is not checked. The public sibling got this check in dddc3c71f6
(`fix(forms): enforce public attachment field roles`, #8147) through `resolveAttachmentRolePolicy`;
the authenticated route was not updated alongside it.

## Blast radius
Searched `grep -rln "storeUpload\|readUpload(" packages --include='*.ts'` and
`grep -rn "canWrite" packages/core/src/modules/forms` and listed every route under
`api/form-submissions/[id]/` and `api/public/submissions/[id]/`.
- `api/form-submissions/[id]/attachments/route.ts` (POST): affected, fixed here.
- `api/public/submissions/[id]/attachments/route.ts` (POST) and `.../[attachmentId]/route.ts` (GET): not affected, both enforce `canWrite`/`canRead` via `resolveAttachmentRolePolicy`.
- `api/submissions/[submissionId]/attachments/[attachmentId]/route.ts` (GET): not affected, staff download gated by `forms.view`; staff see every field by design.
- `api/form-submissions/[id]/route.ts` (PATCH save) and `submit`: not affected, `SubmissionService.save` filters patches through the actor role's editable set (tampering marker, services/submission-service.ts).
- No authenticated attachment download route exists, so there is no read-side counterpart to fix.

##### AC-1: The authenticated upload enforces the actor role's write policy
- WHEN an authenticated participant with an active actor row uploads to a field that the actor's role cannot edit in the submission's pinned form version (or the role cannot be resolved)
- THEN the route returns 404 `NOT_FOUND`, the same denial as the public route, and stores nothing

##### AC-2: Permitted uploads and the actor check are unchanged
- WHEN the participant's role can edit the field
- THEN the upload is stored with org/tenant from the session and returns 201
- AND a caller without an active actor row still gets 403

## Follow-ups
- None
