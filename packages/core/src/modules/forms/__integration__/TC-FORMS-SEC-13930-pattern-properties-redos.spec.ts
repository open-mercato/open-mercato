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
 * TC-FORMS-SEC-13930: reject `patternProperties` (and other unsupported JSON
 * Schema keywords) on form draft save / publish while preserving normal forms
 * and linear `pattern` controls on the anonymous public runtime.
 */
test.describe('TC-FORMS-SEC-13930: forms patternProperties ReDoS protection', () => {
  test('rejects patternProperties and disallowed keywords on draft save and keeps linear pattern control working', async ({
    request,
  }) => {
    test.setTimeout(120_000)

    let adminToken: string | null = null
    let formId: string | null = null
    let distributionId: string | null = null

    try {
      adminToken = await getAuthToken(request, 'admin')
      const form = await createFormFixture(request, adminToken, { name: 'QA SEC13930' })
      formId = form.id
      const versionId = await forkDraftFixture(request, adminToken, formId)

      const backtrackingRegex = Array.from(['^', '(a', '+)', '+$']).join('')

      // 1. Exact issue #13930 payload: object field with backtracking patternProperties.
      const maliciousFieldSchema = {
        type: 'object',
        'x-om-roles': ['admin', 'participant'],
        'x-om-default-actor-role': 'participant',
        'x-om-sections': [{ key: 'main', title: { en: 'Main' }, fieldKeys: ['a'] }],
        properties: {
          a: {
            type: 'object',
            'x-om-type': 'matrix',
            'x-om-label': { en: 'A' },
            'x-om-editable-by': ['participant'],
            'x-om-visible-to': ['admin', 'participant'],
            patternProperties: {
              [backtrackingRegex]: { type: 'number' },
            },
          },
        },
      }

      const patchMalicious = await apiRequest(
        request,
        'PATCH',
        `/api/forms/${formId}/versions/${versionId}`,
        {
          token: adminToken,
          data: { schema: maliciousFieldSchema, uiSchema: {}, roles: ['admin', 'participant'] },
        },
      )
      const patchMaliciousBody = await readJsonSafe<Record<string, unknown>>(patchMalicious)
      expect(
        patchMalicious.status(),
        `patternProperties on a field must be rejected with 400 (got ${patchMalicious.status()}: ${JSON.stringify(patchMaliciousBody)})`,
      ).toBe(400)
      expect(patchMaliciousBody?.error).toBe('forms.errors.invalid_payload')
      expect(JSON.stringify(patchMaliciousBody ?? {})).toContain('patternProperties')

      // 2. Root-level patternProperties, unsafe format, and disallowed combinator keywords must also be rejected.
      const patchRootPatternProps = await apiRequest(
        request,
        'PATCH',
        `/api/forms/${formId}/versions/${versionId}`,
        {
          token: adminToken,
          data: {
            schema: {
              type: 'object',
              'x-om-roles': ['admin', 'participant'],
              patternProperties: { [backtrackingRegex]: { type: 'number' } },
              properties: {},
            },
          },
        },
      )
      const patchRootBody = await readJsonSafe<Record<string, unknown>>(patchRootPatternProps)
      expect(patchRootPatternProps.status()).toBe(400)
      expect(JSON.stringify(patchRootBody ?? {})).toContain('patternProperties')

      const patchDisallowedRef = await apiRequest(
        request,
        'PATCH',
        `/api/forms/${formId}/versions/${versionId}`,
        {
          token: adminToken,
          data: {
            schema: {
              type: 'object',
              'x-om-roles': ['admin', 'participant'],
              properties: {
                code: { type: 'string', 'x-om-type': 'text', $ref: '#/$defs/x' },
              },
            },
          },
        },
      )
      const patchRefBody = await readJsonSafe<Record<string, unknown>>(patchDisallowedRef)
      expect(patchDisallowedRef.status()).toBe(400)
      expect(JSON.stringify(patchRefBody ?? {})).toContain('$ref')

      const patchUnsafeFormat = await apiRequest(
        request,
        'PATCH',
        `/api/forms/${formId}/versions/${versionId}`,
        {
          token: adminToken,
          data: {
            schema: {
              type: 'object',
              'x-om-roles': ['admin', 'participant'],
              properties: {
                site: { type: 'string', 'x-om-type': 'text', format: 'url' },
              },
            },
          },
        },
      )
      const patchFormatBody = await readJsonSafe<Record<string, unknown>>(patchUnsafeFormat)
      expect(patchUnsafeFormat.status()).toBe(400)
      expect(JSON.stringify(patchFormatBody ?? {})).toContain('format')

      // Confirm nothing malicious persisted onto the draft.
      const draftRead = await apiRequest(request, 'GET', `/api/forms/${formId}/versions/${versionId}`, {
        token: adminToken,
      })
      expect(draftRead.status()).toBe(200)
      const draftBody = await readJsonSafe<{ status?: string; schema?: Record<string, unknown> }>(
        draftRead,
      )
      expect(draftBody?.status).toBe('draft')
      expect(JSON.stringify(draftBody?.schema ?? {})).not.toContain('patternProperties')

      // 3. Control: a form with a safe linear `pattern` (`^a+$`) saves, publishes,
      //    accepts 25 `a`s and rejects `a...a!` cleanly in linear time.
      const controlSchema = {
        type: 'object',
        'x-om-roles': ['admin', 'participant'],
        'x-om-default-actor-role': 'participant',
        'x-om-sections': [{ key: 'main', title: { en: 'Main' }, fieldKeys: ['code'] }],
        properties: {
          code: {
            type: 'string',
            pattern: '^a+$',
            'x-om-type': 'text',
            'x-om-label': { en: 'Code' },
            'x-om-editable-by': ['participant'],
            'x-om-visible-to': ['admin', 'participant'],
          },
        },
        additionalProperties: false,
      }

      await updateDraftFixture(request, adminToken, formId, versionId, {
        schema: controlSchema,
        uiSchema: {},
        roles: ['admin', 'participant'],
      })
      await publishVersionFixture(request, adminToken, formId, versionId, 'linear pattern control')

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
          patch: { code: 'a'.repeat(25) },
          clientIp,
        })
        const validBody = await readJsonSafe<{
          revision?: { id?: string }
          access_token?: string
        }>(validSave)
        expect(validSave.status(), 'matching linear pattern should save cleanly').toBe(200)
        const nextRevisionId = validBody?.revision?.id as string
        expect(nextRevisionId).toBeTruthy()

        await waitForAutosaveWindow()
        const invalidSaveStart = Date.now()
        const invalidSave = await publicAutosave(anonymous, {
          submissionId: started.submissionId,
          accessToken: validBody?.access_token ?? started.accessToken,
          baseRevisionId: nextRevisionId,
          patch: { code: `${'a'.repeat(25)}!` },
          clientIp,
        })
        expect(invalidSave.status(), 'non-matching linear pattern should return 422').toBe(422)
        expect(Date.now() - invalidSaveStart).toBeLessThan(5_000)
      })
    } finally {
      await deleteDistributionIfExists(request, adminToken, distributionId)
      await deleteFormIfExists(request, adminToken, formId)
    }
  })
})
