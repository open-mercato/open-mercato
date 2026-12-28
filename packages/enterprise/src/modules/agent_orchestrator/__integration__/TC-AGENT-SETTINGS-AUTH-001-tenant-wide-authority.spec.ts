import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { FIXTURE_PASSWORD, uniqueStamp } from './helpers/agentAccessFixtures'

/**
 * TC-AGENT-SETTINGS-AUTH-001: tenant-wide agent settings need tenant-wide authority.
 * Source: execution plan .ai/runs/2026-12-16-ao-tenant-wide-settings-authority.md.
 *
 * Auto-approval, trace capture, OTel export, web search and price overrides are
 * stored once per tenant and apply to every organization in it. A fresh tenant
 * with organizations A and B is created through the superadmin APIs, with three
 * admins holding the same features:
 *   - org-A-only: the role's ACL is limited to organization A — every write
 *     answers 403, every read answers 200 with `canWrite: false`;
 *   - all-orgs: the role's ACL lists organizations A and B — every write lands;
 *   - super admin of the tenant — every write lands.
 * It also checks that a stale price-override retire answers 409, and that two
 * web-search section saves sent at once both land.
 *
 * No model needed. Requires the superadmin password (`OM_INIT_SUPERADMIN_PASSWORD`).
 * Self-contained: the tenant, its organizations, roles and users are removed in `finally`.
 */

const LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'
const NOT_YET_SAVED_VERSION = '1970-01-01T00:00:00.000Z'
const ADMIN_FEATURES = [
  'agent_orchestrator.agents.view',
  'agent_orchestrator.agents.manage',
  'agent_orchestrator.trace.view',
  'agent_orchestrator.trace.view_content',
  'agent_orchestrator.pricing.manage',
]

const AUTO_APPROVAL = '/api/agent_orchestrator/auto-approval/settings'
const TRACE_CAPTURE = '/api/agent_orchestrator/trace-capture/settings'
const OTEL_EXPORT = '/api/agent_orchestrator/otel-export/settings'
const WEB_SEARCH = '/api/agent_orchestrator/web-search/settings'
const PRICING_MODELS = '/api/agent_orchestrator/pricing/models'
const PRICING_OVERRIDES = '/api/agent_orchestrator/pricing/overrides'
const PRICING_HISTORY = '/api/agent_orchestrator/pricing/history'

type Json = Record<string, unknown>

async function readSettings(request: APIRequestContext, token: string, path: string): Promise<Json> {
  const response = await apiRequest(request, 'GET', path, { token })
  expect(response.status(), `GET ${path}: ${await response.text()}`).toBe(200)
  return (await readJsonSafe<Json>(response)) ?? {}
}

function versionOf(body: Json): string {
  return typeof body.updatedAt === 'string' && body.updatedAt.length > 0 ? body.updatedAt : NOT_YET_SAVED_VERSION
}

async function putSettings(request: APIRequestContext, token: string, path: string, data: unknown, version: string) {
  return apiRequest(request, 'PUT', path, { token, data, headers: { [LOCK_HEADER]: version } })
}

async function writeEachSetting(
  request: APIRequestContext,
  token: string,
  label: string,
  createdOverrideIds: string[],
): Promise<number[]> {
  const statuses: number[] = []
  const autoApproval = await readSettings(request, token, AUTO_APPROVAL)
  statuses.push((await putSettings(request, token, AUTO_APPROVAL, autoApproval.policy, versionOf(autoApproval))).status())
  const traceCapture = await readSettings(request, token, TRACE_CAPTURE)
  statuses.push((await putSettings(request, token, TRACE_CAPTURE, traceCapture.policy, versionOf(traceCapture))).status())
  const otelExport = await readSettings(request, token, OTEL_EXPORT)
  statuses.push((await putSettings(request, token, OTEL_EXPORT, otelExport.settings, versionOf(otelExport))).status())
  const webSearch = await readSettings(request, token, WEB_SEARCH)
  const webPolicy = (webSearch.policy ?? {}) as Json
  statuses.push(
    (await putSettings(request, token, WEB_SEARCH, { cacheTtlMs: Number(webPolicy.cacheTtlMs ?? 0) + 1000 }, versionOf(webSearch))).status(),
  )
  const override = await apiRequest(request, 'POST', PRICING_OVERRIDES, {
    token,
    data: {
      provider: 'qa-provider',
      model: `qa-settings-auth-${label}`,
      rules: [
        { meter: 'input', usdPerMillion: '1.25' },
        { meter: 'output', usdPerMillion: '2.5' },
      ],
    },
  })
  statuses.push(override.status())
  const created = await readJsonSafe<{ id?: string }>(override)
  if (override.status() === 201 && typeof created?.id === 'string') createdOverrideIds.push(created.id)
  return statuses
}

async function readCanWrite(request: APIRequestContext, token: string): Promise<unknown[]> {
  const flags: unknown[] = []
  for (const path of [AUTO_APPROVAL, TRACE_CAPTURE, OTEL_EXPORT, WEB_SEARCH]) {
    flags.push((await readSettings(request, token, path)).canWrite)
  }
  flags.push((await readSettings(request, token, `${PRICING_MODELS}?scope=tracked&page=1&pageSize=20`)).canWriteOverrides)
  return flags
}

test.describe('TC-AGENT-SETTINGS-AUTH-001: tenant-wide settings need tenant-wide authority', () => {
  test('org-limited admins read but cannot write; all-orgs admins and super admins can', async ({ request }) => {
    test.slow()
    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = uniqueStamp()
    let tenantId: string | null = null
    const organizationIds: string[] = []
    const roleIds: string[] = []
    const userIds: string[] = []
    const createdOverrideIds: string[] = []
    let cleanupToken: string | null = null
    try {
      const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadminToken,
        data: { name: `QA TC-AGENT-SETTINGS-AUTH-001 ${stamp}` },
      })
      expect(tenantResponse.status(), 'POST /api/directory/tenants should return 201').toBe(201)
      tenantId = expectId((await readJsonSafe<{ id?: string }>(tenantResponse))?.id, 'tenant id')
      const organizationA = await createOrganizationFixture(request, superadminToken, { name: `QA settings A ${stamp}`, tenantId })
      organizationIds.push(organizationA)
      const organizationB = await createOrganizationFixture(request, superadminToken, { name: `QA settings B ${stamp}`, tenantId })
      organizationIds.push(organizationB)

      const makeAdmin = async (
        key: string,
        acl: { features: string[]; organizations: string[] | null; isSuperAdmin?: boolean },
      ): Promise<string> => {
        const roleId = await createRoleFixture(request, superadminToken, { name: `qa-settings-auth-${key}-${stamp}`, tenantId: tenantId ?? undefined })
        roleIds.push(roleId)
        if (acl.isSuperAdmin) {
          const response = await apiRequest(request, 'PUT', '/api/auth/roles/acl', {
            token: superadminToken,
            data: { roleId, features: acl.features, isSuperAdmin: true, organizations: acl.organizations },
          })
          expect(response.status(), await response.text()).toBe(200)
        } else {
          await setRoleAclFeatures(request, superadminToken, { roleId, features: acl.features, organizations: acl.organizations })
        }
        const email = `qa-settings-auth-${key}-${stamp}@example.com`
        userIds.push(
          await createUserFixture(request, superadminToken, { email, password: FIXTURE_PASSWORD, organizationId: organizationA, roles: [roleId] }),
        )
        const token = await getAuthToken(request, email, FIXTURE_PASSWORD)
        expect(getTokenScope(token).tenantId).toBe(tenantId)
        return token
      }

      const limitedToken = await makeAdmin('limited', { features: ADMIN_FEATURES, organizations: [organizationA] })
      const allOrgsToken = await makeAdmin('all-orgs', { features: ADMIN_FEATURES, organizations: [organizationA, organizationB] })
      const superAdminToken = await makeAdmin('super', { features: ['*'], organizations: null, isSuperAdmin: true })
      cleanupToken = superAdminToken

      expect(await readCanWrite(request, limitedToken), 'org-limited admin reads every setting, canWrite false').toEqual([
        false,
        false,
        false,
        false,
        false,
      ])
      expect(await writeEachSetting(request, limitedToken, 'limited', createdOverrideIds), 'org-limited admin writes nothing').toEqual([
        403,
        403,
        403,
        403,
        403,
      ])

      expect(await readCanWrite(request, allOrgsToken)).toEqual([true, true, true, true, true])
      expect(await writeEachSetting(request, allOrgsToken, 'all-orgs', createdOverrideIds), 'all-orgs admin writes every setting').toEqual([
        200,
        200,
        200,
        200,
        201,
      ])

      expect(await readCanWrite(request, superAdminToken)).toEqual([true, true, true, true, true])
      expect(await writeEachSetting(request, superAdminToken, 'super', createdOverrideIds), 'super admin writes every setting').toEqual([
        200,
        200,
        200,
        200,
        201,
      ])

      const history = await readSettings(request, allOrgsToken, `${PRICING_HISTORY}?provider=qa-provider&model=qa-settings-auth-all-orgs`)
      const overrideVersion = ((history.items ?? []) as Json[]).find((item) => item.source === 'override' && !item.retiredAt)
      const overrideId = expectId(typeof overrideVersion?.id === 'string' ? overrideVersion.id : undefined, 'override id')
      expect(typeof overrideVersion?.updatedAt, 'history carries the override version').toBe('string')
      const limitedRetire = await apiRequest(request, 'DELETE', `${PRICING_OVERRIDES}?id=${overrideId}`, { token: limitedToken })
      expect(limitedRetire.status(), 'org-limited admin cannot retire an override').toBe(403)
      const staleRetire = await apiRequest(request, 'DELETE', `${PRICING_OVERRIDES}?id=${overrideId}`, {
        token: allOrgsToken,
        headers: { [LOCK_HEADER]: '2000-01-01T00:00:00.000Z' },
      })
      expect(staleRetire.status(), 'a stale retire is a conflict').toBe(409)
      const retire = await apiRequest(request, 'DELETE', `${PRICING_OVERRIDES}?id=${overrideId}`, {
        token: allOrgsToken,
        headers: { [LOCK_HEADER]: String(overrideVersion?.updatedAt) },
      })
      expect(retire.status(), await retire.text()).toBe(200)
      createdOverrideIds.splice(createdOverrideIds.indexOf(overrideId), 1)
      const secondTabRetire = await apiRequest(request, 'DELETE', `${PRICING_OVERRIDES}?id=${overrideId}`, {
        token: allOrgsToken,
        headers: { [LOCK_HEADER]: String(overrideVersion?.updatedAt) },
      })
      expect(secondTabRetire.status(), 'retiring an already-retired override with a stale lock header is a conflict').toBe(409)
      const headerlessRepeatRetire = await apiRequest(request, 'DELETE', `${PRICING_OVERRIDES}?id=${overrideId}`, {
        token: allOrgsToken,
      })
      expect(headerlessRepeatRetire.status(), 'retiring an already-retired override without a lock header stays 404').toBe(404)

      const before = (await readSettings(request, allOrgsToken, WEB_SEARCH)).policy as Json
      const [first, second] = await Promise.all([
        apiRequest(request, 'PUT', WEB_SEARCH, { token: allOrgsToken, data: { cacheTtlMs: Number(before.cacheTtlMs) + 5000 } }),
        apiRequest(request, 'PUT', WEB_SEARCH, { token: allOrgsToken, data: { escalateToBrowser: !before.escalateToBrowser } }),
      ])
      expect([first.status(), second.status()], 'both section saves land').toEqual([200, 200])
      const after = (await readSettings(request, allOrgsToken, WEB_SEARCH)).policy as Json
      expect(after.cacheTtlMs, 'the first section save survives the second').toBe(Number(before.cacheTtlMs) + 5000)
      expect(after.escalateToBrowser, 'the second section save survives the first').toBe(!before.escalateToBrowser)
    } finally {
      for (const overrideId of createdOverrideIds) {
        if (!cleanupToken) break
        await apiRequest(request, 'DELETE', `${PRICING_OVERRIDES}?id=${overrideId}`, { token: cleanupToken }).catch(() => undefined)
      }
      for (const userId of userIds) await deleteUserIfExists(request, superadminToken, userId)
      for (const roleId of roleIds) await deleteRoleIfExists(request, superadminToken, roleId)
      for (const organizationId of organizationIds) await deleteOrganizationIfExists(request, superadminToken, organizationId)
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', tenantId)
    }
  })
})
