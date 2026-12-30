import { expect, test } from '@playwright/test'
import {
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { useRaisedExternalEmailBudget } from '@open-mercato/core/helpers/integration/externalEmailBudgetFixtures'
import {
  createDistributionFixture,
  createInvitationsFixture,
  createPublishedFormFixture,
  deleteDistributionIfExists,
  deleteFormIfExists,
  uniqueClientIp,
} from '@open-mercato/core/helpers/integration/formsFixtures'

export const integrationMeta = {
  dependsOnModules: ['forms', 'messages', 'configs'],
}

const STAFF_ONLY_LABEL = 'Internal Underwriting Triage Note'
const STAFF_ONLY_HELP = 'Confidential staff rubric — must never appear on participant public form links.'

/**
 * TC-FORMS-PUB-007: public distribution and invitation context routes slice
 * `schema`, `ui_schema`, and `fieldIndex` to the resolved actor role so
 * staff-only field keys, labels, and help texts are never leaked anonymously.
 *
 * Source: issue #14633.
 */
test.describe('TC-FORMS-PUB-007: public form links omit staff-only fields', () => {
  useRaisedExternalEmailBudget()
  test('open link, sign-in link, and participant invitation omit staff-only fields while admin invitation includes them', async ({
    request,
  }) => {
    let adminToken: string | null = null
    let formId: string | null = null
    let openDistId: string | null = null
    let authDistId: string | null = null
    let personalDistId: string | null = null

    try {
      adminToken = await getAuthToken(request, 'admin')
      const schema = {
        type: 'object',
        'x-om-roles': ['admin', 'participant'],
        'x-om-default-actor-role': 'participant',
        'x-om-sections': [
          { key: 'public_info', title: { en: 'Your details' }, fieldKeys: ['full_name', 'office_note'] },
          { key: 'internal_only', title: { en: 'Staff only' }, fieldKeys: ['office_note'] },
        ],
        properties: {
          full_name: {
            type: 'string',
            minLength: 1,
            maxLength: 200,
            'x-om-type': 'text',
            'x-om-label': { en: 'Full name' },
            'x-om-editable-by': ['participant'],
            'x-om-visible-to': ['admin', 'participant'],
          },
          office_note: {
            type: 'string',
            maxLength: 1000,
            description: STAFF_ONLY_HELP,
            'x-om-type': 'textarea',
            'x-om-label': { en: STAFF_ONLY_LABEL },
            'x-om-editable-by': ['admin'],
            'x-om-visible-to': ['admin'],
          },
        },
        required: ['full_name'],
      }
      const uiSchema = {
        full_name: { 'ui:widget': 'text' },
        office_note: { 'ui:widget': 'textarea', 'ui:help': STAFF_ONLY_HELP },
        'ui:order': ['full_name', 'office_note', '*'],
      }

      const published = await createPublishedFormFixture(request, adminToken, {
        name: 'QA PUB007 Staff Slice',
        schema,
        uiSchema,
        roles: ['admin', 'participant'],
      })
      formId = published.formId

      const openDist = await createDistributionFixture(request, adminToken, formId, {
        mode: 'open',
        requireCustomerAuth: false,
      })
      openDistId = openDist.id
      expect(openDist.publicSlug).toBeTruthy()

      const authDist = await createDistributionFixture(request, adminToken, formId, {
        mode: 'open',
        requireCustomerAuth: true,
      })
      authDistId = authDist.id
      expect(authDist.publicSlug).toBeTruthy()

      const personalDist = await createDistributionFixture(request, adminToken, formId, {
        mode: 'personal',
      })
      personalDistId = personalDist.id

      const invitations = await createInvitationsFixture(request, adminToken, personalDist.id, [
        { email: `pub007-participant-${Date.now()}@example.com`, name: 'Participant' },
        { email: `pub007-admin-${Date.now()}@example.com`, name: 'Staff Reviewer', role: 'admin' },
      ])
      expect(invitations).toHaveLength(2)
      const participantToken = invitations[0].rawToken
      const adminInviteToken = invitations[1].rawToken
      expect(participantToken).toBeTruthy()
      expect(adminInviteToken).toBeTruthy()

      const clientIp = uniqueClientIp()
      const headers = { 'x-forwarded-for': clientIp }

      await withCredentialIsolatedRequest(async (anonymous) => {
        const assertParticipantSliced = async (path: string, expectedCustomerAuth: boolean) => {
          const res = await anonymous.get(path, { headers })
          expect(res.status(), `${path} returns 200`).toBe(200)
          const body = await readJsonSafe<{
            schema?: { properties?: Record<string, unknown>; 'x-om-sections'?: Array<{ key?: string; fieldKeys?: string[] }> }
            ui_schema?: Record<string, unknown>
            fieldIndex?: Record<string, unknown>
            requires_customer_auth?: boolean
          }>(res)
          expect(body?.requires_customer_auth).toBe(expectedCustomerAuth)
          expect(Object.keys(body?.schema?.properties ?? {})).toEqual(['full_name'])
          expect(body?.schema?.properties).not.toHaveProperty('office_note')
          expect(body?.ui_schema).not.toHaveProperty('office_note')
          expect(Object.keys(body?.fieldIndex ?? {})).toEqual(['full_name'])
          expect(body?.fieldIndex).not.toHaveProperty('office_note')
          const serialized = JSON.stringify(body ?? {})
          expect(serialized).not.toContain('office_note')
          expect(serialized).not.toContain(STAFF_ONLY_LABEL)
          expect(serialized).not.toContain(STAFF_ONLY_HELP)
        }

        await assertParticipantSliced(`/api/forms/public/distributions/${openDist.publicSlug}`, false)
        await assertParticipantSliced(`/api/forms/public/distributions/${authDist.publicSlug}`, true)
        await assertParticipantSliced(`/api/forms/public/invitations/${participantToken}`, false)

        // Positive control: an invitation explicitly scoped to the `admin` role still receives `office_note`.
        const adminInvRes = await anonymous.get(`/api/forms/public/invitations/${adminInviteToken}`, { headers })
        expect(adminInvRes.status(), 'admin invitation context returns 200').toBe(200)
        const adminInvBody = await readJsonSafe<{
          schema?: { properties?: Record<string, unknown> }
          ui_schema?: Record<string, unknown>
          fieldIndex?: Record<string, unknown>
        }>(adminInvRes)
        expect(Object.keys(adminInvBody?.schema?.properties ?? {})).toEqual(['full_name', 'office_note'])
        expect(adminInvBody?.ui_schema).toHaveProperty('office_note')
        expect(Object.keys(adminInvBody?.fieldIndex ?? {})).toEqual(['full_name', 'office_note'])
      })
    } finally {
      await deleteDistributionIfExists(request, adminToken, personalDistId)
      await deleteDistributionIfExists(request, adminToken, authDistId)
      await deleteDistributionIfExists(request, adminToken, openDistId)
      await deleteFormIfExists(request, adminToken, formId)
    }
  })
})
