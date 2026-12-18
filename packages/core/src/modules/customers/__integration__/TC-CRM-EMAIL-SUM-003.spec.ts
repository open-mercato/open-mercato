import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { createApiKeyFixture } from '@open-mercato/core/helpers/integration/apiKeysFixtures'
import {
  createOrganizationFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { isChannelSeedingAvailable } from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { customerTestPassword, uniqueSuffix } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  MAILBOX_OWNER_FEATURES,
  SEEDING_SKIP_REASON,
  SUMMARIZE_FEATURE,
  countSummaryRowsForEntity,
  createSummaryActor,
  createSummaryFixtureTracker,
  createSummaryPerson,
  finishSummaryScenario,
  seedInboundEmail,
  seedMailbox,
  startSummaryHarness,
  type SummaryHarness,
} from './helpers/emailThreadSummary'

export const integrationMeta = { dependsOnModules: ['communication_channels', 'messages', 'ai_assistant'] }

const INTERACTIONS_PATH = '/api/customers/interactions'
const TENANTS_PATH = '/api/directory/tenants'
const API_KEYS_PATH = '/api/api_keys/keys'
const NOT_FOUND_BODY = { error: 'Email not found' }

/**
 * TC-CRM-EMAIL-SUM-003: refusals of the thread-summary route.
 *
 * - a reader without `customers.email.summarize` and no stored row gets the
 *   200 refusal `forbidden`, and nothing is generated or stored;
 * - a manual email activity (no channel message behind it) answers 404, also
 *   for a caller who may summarize;
 * - a caller of another tenant who presents this tenant's email id gets 404;
 * - an API key is refused with 403.
 * The fake model must receive no request in any of these cases. The
 * `unavailable` refusal is covered by unit tests only.
 * Spec: .ai/specs/2026-12-18-crm-email-thread-summary.md (Phase 3)
 */
test.describe('TC-CRM-EMAIL-SUM-003: email thread summary refusals', () => {
  test('forbidden, manual email, foreign tenant and API key callers are refused without a model call', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    test.skip(!(await isChannelSeedingAvailable(request, adminToken)), SEEDING_SKIP_REASON)

    const stamp = uniqueSuffix()
    const tracker = createSummaryFixtureTracker(adminToken)
    let harness: SummaryHarness | null = null
    let superadminToken: string | null = null
    let manualEmailId: string | null = null
    let apiKeyId: string | null = null
    let foreignTenantId: string | null = null
    let foreignOrganizationId: string | null = null
    let foreignUserId: string | null = null
    try {
      const reader = await createSummaryActor(request, tracker, { label: 'reader', features: MAILBOX_OWNER_FEATURES })
      const personEmail = `crm-email-sum-003-${stamp}@example.com`
      const personId = await createSummaryPerson(request, tracker, reader.token, {
        label: `Sum003 ${stamp}`,
        primaryEmail: personEmail,
      })
      const mailbox = await seedMailbox(request, tracker, reader.token, '003')
      const email = await seedInboundEmail(request, tracker, reader.token, {
        mailbox,
        personId,
        from: personEmail,
        subject: `Summary 003 inbound ${stamp}`,
        bodyText: `Could we move the meeting about ${stamp} to Tuesday?`,
        threadId: randomUUID(),
        messageId: `<sum-003-inbound-${stamp}@example.com>`,
      })

      const manualResponse = await apiRequest(request, 'POST', INTERACTIONS_PATH, {
        token: adminToken,
        data: { entityId: personId, interactionType: 'email', title: `Summary 003 manual ${stamp}` },
      })
      const manualBody = await readJsonSafe<{ id?: string }>(manualResponse)
      expect(manualResponse.status(), `manual email activity: ${JSON.stringify(manualBody)}`).toBe(201)
      manualEmailId = expectId(manualBody?.id, 'the manual email activity should have an id')

      const apiKey = await createApiKeyFixture(request, adminToken, `TC-CRM-EMAIL-SUM-003 ${stamp}`)
      apiKeyId = apiKey.id
      expect(apiKey.secret.length, 'the API key fixture returns its secret').toBeGreaterThan(0)

      superadminToken = await getAuthToken(request, 'superadmin')
      const tenantResponse = await apiRequest(request, 'POST', TENANTS_PATH, {
        token: superadminToken,
        data: { name: `TC-CRM-EMAIL-SUM-003 ${stamp}` },
      })
      expect(tenantResponse.status(), 'the other tenant is created').toBe(201)
      const tenantBody = await readJsonSafe<{ id?: string }>(tenantResponse)
      foreignTenantId = expectId(tenantBody?.id, 'the other tenant should have an id')
      foreignOrganizationId = await createOrganizationFixture(request, superadminToken, {
        name: `TC-CRM-EMAIL-SUM-003 ${stamp}`,
        tenantId: foreignTenantId,
      })
      const foreignEmail = `qa-crm-email-sum-003-foreign-${stamp}@example.com`
      const foreignPassword = customerTestPassword()
      foreignUserId = await createUserFixture(request, superadminToken, {
        email: foreignEmail,
        password: foreignPassword,
        organizationId: foreignOrganizationId,
        roles: [],
      })
      const foreignAcl = await apiRequest(request, 'PUT', '/api/auth/users/acl', {
        token: superadminToken,
        data: {
          userId: foreignUserId,
          tenantId: foreignTenantId,
          organizations: [foreignOrganizationId],
          features: ['customers.*'],
        },
      })
      expect(foreignAcl.status(), 'the foreign user is granted the customers features').toBe(200)
      const foreignToken = await withCredentialIsolatedRequest((loginRequest) =>
        getAuthToken(loginRequest, foreignEmail, foreignPassword),
      )
      expect(getTokenScope(foreignToken).tenantId, 'the foreign user belongs to the other tenant').toBe(foreignTenantId)

      harness = await startSummaryHarness()

      const forbidden = await harness.post(email.interactionId, { kind: 'session-cookie', token: reader.token })
      expect(forbidden.status, `reader without the feature: ${JSON.stringify(forbidden.body)}`).toBe(200)
      expect(forbidden.body, 'a miss without customers.email.summarize is refused').toEqual({
        ok: false,
        reason: 'forbidden',
      })
      expect(await countSummaryRowsForEntity(personId), 'a refusal stores nothing').toBe(0)

      const manualAsReader = await harness.post(manualEmailId, { kind: 'session-cookie', token: reader.token })
      expect(manualAsReader.status, 'a manual email activity is not found').toBe(404)
      expect(manualAsReader.body).toEqual(NOT_FOUND_BODY)
      const manualAsAdmin = await harness.post(manualEmailId, { kind: 'session-cookie', token: adminToken })
      expect(manualAsAdmin.status, 'a manual email activity is not found for a caller who may summarize').toBe(404)
      expect(manualAsAdmin.body).toEqual(NOT_FOUND_BODY)

      const foreign = await harness.post(email.interactionId, { kind: 'session-cookie', token: foreignToken })
      expect(foreign.status, "another tenant's email id is not found").toBe(404)
      expect(foreign.body, 'the answer does not differ from an unknown id').toEqual(NOT_FOUND_BODY)
      const unknown = await harness.post(randomUUID(), { kind: 'session-cookie', token: foreignToken })
      expect({ status: unknown.status, body: unknown.body }).toEqual({ status: foreign.status, body: foreign.body })

      const withApiKey = await harness.post(email.interactionId, { kind: 'api-key', secret: apiKey.secret })
      expect(withApiKey.status, `API key caller: ${JSON.stringify(withApiKey.body)}`).toBe(403)
      expect(withApiKey.body).toEqual({ error: 'Forbidden' })

      expect(harness.llm.requests, 'no refusal reaches the model').toHaveLength(0)
      expect(await countSummaryRowsForEntity(personId), 'no refusal stores a row').toBe(0)
    } finally {
      try {
        if (apiKeyId) {
          await apiRequest(request, 'DELETE', `${API_KEYS_PATH}?id=${encodeURIComponent(apiKeyId)}`, {
            token: adminToken,
          }).catch(() => undefined)
        }
        await deleteEntityIfExists(request, adminToken, INTERACTIONS_PATH, manualEmailId)
        await deleteUserIfExists(request, superadminToken, foreignUserId)
        await deleteOrganizationIfExists(request, superadminToken, foreignOrganizationId)
        await deleteEntityIfExists(request, superadminToken, TENANTS_PATH, foreignTenantId)
      } finally {
        await finishSummaryScenario(request, tracker, harness)
      }
    }
  })
})
