import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'webhooks'],
}

const ALL_ORGS = '__all__'
const SAFE_WEBHOOK_URL = 'https://example.com/webhooks/authorized-org-scope'

type WebhookCreateBody = {
  id?: string
  name?: string
  url?: string
  secret?: string
  error?: string
  code?: string
}

type WebhookListBody = {
  items?: Array<{ id?: string; name?: string; url?: string }>
  total?: number
  error?: string
  code?: string
}

type CleanupState = {
  superadminToken: string | null
  webhooks: Array<{ id: string; organizationId: string }>
  userIds: string[]
  roleIds: string[]
  organizationIds: string[]
}

function getSetCookieHeaders(response: APIResponse): string[] {
  return response
    .headersArray()
    .filter((header) => header.name.toLowerCase() === 'set-cookie')
    .map((header) => header.value)
}

function hasExpiredSelectedOrgCookie(response: APIResponse): boolean {
  return getSetCookieHeaders(response).some(
    (value) => value.includes('om_selected_org=;') && value.includes('Max-Age=0'),
  )
}

function webhookPayload(name: string, url = SAFE_WEBHOOK_URL) {
  return {
    name,
    description: 'Authorized org-scope integration fixture',
    url,
    subscribedEvents: ['catalog.product.created'],
    httpMethod: 'POST' as const,
    maxRetries: 3,
    timeoutMs: 5_000,
    rateLimitPerMinute: 0,
    autoDisableThreshold: 5,
    customHeaders: null,
  }
}

async function callWithOptionalOrg(
  request: APIRequestContext,
  method: string,
  path: string,
  options: { token: string; selectedOrgId?: string | null; data?: unknown },
): Promise<APIResponse> {
  if (options.selectedOrgId) {
    return apiRequestWithSelectedOrg(request, method, path, {
      token: options.token,
      selectedOrgId: options.selectedOrgId,
      data: options.data,
    })
  }
  return apiRequest(request, method, path, {
    token: options.token,
    data: options.data,
  })
}

async function runCleanup(request: APIRequestContext, cleanup: CleanupState): Promise<void> {
  if (cleanup.superadminToken) {
    for (const webhook of [...cleanup.webhooks].reverse()) {
      await apiRequestWithSelectedOrg(request, 'DELETE', `/api/webhooks/${webhook.id}`, {
        token: cleanup.superadminToken,
        selectedOrgId: webhook.organizationId,
      }).catch(() => undefined)
    }
  }
  for (const userId of [...cleanup.userIds].reverse()) {
    await deleteUserIfExists(request, cleanup.superadminToken, userId)
  }
  for (const roleId of [...cleanup.roleIds].reverse()) {
    await deleteRoleIfExists(request, cleanup.superadminToken, roleId)
  }
  for (const organizationId of [...cleanup.organizationIds].reverse()) {
    await deleteOrganizationIfExists(request, cleanup.superadminToken, organizationId)
  }
}

/**
 * TC-WEBHOOK-023: Enforce authorized organization scope across webhook API routes (GHSA-gc7f-6wj9-chc2)
 *
 * Verifies against the live app:
 * 1. A user whose home org is orgA but who holds webhooks.manage only in orgB creates webhooks
 *    in orgB (not home orgA) when selecting orgB, across both /api/webhooks and /api/webhooks/webhooks.
 * 2. Credential/destination reveal on create evaluates webhooks.secrets against selected orgB,
 *    not home orgA (even when the user holds webhooks.secrets in orgA).
 * 3. Selecting home orgA where the user lacks webhooks permissions is denied (403); orgA webhooks
 *    are never visible, modifiable, rotatable, testable, or deletable when orgB is selected (404).
 * 4. Creating a webhook without a single selected org (om_selected_org=__all__) fails closed (400).
 * 5. A stale/unauthorized om_selected_org selection fails closed with 422 organization_selection_invalid
 *    across both collection and [id] routes (clearing the cookie on GET, never on writes).
 */
test.describe('TC-WEBHOOK-023: webhooks authorized organization scope', () => {
  test.describe.configure({ timeout: 180_000 })

  test('enforces authorized organization scope across webhook CRUD, detail, secret, and delivery routes', async ({ request }) => {
    const cleanup: CleanupState = {
      superadminToken: null,
      webhooks: [],
      userIds: [],
      roleIds: [],
      organizationIds: [],
    }

    try {
      const superadminToken = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, 'superadmin'))
      cleanup.superadminToken = superadminToken
      const { tenantId } = getTokenContext(superadminToken)
      expectId(tenantId, 'Superadmin token should carry tenantId')

      const stamp = randomUUID().slice(0, 8)
      const orgA = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA WebhookScope OrgA ${stamp}`,
      })
      cleanup.organizationIds.push(orgA)
      const orgB = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA WebhookScope OrgB ${stamp}`,
      })
      cleanup.organizationIds.push(orgB)
      const orgC = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA WebhookScope OrgC ${stamp}`,
      })
      cleanup.organizationIds.push(orgC)

      const createScopedRole = async (label: string, features: string[], organizations: string[]) => {
        const roleId = await createRoleFixture(request, superadminToken, {
          tenantId,
          name: `qa-wh-scope-${label}-${stamp}`,
        })
        cleanup.roleIds.push(roleId)
        await setRoleAclFeatures(request, superadminToken, { roleId, features, organizations })
        return roleId
      }

      const createScopedUser = async (label: string, homeOrgId: string, roleIds: string[]) => {
        const email = `qa-wh-scope-${label}-${stamp}@example.com`
        const password = `Aa1!${randomBytes(12).toString('hex')}`
        const userId = await createUserFixture(request, superadminToken, {
          email,
          password,
          organizationId: homeOrgId,
          roles: roleIds,
          name: `QA WebhookScope ${label}`,
        })
        cleanup.userIds.push(userId)
        const token = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
        return { userId, token }
      }

      const roleHomeNonWebhook = await createScopedRole('home-nonwh', ['directory.organizations.view'], [orgA])
      const roleOrgBFull = await createScopedRole(
        'orgb-full',
        ['webhooks.view', 'webhooks.manage', 'webhooks.test', 'webhooks.secrets'],
        [orgB],
      )
      const roleOrgASecretsOnly = await createScopedRole('orga-secrets', ['webhooks.secrets'], [orgA])
      const roleOrgBManageNoSecrets = await createScopedRole(
        'orgb-manage',
        ['webhooks.view', 'webhooks.manage'],
        [orgB],
      )
      const roleBothOrgsManage = await createScopedRole(
        'both-manage',
        ['webhooks.view', 'webhooks.manage', 'webhooks.secrets', 'webhooks.test'],
        [orgA, orgB],
      )

      const userOrgBOnly = await createScopedUser('orgb-only', orgA, [roleHomeNonWebhook, roleOrgBFull])
      const userSecretsMismatch = await createScopedUser('secrets-mismatch', orgA, [
        roleOrgASecretsOnly,
        roleOrgBManageNoSecrets,
      ])
      const userBothOrgs = await createScopedUser('both-orgs', orgA, [roleBothOrgsManage])

      // Seed one webhook in orgA and one in orgB as superadmin.
      const seedOrgARes = await apiRequestWithSelectedOrg(request, 'POST', '/api/webhooks', {
        token: superadminToken,
        selectedOrgId: orgA,
        data: webhookPayload(`Seed OrgA ${stamp}`),
      })
      expect(seedOrgARes.status(), 'seeding webhook in orgA should succeed').toBe(201)
      const seedOrgA = await readJsonSafe<WebhookCreateBody>(seedOrgARes)
      const webhookOrgAId = expectId(seedOrgA?.id, 'orgA seed webhook id')
      cleanup.webhooks.push({ id: webhookOrgAId, organizationId: orgA })

      const seedOrgBRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/webhooks', {
        token: superadminToken,
        selectedOrgId: orgB,
        data: webhookPayload(`Seed OrgB ${stamp}`),
      })
      expect(seedOrgBRes.status(), 'seeding webhook in orgB should succeed').toBe(201)
      const seedOrgB = await readJsonSafe<WebhookCreateBody>(seedOrgBRes)
      const webhookOrgBId = expectId(seedOrgB?.id, 'orgB seed webhook id')
      cleanup.webhooks.push({ id: webhookOrgBId, organizationId: orgB })

      // 1. Primary GHSA-gc7f-6wj9-chc2 repro: home=orgA, webhooks.manage only in orgB, selects orgB.
      // Must persist in orgB and NEVER leak into home orgA on both canonical and legacy paths.
      for (const createPath of ['/api/webhooks', '/api/webhooks/webhooks'] as const) {
        const tag = createPath === '/api/webhooks' ? 'canonical' : 'legacy'
        const createdName = `Created In OrgB ${tag} ${stamp}`
        const createRes = await apiRequestWithSelectedOrg(request, 'POST', createPath, {
          token: userOrgBOnly.token,
          selectedOrgId: orgB,
          data: webhookPayload(createdName),
        })
        expect(createRes.status(), `POST ${createPath} with om_selected_org=orgB should return 201`).toBe(201)
        const createdBody = await readJsonSafe<WebhookCreateBody>(createRes)
        const createdId = expectId(createdBody?.id, `created webhook id on ${createPath}`)
        cleanup.webhooks.push({ id: createdId, organizationId: orgB })
        expect(createdBody?.url).toBe(SAFE_WEBHOOK_URL)

        // Superadmin scoped to orgB MUST find the newly created webhook.
        const superInOrgB = await apiRequestWithSelectedOrg(request, 'GET', `/api/webhooks/${createdId}`, {
          token: superadminToken,
          selectedOrgId: orgB,
        })
        expect(superInOrgB.status(), `created webhook from ${createPath} should belong to orgB`).toBe(200)

        // Superadmin scoped to home orgA MUST NOT see the newly created webhook.
        const superInOrgA = await apiRequestWithSelectedOrg(request, 'GET', `/api/webhooks/${createdId}`, {
          token: superadminToken,
          selectedOrgId: orgA,
        })
        expect(superInOrgA.status(), `created webhook from ${createPath} must NOT be created in home orgA`).toBe(404)

        // Delete the webhook via legacy collection DELETE while scoped to orgB.
        const deleteRes = await apiRequestWithSelectedOrg(
          request,
          'DELETE',
          `/api/webhooks/webhooks?id=${encodeURIComponent(createdId)}`,
          { token: userOrgBOnly.token, selectedOrgId: orgB },
        )
        expect(deleteRes.status(), `DELETE /api/webhooks/webhooks?id=${createdId} in orgB should return 200`).toBe(200)
      }

      // 2. Credential/destination reveal on create checks selected orgB, NOT home orgA where caller has webhooks.secrets.
      const mismatchRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/webhooks', {
        token: userSecretsMismatch.token,
        selectedOrgId: orgB,
        data: webhookPayload(`Mismatch Reveal ${stamp}`),
      })
      expect(mismatchRes.status(), 'POST /api/webhooks in orgB without orgB secrets should return 201').toBe(201)
      const mismatchBody = await readJsonSafe<WebhookCreateBody>(mismatchRes)
      const mismatchId = expectId(mismatchBody?.id, 'mismatch webhook id')
      cleanup.webhooks.push({ id: mismatchId, organizationId: orgB })
      expect(mismatchBody?.url, 'destination URL must be redacted because webhooks.secrets is absent in selected orgB').toBe(
        'about:blank',
      )

      const mismatchInOrgA = await apiRequestWithSelectedOrg(request, 'GET', `/api/webhooks/${mismatchId}`, {
        token: superadminToken,
        selectedOrgId: orgA,
      })
      expect(mismatchInOrgA.status(), 'mismatch webhook must not exist in home orgA').toBe(404)

      // 3. Selecting home orgA (or omitting selection cookie) is rejected with 403 for userOrgBOnly.
      for (const selectedOrgId of [orgA, null] as const) {
        const postDenied = await callWithOptionalOrg(request, 'POST', '/api/webhooks', {
          token: userOrgBOnly.token,
          selectedOrgId,
          data: webhookPayload(`Denied OrgA ${stamp}`),
        })
        expect(postDenied.status(), `POST /api/webhooks with selected=${selectedOrgId ?? 'none'} should return 403`).toBe(403)

        const listDenied = await callWithOptionalOrg(request, 'GET', '/api/webhooks', {
          token: userOrgBOnly.token,
          selectedOrgId,
        })
        expect(listDenied.status(), `GET /api/webhooks with selected=${selectedOrgId ?? 'none'} should return 403`).toBe(403)

        const getOrgADenied = await callWithOptionalOrg(request, 'GET', `/api/webhooks/${webhookOrgAId}`, {
          token: userOrgBOnly.token,
          selectedOrgId,
        })
        expect(getOrgADenied.status(), `GET /api/webhooks/${webhookOrgAId} with selected=${selectedOrgId ?? 'none'} should return 403`).toBe(403)
      }

      // 4. When orgB is selected, orgA webhooks are isolated (excluded from list, 404 on [id] & collection DELETE).
      for (const listPath of ['/api/webhooks', '/api/webhooks/webhooks'] as const) {
        const listRes = await apiRequestWithSelectedOrg(
          request,
          'GET',
          `${listPath}?search=${encodeURIComponent(stamp)}`,
          { token: userOrgBOnly.token, selectedOrgId: orgB },
        )
        expect(listRes.status(), `GET ${listPath} in orgB should return 200`).toBe(200)
        const listBody = await readJsonSafe<WebhookListBody>(listRes)
        const returnedIds = (listBody?.items ?? []).map((item) => item.id)
        expect(returnedIds).toContain(webhookOrgBId)
        expect(returnedIds).not.toContain(webhookOrgAId)
      }

      for (const [method, path, data] of [
        ['GET', `/api/webhooks/${webhookOrgAId}`, undefined],
        ['PUT', `/api/webhooks/${webhookOrgAId}`, { name: 'Must not update' }],
        ['PUT', '/api/webhooks/webhooks', { id: webhookOrgAId, name: 'Must not update' }],
        ['DELETE', `/api/webhooks/${webhookOrgAId}`, undefined],
        ['DELETE', `/api/webhooks/webhooks?id=${encodeURIComponent(webhookOrgAId)}`, undefined],
        ['POST', `/api/webhooks/${webhookOrgAId}/rotate-secret`, {}],
        ['POST', `/api/webhooks/${webhookOrgAId}/test`, {}],
      ] as const) {
        const res = await apiRequestWithSelectedOrg(request, method, path, {
          token: userOrgBOnly.token,
          selectedOrgId: orgB,
          data,
        })
        expect(res.status(), `${method} ${path} targeting orgA from orgB must return 404`).toBe(404)
      }

      // 5. Superadmin with om_selected_org=__all__ cannot create, collection-update, or collection-delete without selecting a single org (400).
      for (const [method, path, data] of [
        ['POST', '/api/webhooks', webhookPayload(`AllOrgs Denied ${stamp}`)],
        ['PUT', '/api/webhooks/webhooks', { id: webhookOrgAId, name: 'AllOrgs Update Denied' }],
        ['DELETE', `/api/webhooks/webhooks?id=${encodeURIComponent(webhookOrgAId)}`, undefined],
      ] as const) {
        const allOrgsRes = await apiRequestWithSelectedOrg(request, method, path, {
          token: superadminToken,
          selectedOrgId: ALL_ORGS,
          data,
        })
        expect(allOrgsRes.status(), `${method} ${path} with __all__ must fail closed with 400`).toBe(400)
        const allOrgsBody = await readJsonSafe<WebhookCreateBody>(allOrgsRes)
        expect(allOrgsBody?.code).toBe('organization_scope_required')
      }

      // 6. Unauthorized/stale om_selected_org (orgC) fails closed with 422 on collection AND [id] routes.
      // GET responses clear the invalid cookie; write responses preserve it.
      for (const getPath of [
        '/api/webhooks',
        '/api/webhooks/webhooks',
        `/api/webhooks/${webhookOrgAId}`,
        '/api/webhooks/deliveries',
        '/api/webhooks/webhook-deliveries',
      ] as const) {
        const res = await apiRequestWithSelectedOrg(request, 'GET', getPath, {
          token: userBothOrgs.token,
          selectedOrgId: orgC,
        })
        expect(res.status(), `GET ${getPath} with unauthorized orgC cookie must return 422`).toBe(422)
        const body = await readJsonSafe<WebhookListBody>(res)
        expect(body?.code).toBe('organization_selection_invalid')
        expect(hasExpiredSelectedOrgCookie(res), `GET ${getPath} 422 should expire stale cookie`).toBe(true)
      }

      for (const [method, path, data] of [
        ['POST', '/api/webhooks', webhookPayload(`Rejected OrgC ${stamp}`)],
        ['PUT', `/api/webhooks/${webhookOrgAId}`, { name: 'Must not update via orgC' }],
        ['PUT', '/api/webhooks/webhooks', { id: webhookOrgAId, name: 'Must not update via orgC' }],
        ['DELETE', `/api/webhooks/${webhookOrgAId}`, undefined],
        ['DELETE', `/api/webhooks/webhooks?id=${encodeURIComponent(webhookOrgAId)}`, undefined],
        ['POST', `/api/webhooks/${webhookOrgAId}/rotate-secret`, {}],
        ['POST', `/api/webhooks/${webhookOrgAId}/test`, {}],
      ] as const) {
        const res = await apiRequestWithSelectedOrg(request, method, path, {
          token: userBothOrgs.token,
          selectedOrgId: orgC,
          data,
        })
        expect(res.status(), `${method} ${path} with unauthorized orgC cookie must return 422`).toBe(422)
        const body = await readJsonSafe<WebhookCreateBody>(res)
        expect(body?.code).toBe('organization_selection_invalid')
        expect(hasExpiredSelectedOrgCookie(res), `${method} ${path} 422 must not clear cookie on write`).toBe(false)
      }

      // Confirm orgA seed webhook remained intact after all denied attempts.
      const verifyOrgARes = await apiRequestWithSelectedOrg(request, 'GET', `/api/webhooks/${webhookOrgAId}`, {
        token: superadminToken,
        selectedOrgId: orgA,
      })
      expect(verifyOrgARes.status()).toBe(200)
      const verifyOrgA = await readJsonSafe<{ name?: string }>(verifyOrgARes)
      expect(verifyOrgA?.name).toBe(`Seed OrgA ${stamp}`)
    } finally {
      await runCleanup(request, cleanup)
    }
  })
})
