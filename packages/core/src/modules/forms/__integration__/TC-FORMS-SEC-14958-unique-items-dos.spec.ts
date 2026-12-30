import { expect, test } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createDistributionFixture,
  createFormFixture,
  deleteDistributionIfExists,
  deleteFormIfExists,
  forkDraftFixture,
  publicAutosave,
  publishVersionFixture,
  startPublicSubmissionOrThrow,
  uniqueClientIp,
  updateDraftFixture,
  waitForAutosaveWindow,
} from '@open-mercato/core/helpers/integration/formsFixtures'

/**
 * TC-FORMS-SEC-14958: reject `uniqueItems` on form draft save / publish to
 * prevent O(n^2) deep-equality validation DoS on public submissions, and
 * enforce `x-om-max-items` array item limits cleanly on public autosave.
 */
test.describe('TC-FORMS-SEC-14958: forms uniqueItems DoS and pre-AJV item limit protection', () => {
  test('rejects uniqueItems in form schemas and enforces x-om-max-items on public autosave', async ({
    request,
  }) => {
    test.setTimeout(120_000)

    let adminToken: string | null = null
    let formId: string | null = null
    let distributionId: string | null = null

    try {
      adminToken = await getAuthToken(request, 'admin')
      const form = await createFormFixture(request, adminToken, { name: 'QA SEC14958' })
      formId = form.id
      const versionId = await forkDraftFixture(request, adminToken, formId)

      // 1. Field-level uniqueItems on a group array must be rejected with 400.
      const uniqueItemsSchema = {
        type: 'object',
        'x-om-roles': ['admin', 'participant'],
        'x-om-default-actor-role': 'participant',
        'x-om-sections': [{ key: 'main', title: { en: 'Main' }, fieldKeys: ['entries'] }],
        properties: {
          entries: {
            type: 'array',
            uniqueItems: true,
            'x-om-type': 'group',
            'x-om-label': { en: 'Entries' },
            'x-om-editable-by': ['participant'],
            'x-om-visible-to': ['admin', 'participant'],
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                k: { type: 'string', 'x-om-type': 'text', 'x-om-label': { en: 'Key' } },
              },
            },
          },
        },
        additionalProperties: false,
      }

      const patchUnique = await apiRequest(
        request,
        'PATCH',
        `/api/forms/${formId}/versions/${versionId}`,
        {
          token: adminToken,
          data: { schema: uniqueItemsSchema, uiSchema: {}, roles: ['admin', 'participant'] },
        },
      )
      const patchUniqueBody = await readJsonSafe<Record<string, unknown>>(patchUnique)
      expect(
        patchUnique.status(),
        `uniqueItems on an array field must be rejected with 400 (got ${patchUnique.status()}: ${JSON.stringify(patchUniqueBody)})`,
      ).toBe(400)
      expect(patchUniqueBody?.error).toBe('forms.errors.invalid_payload')
      expect(JSON.stringify(patchUniqueBody ?? {})).toContain('uniqueItems')

      // Confirm uniqueItems was not persisted onto the draft.
      const draftRead = await apiRequest(request, 'GET', `/api/forms/${formId}/versions/${versionId}`, {
        token: adminToken,
      })
      expect(draftRead.status()).toBe(200)
      const draftBody = await readJsonSafe<{ status?: string; schema?: Record<string, unknown> }>(
        draftRead,
      )
      expect(draftBody?.status).toBe('draft')
      expect(JSON.stringify(draftBody?.schema ?? {})).not.toContain('uniqueItems')

      // 2. Control: a bounded group field without uniqueItems saves, publishes,
      //    accepts entries within x-om-max-items, and rejects oversized arrays fast with 422.
      const boundedSchema = {
        type: 'object',
        'x-om-roles': ['admin', 'participant'],
        'x-om-default-actor-role': 'participant',
        'x-om-sections': [{ key: 'main', title: { en: 'Main' }, fieldKeys: ['entries'] }],
        properties: {
          entries: {
            type: 'array',
            'x-om-type': 'group',
            'x-om-label': { en: 'Entries' },
            'x-om-max-items': 2,
            'x-om-editable-by': ['participant'],
            'x-om-visible-to': ['admin', 'participant'],
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                k: { type: 'string', 'x-om-type': 'text', 'x-om-label': { en: 'Key' } },
              },
            },
          },
        },
        additionalProperties: false,
      }

      await updateDraftFixture(request, adminToken, formId, versionId, {
        schema: boundedSchema,
        uiSchema: {},
        roles: ['admin', 'participant'],
      })
      await publishVersionFixture(request, adminToken, formId, versionId, 'bounded group control')

      const distribution = await createDistributionFixture(request, adminToken, formId, {
        mode: 'open',
      })
      distributionId = distribution.id
      expect(distribution.publicSlug).toBeTruthy()

      const clientIp = uniqueClientIp()
      await withCredentialIsolatedRequest(async (anonymous) => {
        const started = await startPublicSubmissionOrThrow(anonymous, {
          slug: distribution.publicSlug as string,
          clientIp,
        })

        await waitForAutosaveWindow()
        const validSave = await publicAutosave(anonymous, {
          submissionId: started.submissionId,
          accessToken: started.accessToken,
          baseRevisionId: started.revisionId,
          patch: { entries: [{ k: 'a' }, { k: 'b' }] },
          clientIp,
        })
        const validBody = await readJsonSafe<{
          revision?: { id?: string }
          access_token?: string
        }>(validSave)
        expect(validSave.status(), 'array within x-om-max-items should save cleanly').toBe(200)
        const nextRevisionId = validBody?.revision?.id as string
        expect(nextRevisionId).toBeTruthy()

        await waitForAutosaveWindow()
        const oversizedStart = Date.now()
        const oversizedSave = await publicAutosave(anonymous, {
          submissionId: started.submissionId,
          accessToken: validBody?.access_token ?? started.accessToken,
          baseRevisionId: nextRevisionId,
          patch: { entries: [{ k: 'a' }, { k: 'b' }, { k: 'c' }] },
          clientIp,
        })
        expect(oversizedSave.status(), 'array exceeding x-om-max-items must fail with 422').toBe(422)
        expect(Date.now() - oversizedStart).toBeLessThan(5_000)
      })
    } finally {
      await deleteDistributionIfExists(request, adminToken, distributionId)
      await deleteFormIfExists(request, adminToken, formId)
    }
  })
})
