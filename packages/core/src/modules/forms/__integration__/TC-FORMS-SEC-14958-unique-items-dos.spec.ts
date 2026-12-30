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
 * TC-FORMS-SEC-14958: validate `uniqueItems` in linear time (preventing O(n^2)
 * deep-equality DoS on public submissions while keeping existing `uniqueItems`
 * schemas compatible), reject malformed non-boolean `uniqueItems`, and enforce
 * `x-om-max-items` array item limits cleanly before AJV on public autosave.
 */
test.describe('TC-FORMS-SEC-14958: forms linear uniqueItems and pre-AJV item limit protection', () => {
  test('validates uniqueItems linearly on public autosave, rejects malformed uniqueItems, and enforces x-om-max-items', async ({
    request,
  }) => {
    test.setTimeout(120_000)

    let adminToken: string | null = null
    let uniqueFormId: string | null = null
    let uniqueDistributionId: string | null = null
    let boundedFormId: string | null = null
    let boundedDistributionId: string | null = null

    try {
      adminToken = await getAuthToken(request, 'admin')

      // 1. Malformed non-boolean uniqueItems is rejected cleanly with 400.
      const uniqueForm = await createFormFixture(request, adminToken, { name: 'QA SEC14958 Unique' })
      uniqueFormId = uniqueForm.id
      const uniqueVersionId = await forkDraftFixture(request, adminToken, uniqueFormId)

      const malformedUniqueSchema = {
        type: 'object',
        'x-om-roles': ['admin', 'participant'],
        'x-om-default-actor-role': 'participant',
        'x-om-sections': [{ key: 'main', title: { en: 'Main' }, fieldKeys: ['entries'] }],
        properties: {
          entries: {
            type: 'array',
            uniqueItems: 'yes',
            'x-om-type': 'group',
            'x-om-label': { en: 'Entries' },
            'x-om-editable-by': ['participant'],
            'x-om-visible-to': ['admin', 'participant'],
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                k: { type: 'number', 'x-om-type': 'number', 'x-om-label': { en: 'Key' } },
              },
            },
          },
        },
        additionalProperties: false,
      }

      const patchMalformed = await apiRequest(
        request,
        'PATCH',
        `/api/forms/${uniqueFormId}/versions/${uniqueVersionId}`,
        {
          token: adminToken,
          data: { schema: malformedUniqueSchema, uiSchema: {}, roles: ['admin', 'participant'] },
        },
      )
      const patchMalformedBody = await readJsonSafe<Record<string, unknown>>(patchMalformed)
      expect(
        patchMalformed.status(),
        `non-boolean uniqueItems must be rejected with 400 (got ${patchMalformed.status()}: ${JSON.stringify(patchMalformedBody)})`,
      ).toBe(400)
      expect(patchMalformedBody?.error).toBe('forms.errors.invalid_payload')

      // 2. Valid uniqueItems: true saves, publishes, rejects duplicate objects (including
      //    reordered keys), and handles thousands of distinct small objects fast without O(n^2) stall.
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
                a: { type: 'number', 'x-om-type': 'number', 'x-om-label': { en: 'A' } },
                b: { type: 'number', 'x-om-type': 'number', 'x-om-label': { en: 'B' } },
              },
            },
          },
        },
        additionalProperties: false,
      }

      await updateDraftFixture(request, adminToken, uniqueFormId, uniqueVersionId, {
        schema: uniqueItemsSchema,
        uiSchema: {},
        roles: ['admin', 'participant'],
      })
      await publishVersionFixture(request, adminToken, uniqueFormId, uniqueVersionId, 'linear uniqueItems')

      const uniqueDistribution = await createDistributionFixture(request, adminToken, uniqueFormId, {
        mode: 'open',
      })
      uniqueDistributionId = uniqueDistribution.id
      expect(uniqueDistribution.publicSlug).toBeTruthy()

      const uniqueClient = uniqueClientIp()
      await withCredentialIsolatedRequest(async (anonymous) => {
        const started = await startPublicSubmissionOrThrow(anonymous, {
          slug: uniqueDistribution.publicSlug as string,
          clientIp: uniqueClient,
        })

        await waitForAutosaveWindow()
        const duplicateSave = await publicAutosave(anonymous, {
          submissionId: started.submissionId,
          accessToken: started.accessToken,
          baseRevisionId: started.revisionId,
          patch: {
            entries: [
              { a: 1, b: 2 },
              { b: 2, a: 1 },
            ],
          },
          clientIp: uniqueClient,
        })
        expect(duplicateSave.status(), 'duplicate objects with reordered keys must fail with 422').toBe(422)

        await waitForAutosaveWindow()
        const largeStart = Date.now()
        const largeEntries = Array.from({ length: 5_000 }, (_, index) => ({ a: index, b: 1 }))
        const largeSave = await publicAutosave(anonymous, {
          submissionId: started.submissionId,
          accessToken: started.accessToken,
          baseRevisionId: started.revisionId,
          patch: { entries: largeEntries },
          clientIp: uniqueClient,
        })
        expect(largeSave.status(), 'large distinct array with uniqueItems should save cleanly').toBe(200)
        expect(Date.now() - largeStart).toBeLessThan(5_000)
      })

      // 3. Bounded group field enforces x-om-max-items before AJV on public autosave.
      const boundedForm = await createFormFixture(request, adminToken, { name: 'QA SEC14958 Bounded' })
      boundedFormId = boundedForm.id
      const boundedVersionId = await forkDraftFixture(request, adminToken, boundedFormId)

      const boundedSchema = {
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

      await updateDraftFixture(request, adminToken, boundedFormId, boundedVersionId, {
        schema: boundedSchema,
        uiSchema: {},
        roles: ['admin', 'participant'],
      })
      await publishVersionFixture(request, adminToken, boundedFormId, boundedVersionId, 'bounded group control')

      const boundedDistribution = await createDistributionFixture(request, adminToken, boundedFormId, {
        mode: 'open',
      })
      boundedDistributionId = boundedDistribution.id
      expect(boundedDistribution.publicSlug).toBeTruthy()

      const boundedClient = uniqueClientIp()
      await withCredentialIsolatedRequest(async (anonymous) => {
        const started = await startPublicSubmissionOrThrow(anonymous, {
          slug: boundedDistribution.publicSlug as string,
          clientIp: boundedClient,
        })

        await waitForAutosaveWindow()
        const validSave = await publicAutosave(anonymous, {
          submissionId: started.submissionId,
          accessToken: started.accessToken,
          baseRevisionId: started.revisionId,
          patch: { entries: [{ k: 'a' }, { k: 'b' }] },
          clientIp: boundedClient,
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
          clientIp: boundedClient,
        })
        expect(oversizedSave.status(), 'array exceeding x-om-max-items must fail with 422').toBe(422)
        expect(Date.now() - oversizedStart).toBeLessThan(5_000)
      })
    } finally {
      await deleteDistributionIfExists(request, adminToken, boundedDistributionId)
      await deleteFormIfExists(request, adminToken, boundedFormId)
      await deleteDistributionIfExists(request, adminToken, uniqueDistributionId)
      await deleteFormIfExists(request, adminToken, uniqueFormId)
    }
  })
})
