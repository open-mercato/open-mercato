import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createCustomerUserFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
  portalLogin,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  buildFileFieldFormSchema,
  buildTinyPngBytes,
  createPublishedFormFixture,
  deleteFormIfExists,
  portalCall,
  portalUploadAttachment,
} from '@open-mercato/core/helpers/integration/formsFixtures'

/**
 * TC-FORMS-ATT-008: authenticated attachment upload scopes the submission and
 * actor lookup by both organizationId and tenantId (#13650).
 *
 * `forms_form_submission_actor` has no `tenant_id` column of its own, so the
 * upload route must first verify the parent `forms_form_submission` under the
 * caller's `(organizationId, tenantId)` scope before resolving the actor row.
 *
 * This spec constructs a real cross-tenant mismatch in PostgreSQL — a submission
 * moved to a foreign `tenant_id` while retaining an active matching actor row
 * for `(submission_id, organization_id, user_id)` — and verifies that:
 *  - uploads from both the active actor and an outsider return 404 NOT_FOUND
 *    (indistinguishable from a missing submission UUID) and store zero bytes;
 *  - same-tenant uploads continue to return 201 for the active actor and 403
 *    for a same-tenant non-actor.
 */
test.describe('TC-FORMS-ATT-008: authenticated attachment upload enforces tenant scoping before actor lookup', () => {
  test('ignores a cross-tenant actor row and preserves in-tenant actor authorization', async ({ request }) => {
    const stamp = randomUUID()
    let adminToken: string | null = null
    let formId: string | null = null
    let crossTenantSubmissionId: string | null = null
    const customerIds: string[] = []

    try {
      adminToken = await getAuthToken(request, 'admin')
      const { tenantId } = getTokenContext(adminToken)
      const schema = buildFileFieldFormSchema()
      const published = await createPublishedFormFixture(request, adminToken, {
        schema,
        roles: ['admin', 'participant'],
      })
      formId = published.formId

      const participant = await createCustomerUserFixture(request, adminToken, {
        email: `qa-att008-participant-${stamp}@test.local`,
        displayName: 'Attachment tenant-scope participant',
      })
      customerIds.push(participant.id)

      const outsider = await createCustomerUserFixture(request, adminToken, {
        email: `qa-att008-outsider-${stamp}@test.local`,
        displayName: 'Attachment tenant-scope outsider',
      })
      customerIds.push(outsider.id)

      await withCredentialIsolatedRequest(async (participantRequest) => {
        await withCredentialIsolatedRequest(async (outsiderRequest) => {
          const participantCookies = portalCookieHeaders(
            await portalLogin(participantRequest, {
              email: participant.email,
              password: participant.password,
              tenantId,
            }),
          )
          const outsiderCookies = portalCookieHeaders(
            await portalLogin(outsiderRequest, {
              email: outsider.email,
              password: outsider.password,
              tenantId,
            }),
          )

          const startInTenant = await portalCall(participantRequest, 'POST', '/api/forms/form-submissions', {
            cookies: participantCookies,
            data: { form_key: published.formKey, subject_type: 'customer', subject_id: participant.id },
          })
          expect(startInTenant.status()).toBe(201)
          const inTenantSubmissionId = (await readJsonSafe<{ submission: { id: string } }>(startInTenant))!.submission.id

          const startCrossTenant = await portalCall(participantRequest, 'POST', '/api/forms/form-submissions', {
            cookies: participantCookies,
            data: { form_key: published.formKey, subject_type: 'customer', subject_id: participant.id },
          })
          expect(startCrossTenant.status()).toBe(201)
          crossTenantSubmissionId = (await readJsonSafe<{ submission: { id: string } }>(startCrossTenant))!.submission.id

          // Move the second submission to a different tenant while keeping its
          // active `forms_form_submission_actor` row intact for the participant.
          const foreignTenantId = randomUUID()
          await withClient(async (client) => {
            const updated = await client.query(
              'update forms_form_submission set tenant_id = $1 where id = $2',
              [foreignTenantId, crossTenantSubmissionId],
            )
            expect(updated.rowCount).toBe(1)
          })

          const uploadPayload = {
            fieldKey: 'scan',
            filename: 'scan.png',
            contentType: 'image/png',
            bytes: buildTinyPngBytes(),
          }

          // Cross-tenant submission with active matching actor row must return 404.
          const crossTenantActorUpload = await portalUploadAttachment(participantRequest, {
            ...uploadPayload,
            submissionId: crossTenantSubmissionId,
            cookies: participantCookies,
          })
          expect(crossTenantActorUpload.status()).toBe(404)
          expect(await readJsonSafe(crossTenantActorUpload)).toEqual({ error: 'NOT_FOUND' })

          // Cross-tenant submission probed by an outsider must also return 404
          // (indistinguishable from a missing submission id).
          const crossTenantOutsiderUpload = await portalUploadAttachment(outsiderRequest, {
            ...uploadPayload,
            submissionId: crossTenantSubmissionId,
            cookies: outsiderCookies,
          })
          expect(crossTenantOutsiderUpload.status()).toBe(404)
          expect(await readJsonSafe(crossTenantOutsiderUpload)).toEqual({ error: 'NOT_FOUND' })

          const missingSubmissionUpload = await portalUploadAttachment(participantRequest, {
            ...uploadPayload,
            submissionId: randomUUID(),
            cookies: participantCookies,
          })
          expect(missingSubmissionUpload.status()).toBe(404)
          expect(await readJsonSafe(missingSubmissionUpload)).toEqual({ error: 'NOT_FOUND' })

          await withClient(async (client) => {
            const rows = await client.query<{ count: string }>(
              'select count(*)::text as count from forms_form_attachment where submission_id = $1',
              [crossTenantSubmissionId],
            )
            expect(Number(rows.rows[0]?.count ?? 0)).toBe(0)
          })

          // Positive control: in-tenant active actor upload succeeds (201),
          // while same-tenant non-actor is still rejected with 403 FORBIDDEN.
          const allowed = await portalUploadAttachment(participantRequest, {
            ...uploadPayload,
            submissionId: inTenantSubmissionId,
            cookies: participantCookies,
          })
          expect(allowed.status()).toBe(201)
          const stored = await readJsonSafe<{ id: string }>(allowed)
          expect(typeof stored?.id).toBe('string')

          const nonActor = await portalUploadAttachment(outsiderRequest, {
            ...uploadPayload,
            submissionId: inTenantSubmissionId,
            cookies: outsiderCookies,
          })
          expect(nonActor.status()).toBe(403)
          expect(await readJsonSafe(nonActor)).toEqual({ error: 'FORBIDDEN' })
        })
      })
    } finally {
      if (crossTenantSubmissionId) {
        await withClient(async (client) => {
          await client.query('delete from forms_form_attachment where submission_id = $1', [crossTenantSubmissionId])
          await client.query('delete from forms_form_submission_actor where submission_id = $1', [crossTenantSubmissionId])
          await client.query('delete from forms_form_submission_revision where submission_id = $1', [crossTenantSubmissionId])
          await client.query('delete from forms_form_submission where id = $1', [crossTenantSubmissionId])
        }).catch(() => undefined)
      }
      await deleteFormIfExists(request, adminToken, formId)
      for (const customerId of customerIds.reverse()) {
        await deleteCustomerUserFixture(request, adminToken, customerId)
      }
    }
  })
})
