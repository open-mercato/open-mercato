import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createCustomerUserFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
  portalLogin,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  buildFileFieldFormSchema,
  buildTinyPngBytes,
  createPublishedFormFixture,
  deleteFormIfExists,
  portalCall,
  portalUploadAttachment,
} from '@open-mercato/core/helpers/integration/formsFixtures'

test.describe('TC-FORMS-ATT-007: authenticated attachment upload enforces the actor role write policy', () => {
  test('stores uploads to editable fields and rejects read-only, hidden and non-actor uploads', async ({ request }) => {
    const stamp = randomUUID()
    let adminToken: string | null = null
    let formId: string | null = null
    const customerIds: string[] = []

    try {
      adminToken = await getAuthToken(request, 'admin')
      const { tenantId } = getTokenContext(adminToken)
      const schema = buildFileFieldFormSchema()
      const roles = ['admin', 'participant', 'reviewer']
      schema['x-om-roles'] = roles
      const properties = schema.properties as Record<string, Record<string, unknown>>
      properties.shared_scan = {
        ...properties.scan,
        'x-om-editable-by': ['reviewer'],
        'x-om-visible-to': ['participant', 'reviewer'],
      }
      properties.private_scan = {
        ...properties.scan,
        'x-om-editable-by': ['reviewer'],
        'x-om-visible-to': ['reviewer'],
      }
      const published = await createPublishedFormFixture(request, adminToken, { schema, roles })
      formId = published.formId

      const participant = await createCustomerUserFixture(request, adminToken, {
        email: `qa-att007-participant-${stamp}@test.local`,
        displayName: 'Attachment participant',
      })
      customerIds.push(participant.id)
      const outsider = await createCustomerUserFixture(request, adminToken, {
        email: `qa-att007-outsider-${stamp}@test.local`,
        displayName: 'Attachment outsider',
      })
      customerIds.push(outsider.id)

      await withCredentialIsolatedRequest(async (participantRequest) => {
        await withCredentialIsolatedRequest(async (outsiderRequest) => {
          const participantCookies = portalCookieHeaders(await portalLogin(participantRequest, {
            email: participant.email, password: participant.password, tenantId,
          }))
          const outsiderCookies = portalCookieHeaders(await portalLogin(outsiderRequest, {
            email: outsider.email, password: outsider.password, tenantId,
          }))
          const start = await portalCall(participantRequest, 'POST', '/api/forms/form-submissions', {
            cookies: participantCookies,
            data: { form_key: published.formKey, subject_type: 'customer', subject_id: participant.id },
          })
          expect(start.status()).toBe(201)
          const started = await readJsonSafe<{ submission: { id: string } }>(start)
          const submissionId = started!.submission.id

          const uploadInput = {
            submissionId,
            filename: 'scan.png',
            contentType: 'image/png',
            bytes: buildTinyPngBytes(),
          }

          const allowed = await portalUploadAttachment(participantRequest, {
            ...uploadInput, fieldKey: 'scan', cookies: participantCookies,
          })
          expect(allowed.status()).toBe(201)
          const stored = await readJsonSafe<{ id: string }>(allowed)
          expect(typeof stored?.id).toBe('string')

          for (const fieldKey of ['shared_scan', 'private_scan']) {
            const denied = await portalUploadAttachment(participantRequest, {
              ...uploadInput, fieldKey, cookies: participantCookies,
            })
            expect(denied.status()).toBe(404)
            expect(await readJsonSafe(denied)).toEqual({ error: 'NOT_FOUND' })
          }

          const nonActor = await portalUploadAttachment(outsiderRequest, {
            ...uploadInput, fieldKey: 'scan', cookies: outsiderCookies,
          })
          expect(nonActor.status()).toBe(403)
        })
      })
    } finally {
      await deleteFormIfExists(request, adminToken, formId)
      for (const customerId of customerIds.reverse()) {
        await deleteCustomerUserFixture(request, adminToken, customerId)
      }
    }
  })
})
