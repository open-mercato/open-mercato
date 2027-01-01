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
import { buildFakeAgent, startFakeElevenLabs, type FakeElevenLabs } from './helpers/fakeElevenLabs'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'integrations', 'ai_assistant', 'agent_orchestrator', 'phone_calls', 'elevenlabs'],
}

const ALL_ORGS = '__all__'

const STATUS_PATH = '/api/elevenlabs/status'
const TOOL_CANDIDATES_PATH = '/api/elevenlabs/tool-candidates'
const REMOTE_AGENTS_PATH = '/api/elevenlabs/remote/agents'
const BINDINGS_PATH = '/api/elevenlabs/bindings'
const CONVERSATIONS_PATH = '/api/elevenlabs/conversations'
const CONVERSATIONS_START_PATH = '/api/elevenlabs/conversations/start'
const TOOL_SECRET_PATH = '/api/elevenlabs/credentials/tool-secret'
const POST_CALL_WEBHOOK_PATH = '/api/elevenlabs/credentials/post-call-webhook'

type CleanupState = {
  superadminToken: string | null
  fake: FakeElevenLabs | null
  configuredOrgIds: string[]
  bindings: Array<{ id: string; organizationId: string }>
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

async function configureElevenLabsInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  credentials: Record<string, string | null>,
): Promise<void> {
  const saved = await apiRequestWithSelectedOrg(request, 'PUT', '/api/integrations/elevenlabs/credentials', {
    token,
    selectedOrgId: organizationId,
    data: { credentials },
  })
  expect(saved.status(), `saving ElevenLabs credentials in ${organizationId} should succeed`).toBe(200)
  const enabled = await apiRequestWithSelectedOrg(request, 'PUT', '/api/integrations/elevenlabs/state', {
    token,
    selectedOrgId: organizationId,
    data: { isEnabled: true },
  })
  expect(enabled.status(), `enabling ElevenLabs in ${organizationId} should succeed`).toBe(200)
}

async function resetElevenLabsInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
): Promise<void> {
  await apiRequestWithSelectedOrg(request, 'PUT', '/api/integrations/elevenlabs/credentials', {
    token,
    selectedOrgId: organizationId,
    data: {
      credentials: {
        apiKey: null,
        region: 'default',
        postCallWebhookSecret: null,
        toolSecret: null,
        testApiBaseUrl: null,
      },
    },
  }).catch(() => undefined)
  await apiRequestWithSelectedOrg(request, 'PUT', '/api/integrations/elevenlabs/state', {
    token,
    selectedOrgId: organizationId,
    data: { isEnabled: false },
  }).catch(() => undefined)
}

async function createBindingInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  input: { key: string; name: string; remoteAgentId: string },
): Promise<string> {
  const res = await apiRequestWithSelectedOrg(request, 'POST', BINDINGS_PATH, {
    token,
    selectedOrgId: organizationId,
    data: {
      key: input.key,
      name: input.name,
      remoteAgentId: input.remoteAgentId,
      maxDurationSeconds: 300,
    },
  })
  expect(res.status(), `create binding in ${organizationId} should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(res)
  return expectId(body?.id, 'created binding id')
}

async function readBindingInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  bindingId: string,
): Promise<{ id: string; name: string; updatedAt: string } | null> {
  const res = await apiRequestWithSelectedOrg(
    request,
    'GET',
    `${BINDINGS_PATH}?id=${encodeURIComponent(bindingId)}`,
    { token, selectedOrgId: organizationId },
  )
  expect(res.status()).toBe(200)
  const body = await readJsonSafe<{ items?: Array<{ id: string; name: string; updatedAt: string }> }>(res)
  return body?.items?.find((item) => item.id === bindingId) ?? null
}

async function runCleanup(request: APIRequestContext, cleanup: CleanupState): Promise<void> {
  if (cleanup.superadminToken) {
    const token = cleanup.superadminToken
    for (const binding of [...cleanup.bindings].reverse()) {
      await apiRequestWithSelectedOrg(
        request,
        'DELETE',
        `${BINDINGS_PATH}?id=${encodeURIComponent(binding.id)}`,
        { token, selectedOrgId: binding.organizationId },
      ).catch(() => undefined)
    }
    for (const orgId of [...cleanup.configuredOrgIds].reverse()) {
      await resetElevenLabsInOrg(request, token, orgId)
    }
    for (const userId of [...cleanup.userIds].reverse()) {
      await deleteUserIfExists(request, token, userId)
    }
    for (const roleId of [...cleanup.roleIds].reverse()) {
      await deleteRoleIfExists(request, token, roleId)
    }
    for (const orgId of [...cleanup.organizationIds].reverse()) {
      await deleteOrganizationIfExists(request, token, orgId)
    }
  }
  if (cleanup.fake) {
    await cleanup.fake.close().catch(() => undefined)
  }
}

test.describe('TC-ELEVENLABS-AUTHORIZED-ORG-SCOPE: Authorized organization scope on ElevenLabs staff routes', () => {
  test('enforces cross-org isolation, 422 stale selection, 400 __all__, body mismatch rejection, and valid Org B success', async ({
    request,
  }) => {
    test.setTimeout(180_000)
    const cleanup: CleanupState = {
      superadminToken: null,
      fake: null,
      configuredOrgIds: [],
      bindings: [],
      userIds: [],
      roleIds: [],
      organizationIds: [],
    }

    try {
      const superadminToken = await getAuthToken(request, 'superadmin')
      cleanup.superadminToken = superadminToken
      const { tenantId } = getTokenContext(superadminToken)
      expectId(tenantId, 'superadmin tenantId')

      const stamp = randomUUID().slice(0, 8)
      const apiKey = `xi_qa_scope_${stamp}`
      const remoteAgentId = `agent_scope_${stamp}`
      const fake = await startFakeElevenLabs({
        expectedApiKey: apiKey,
        agents: [buildFakeAgent(remoteAgentId, `QA Scope Agent ${stamp}`)],
      })
      cleanup.fake = fake

      const orgA = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA ElevenLabs OrgA ${stamp}`,
      })
      cleanup.organizationIds.push(orgA)
      const orgB = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA ElevenLabs OrgB ${stamp}`,
      })
      cleanup.organizationIds.push(orgB)
      const orgC = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA ElevenLabs OrgC ${stamp}`,
      })
      cleanup.organizationIds.push(orgC)
      const orgSuperadminHome = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA ElevenLabs IsolatedSA ${stamp}`,
      })
      cleanup.organizationIds.push(orgSuperadminHome)

      await configureElevenLabsInOrg(request, superadminToken, orgA, {
        apiKey,
        region: 'default',
        testApiBaseUrl: fake.baseUrl,
      })
      cleanup.configuredOrgIds.push(orgA)

      await configureElevenLabsInOrg(request, superadminToken, orgB, {
        apiKey,
        region: 'default',
        testApiBaseUrl: fake.baseUrl,
      })
      cleanup.configuredOrgIds.push(orgB)

      const bindingA = await createBindingInOrg(request, superadminToken, orgA, {
        key: `org-a-${stamp}`,
        name: `OrgA Binding ${stamp}`,
        remoteAgentId,
      })
      cleanup.bindings.push({ id: bindingA, organizationId: orgA })

      const bindingB = await createBindingInOrg(request, superadminToken, orgB, {
        key: `org-b-${stamp}`,
        name: `OrgB Binding ${stamp}`,
        remoteAgentId,
      })
      cleanup.bindings.push({ id: bindingB, organizationId: orgB })

      const createScopedRole = async (label: string, features: string[], organizations: string[]) => {
        const roleId = await createRoleFixture(request, superadminToken, {
          tenantId,
          name: `qa-el-scope-${label}-${stamp}`,
        })
        cleanup.roleIds.push(roleId)
        await setRoleAclFeatures(request, superadminToken, { roleId, features, organizations })
        return roleId
      }

      const createScopedUser = async (label: string, homeOrgId: string, roleIds: string[]) => {
        const email = `qa-el-scope-${label}-${stamp}@example.com`
        const password = `Aa1!${randomBytes(12).toString('hex')}`
        const userId = await createUserFixture(request, superadminToken, {
          email,
          password,
          organizationId: homeOrgId,
          roles: roleIds,
          name: `QA ElevenLabsScope ${label}`,
        })
        cleanup.userIds.push(userId)
        const token = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
        return { userId, token }
      }

      const elevenLabsFeatures = [
        'elevenlabs.view',
        'elevenlabs.bindings.manage',
        'elevenlabs.conversations.view',
        'elevenlabs.conversations.start',
        'integrations.credentials.manage',
      ]
      const roleHomeNonElevenLabs = await createScopedRole('home-non-el', ['directory.organizations.view'], [orgA])
      const roleOrgBElevenLabs = await createScopedRole('orgb-el', elevenLabsFeatures, [orgB])
      const roleEmptyScope = await createScopedRole('empty-el', elevenLabsFeatures, [])
      const roleIsolatedSuperadmin = await createRoleFixture(request, superadminToken, {
        tenantId,
        name: `qa-el-scope-superadmin-${stamp}`,
      })
      cleanup.roleIds.push(roleIsolatedSuperadmin)
      const superadminRoleAclRes = await apiRequest(request, 'PUT', '/api/auth/roles/acl', {
        token: superadminToken,
        data: {
          roleId: roleIsolatedSuperadmin,
          tenantId,
          isSuperAdmin: true,
          features: [],
          organizations: null,
        },
      })
      expect(superadminRoleAclRes.status(), 'setting isolated superadmin role ACL should return 200').toBe(200)

      // userOrgBOnly has home orgA (without elevenlabs features) and elevenlabs features ONLY in orgB.
      const userOrgBOnly = await createScopedUser('orgb-only', orgA, [roleHomeNonElevenLabs, roleOrgBElevenLabs])
      // userOnlyOrgB has home orgA (not accessible at all) and ONLY roleOrgBElevenLabs ([orgB]), so a
      // no-cookie request passes dispatcher ACL via allowedIds[0] (orgB) and hits the route's fail-closed 400.
      const userOnlyOrgB = await createScopedUser('only-orgb', orgA, [roleOrgBElevenLabs])
      const userEmptyScope = await createScopedUser('empty-scope', orgA, [roleEmptyScope])
      const isolatedSuperadmin = await createScopedUser('isolated-superadmin', orgSuperadminHome, [roleIsolatedSuperadmin])

      // 1. Valid Org B requests succeed and stay strictly isolated from Org A.
      const statusOrgB = await apiRequestWithSelectedOrg(request, 'GET', STATUS_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
      })
      expect(statusOrgB.status(), 'GET /status in authorized orgB must succeed').toBe(200)

      const toolCandidatesOrgB = await apiRequestWithSelectedOrg(request, 'GET', TOOL_CANDIDATES_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
      })
      expect(toolCandidatesOrgB.status(), 'GET /tool-candidates in authorized orgB must succeed').toBe(200)

      const remoteAgentsOrgB = await apiRequestWithSelectedOrg(request, 'GET', REMOTE_AGENTS_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
      })
      expect(remoteAgentsOrgB.status(), 'GET /remote/agents in authorized orgB must succeed').toBe(200)

      const remoteAgentDetailOrgB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${REMOTE_AGENTS_PATH}/${encodeURIComponent(remoteAgentId)}`,
        { token: userOrgBOnly.token, selectedOrgId: orgB },
      )
      expect(remoteAgentDetailOrgB.status(), 'GET /remote/agents/{id} in authorized orgB must succeed').toBe(200)

      const bindingsListOrgB = await apiRequestWithSelectedOrg(request, 'GET', BINDINGS_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
      })
      expect(bindingsListOrgB.status(), 'GET /bindings in authorized orgB must succeed').toBe(200)
      const listIdsOrgB = ((await readJsonSafe<{ items?: Array<{ id: string }> }>(bindingsListOrgB))?.items ?? [])
        .map((item) => item.id)
      expect(listIdsOrgB).toContain(bindingB)
      expect(listIdsOrgB, 'Org A binding must never appear when scoped to Org B').not.toContain(bindingA)

      const lookupOrgAFromOrgB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${BINDINGS_PATH}?id=${encodeURIComponent(bindingA)}`,
        { token: userOrgBOnly.token, selectedOrgId: orgB },
      )
      expect(lookupOrgAFromOrgB.status()).toBe(200)
      expect((await readJsonSafe<{ items?: unknown[] }>(lookupOrgAFromOrgB))?.items).toEqual([])

      const driftOrgAFromOrgB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${BINDINGS_PATH}/${bindingA}/drift`,
        { token: userOrgBOnly.token, selectedOrgId: orgB },
      )
      expect(driftOrgAFromOrgB.status(), 'GET /bindings/{orgA}/drift from orgB must be 404').toBe(404)

      const driftOrgB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${BINDINGS_PATH}/${bindingB}/drift`,
        { token: userOrgBOnly.token, selectedOrgId: orgB },
      )
      expect(driftOrgB.status(), 'GET /bindings/{orgB}/drift from orgB must succeed').toBe(200)

      const createdInOrgB = await apiRequestWithSelectedOrg(request, 'POST', BINDINGS_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { key: `org-b-user-${stamp}`, name: `OrgB User Created ${stamp}`, remoteAgentId },
      })
      expect(createdInOrgB.status(), 'POST /bindings in authorized orgB must return 201').toBe(201)
      const createdInOrgBId = expectId((await readJsonSafe<{ id?: string }>(createdInOrgB))?.id, 'created orgB binding id')
      cleanup.bindings.push({ id: createdInOrgBId, organizationId: orgB })
      expect(await readBindingInOrg(request, superadminToken, orgB, createdInOrgBId)).not.toBeNull()
      expect(await readBindingInOrg(request, superadminToken, orgA, createdInOrgBId)).toBeNull()

      const updateOrgAFromOrgB = await apiRequestWithSelectedOrg(request, 'PUT', BINDINGS_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { id: bindingA, name: 'Cross-Org Hijack Attempt' },
      })
      expect(updateOrgAFromOrgB.status(), 'PUT /bindings targeting orgA record from orgB must return 404').toBe(404)

      const refreshOrgAFromOrgB = await apiRequestWithSelectedOrg(
        request,
        'POST',
        `${BINDINGS_PATH}/${bindingA}/refresh`,
        { token: userOrgBOnly.token, selectedOrgId: orgB, data: {} },
      )
      expect(refreshOrgAFromOrgB.status(), 'POST /bindings/{orgA}/refresh from orgB must return 404').toBe(404)

      const refreshOrgB = await apiRequestWithSelectedOrg(
        request,
        'POST',
        `${BINDINGS_PATH}/${bindingB}/refresh`,
        { token: userOrgBOnly.token, selectedOrgId: orgB, data: {} },
      )
      expect(refreshOrgB.status(), 'POST /bindings/{orgB}/refresh from orgB must return 200').toBe(200)

      const provisionOrgAFromOrgB = await apiRequestWithSelectedOrg(
        request,
        'POST',
        `${BINDINGS_PATH}/${bindingA}/provision-tools`,
        { token: userOrgBOnly.token, selectedOrgId: orgB, data: { dryRun: true } },
      )
      expect(provisionOrgAFromOrgB.status(), 'POST /bindings/{orgA}/provision-tools from orgB must return 404').toBe(404)

      const deprovisionOrgAFromOrgB = await apiRequestWithSelectedOrg(
        request,
        'POST',
        `${BINDINGS_PATH}/${bindingA}/deprovision-tools`,
        { token: userOrgBOnly.token, selectedOrgId: orgB, data: {} },
      )
      expect(deprovisionOrgAFromOrgB.status(), 'POST /bindings/{orgA}/deprovision-tools from orgB must return 404').toBe(404)

      const deleteOrgAFromOrgB = await apiRequestWithSelectedOrg(
        request,
        'DELETE',
        `${BINDINGS_PATH}?id=${encodeURIComponent(bindingA)}`,
        { token: userOrgBOnly.token, selectedOrgId: orgB },
      )
      expect(deleteOrgAFromOrgB.status(), 'DELETE /bindings targeting orgA record from orgB must return 404').toBe(404)

      const conversationsOrgB = await apiRequestWithSelectedOrg(request, 'GET', CONVERSATIONS_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
      })
      expect(conversationsOrgB.status(), 'GET /conversations in authorized orgB must return 200').toBe(200)

      const rotateToolSecretOrgB = await apiRequestWithSelectedOrg(request, 'POST', TOOL_SECRET_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: {},
      })
      expect(rotateToolSecretOrgB.status(), 'POST /credentials/tool-secret in authorized orgB must return 200').toBe(200)

      // Verify Org A binding and credentials were never touched.
      const orgABindingAfter = await readBindingInOrg(request, superadminToken, orgA, bindingA)
      expect(orgABindingAfter?.name).toBe(`OrgA Binding ${stamp}`)
      const statusOrgA = await apiRequestWithSelectedOrg(request, 'GET', STATUS_PATH, {
        token: superadminToken,
        selectedOrgId: orgA,
      })
      expect(statusOrgA.status()).toBe(200)
      expect((await readJsonSafe<{ toolSecretConfigured?: boolean }>(statusOrgA))?.toolSecretConfigured).toBe(false)

      // 2. Selecting unauthorized home orgA is denied (403) across staff routes.
      const dummyConversationId = randomUUID()
      for (const attempt of [
        { method: 'GET', path: STATUS_PATH },
        { method: 'GET', path: TOOL_CANDIDATES_PATH },
        { method: 'GET', path: REMOTE_AGENTS_PATH },
        { method: 'GET', path: `${REMOTE_AGENTS_PATH}/${encodeURIComponent(remoteAgentId)}` },
        { method: 'GET', path: BINDINGS_PATH },
        { method: 'POST', path: BINDINGS_PATH, data: { key: `denied-${stamp}`, name: 'Denied', remoteAgentId } },
        { method: 'PUT', path: BINDINGS_PATH, data: { id: bindingA, name: 'Denied' } },
        { method: 'DELETE', path: `${BINDINGS_PATH}?id=${encodeURIComponent(bindingA)}` },
        { method: 'GET', path: `${BINDINGS_PATH}/${bindingA}/drift` },
        { method: 'POST', path: `${BINDINGS_PATH}/${bindingA}/refresh`, data: {} },
        { method: 'POST', path: `${BINDINGS_PATH}/${bindingA}/provision-tools`, data: { dryRun: true } },
        { method: 'POST', path: `${BINDINGS_PATH}/${bindingA}/deprovision-tools`, data: {} },
        { method: 'GET', path: CONVERSATIONS_PATH },
        { method: 'GET', path: `${CONVERSATIONS_PATH}/${dummyConversationId}` },
        { method: 'POST', path: CONVERSATIONS_START_PATH, data: { bindingId: bindingA } },
        { method: 'POST', path: `${CONVERSATIONS_PATH}/${dummyConversationId}/link`, data: {} },
        { method: 'POST', path: TOOL_SECRET_PATH, data: {} },
        { method: 'POST', path: POST_CALL_WEBHOOK_PATH, data: {} },
      ]) {
        const res = await apiRequestWithSelectedOrg(request, attempt.method, attempt.path, {
          token: userOrgBOnly.token,
          selectedOrgId: orgA,
          ...(attempt.data !== undefined ? { data: attempt.data } : {}),
        })
        expect(res.status(), `${attempt.method} ${attempt.path} in unauthorized home orgA must be 403`).toBe(403)
      }

      // 3. Explicit body/query organizationId or tenantId mismatch (while selectedOrgId is orgB) is rejected with 403.
      const otherTenantId = randomUUID()
      for (const attempt of [
        {
          method: 'POST',
          path: BINDINGS_PATH,
          data: { key: `mismatch-${stamp}`, name: 'Mismatch', remoteAgentId, organizationId: orgA },
        },
        {
          method: 'POST',
          path: BINDINGS_PATH,
          data: { key: `mismatch-tenant-${stamp}`, name: 'MismatchTenant', remoteAgentId, tenantId: otherTenantId },
        },
        {
          method: 'PUT',
          path: BINDINGS_PATH,
          data: { id: bindingB, name: 'Mismatch', organizationId: orgA },
        },
        {
          method: 'DELETE',
          path: `${BINDINGS_PATH}?id=${encodeURIComponent(bindingB)}&organizationId=${encodeURIComponent(orgA)}`,
          data: undefined,
        },
        {
          method: 'POST',
          path: `${BINDINGS_PATH}/${bindingB}/provision-tools`,
          data: { dryRun: true, organizationId: orgA },
        },
        {
          method: 'POST',
          path: CONVERSATIONS_START_PATH,
          data: { bindingId: bindingB, organizationId: orgA },
        },
      ]) {
        const res = await apiRequestWithSelectedOrg(request, attempt.method, attempt.path, {
          token: userOrgBOnly.token,
          selectedOrgId: orgB,
          ...(attempt.data !== undefined ? { data: attempt.data } : {}),
        })
        expect(res.status(), `${attempt.method} ${attempt.path} explicit scope mismatch must be 403`).toBe(403)
      }

      // 4. Explicit om_selected_org=__all__ returns 400 organization_scope_required (even for superadmin).
      for (const attempt of [
        { method: 'GET', path: STATUS_PATH },
        { method: 'GET', path: BINDINGS_PATH },
        { method: 'POST', path: BINDINGS_PATH, data: { key: `all-${stamp}`, name: 'All', remoteAgentId } },
        { method: 'PUT', path: BINDINGS_PATH, data: { id: bindingA, name: 'All' } },
        { method: 'DELETE', path: `${BINDINGS_PATH}?id=${encodeURIComponent(bindingA)}` },
        { method: 'GET', path: CONVERSATIONS_PATH },
        { method: 'POST', path: TOOL_SECRET_PATH, data: {} },
      ]) {
        const res = await apiRequestWithSelectedOrg(request, attempt.method, attempt.path, {
          token: superadminToken,
          selectedOrgId: ALL_ORGS,
          ...(attempt.data !== undefined ? { data: attempt.data } : {}),
        })
        expect(res.status(), `${attempt.method} ${attempt.path} under __all__ must return 400`).toBe(400)
        expect((await readJsonSafe<{ code?: string }>(res))?.code).toBe('organization_scope_required')
      }

      // 5. No om_selected_org cookie for restricted users (home orgA unauthorized) must NEVER fall back to raw auth.orgId.
      //    userOnlyOrgB has NO access to orgA at all, so the dispatcher passes through via allowedIds[0] (orgB)
      //    and the route handler itself must fail closed with 400 organization_scope_required.
      await withCredentialIsolatedRequest(async (isolated) => {
        const noCookieBindings = await apiRequest(isolated, 'GET', BINDINGS_PATH, { token: userOrgBOnly.token })
        expect([400, 403]).toContain(noCookieBindings.status())

        const noCookiePost = await apiRequest(isolated, 'POST', BINDINGS_PATH, {
          token: userOrgBOnly.token,
          data: { key: `no-cookie-${stamp}`, name: 'NoCookie', remoteAgentId },
        })
        expect([400, 403]).toContain(noCookiePost.status())

        const onlyOrgBGetBindings = await apiRequest(isolated, 'GET', BINDINGS_PATH, { token: userOnlyOrgB.token })
        expect(onlyOrgBGetBindings.status(), 'no-cookie GET /bindings for userOnlyOrgB must fail closed with 400').toBe(400)
        expect((await readJsonSafe<{ code?: string }>(onlyOrgBGetBindings))?.code).toBe('organization_scope_required')

        const onlyOrgBGetStatus = await apiRequest(isolated, 'GET', STATUS_PATH, { token: userOnlyOrgB.token })
        expect(onlyOrgBGetStatus.status(), 'no-cookie GET /status for userOnlyOrgB must fail closed with 400').toBe(400)
        expect((await readJsonSafe<{ code?: string }>(onlyOrgBGetStatus))?.code).toBe('organization_scope_required')

        const onlyOrgBPostBindings = await apiRequest(isolated, 'POST', BINDINGS_PATH, {
          token: userOnlyOrgB.token,
          data: { key: `only-orgb-nocookie-${stamp}`, name: 'NoCookieOnlyOrgB', remoteAgentId },
        })
        expect(onlyOrgBPostBindings.status(), 'no-cookie POST /bindings for userOnlyOrgB must fail closed with 400').toBe(400)
        expect((await readJsonSafe<{ code?: string }>(onlyOrgBPostBindings))?.code).toBe('organization_scope_required')
      })

      // 5b. Superadmin without om_selected_org cookie continues to work against its validated home org on CRUD writes.
      //     Uses an isolated superadmin with a test-owned home org so shared superadmin org settings are never touched.
      const { organizationId: isolatedSuperadminHomeOrgId } = getTokenContext(isolatedSuperadmin.token)
      expectId(isolatedSuperadminHomeOrgId, 'isolated superadmin home organizationId')
      expect(isolatedSuperadminHomeOrgId, 'isolated superadmin home org should match fixture org').toBe(orgSuperadminHome)
      await configureElevenLabsInOrg(request, superadminToken, isolatedSuperadminHomeOrgId, {
        apiKey,
        region: 'default',
        testApiBaseUrl: fake.baseUrl,
      })
      cleanup.configuredOrgIds.push(isolatedSuperadminHomeOrgId)
      await withCredentialIsolatedRequest(async (isolated) => {
        const saCreate = await apiRequest(isolated, 'POST', BINDINGS_PATH, {
          token: isolatedSuperadmin.token,
          data: { key: `sa-home-${stamp}`, name: `SA Home ${stamp}`, remoteAgentId },
        })
        expect(saCreate.status(), 'superadmin no-cookie POST /bindings should return 201').toBe(201)
        const saBindingId = expectId((await readJsonSafe<{ id?: string }>(saCreate))?.id, 'superadmin binding id')
        cleanup.bindings.push({ id: saBindingId, organizationId: isolatedSuperadminHomeOrgId })
        expect(await readBindingInOrg(request, superadminToken, isolatedSuperadminHomeOrgId, saBindingId)).not.toBeNull()
        expect(await readBindingInOrg(request, superadminToken, orgA, saBindingId)).toBeNull()

        const saRenamed = `SA Home Renamed ${stamp}`
        const saUpdate = await apiRequest(isolated, 'PUT', BINDINGS_PATH, {
          token: isolatedSuperadmin.token,
          data: { id: saBindingId, name: saRenamed },
        })
        expect(saUpdate.status(), 'superadmin no-cookie PUT /bindings should return 200').toBe(200)
        expect((await readBindingInOrg(request, superadminToken, isolatedSuperadminHomeOrgId, saBindingId))?.name).toBe(
          saRenamed,
        )

        const saDelete = await apiRequest(isolated, 'DELETE', `${BINDINGS_PATH}?id=${encodeURIComponent(saBindingId)}`, {
          token: isolatedSuperadmin.token,
        })
        expect(saDelete.status(), 'superadmin no-cookie DELETE /bindings should return 200').toBe(200)
        expect(await readBindingInOrg(request, superadminToken, isolatedSuperadminHomeOrgId, saBindingId)).toBeNull()
      })

      // 6. Empty organization scope user is denied with 403.
      await withCredentialIsolatedRequest(async (isolated) => {
        const emptyStatus = await apiRequest(isolated, 'GET', STATUS_PATH, { token: userEmptyScope.token })
        expect(emptyStatus.status(), 'empty scope GET /status must be 403').toBe(403)
        const emptyBindings = await apiRequest(isolated, 'GET', BINDINGS_PATH, { token: userEmptyScope.token })
        expect(emptyBindings.status(), 'empty scope GET /bindings must be 403').toBe(403)
      })

      // 7. Out-of-scope orgC fails closed (403/422), and stale/non-existent org returns 422 organization_selection_invalid
      //    — clearing om_selected_org cookie on GET only, never on POST/PUT/DELETE.
      const outOfScopeGet = await apiRequestWithSelectedOrg(request, 'GET', BINDINGS_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgC,
      })
      expect([403, 422]).toContain(outOfScopeGet.status())

      const staleOrgId = randomUUID()
      const staleGetBindings = await apiRequestWithSelectedOrg(request, 'GET', BINDINGS_PATH, {
        token: superadminToken,
        selectedOrgId: staleOrgId,
      })
      expect(staleGetBindings.status(), 'stale org GET /bindings must return 422').toBe(422)
      expect((await readJsonSafe<{ code?: string }>(staleGetBindings))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(staleGetBindings), 'stale GET /bindings must clear om_selected_org cookie').toBe(true)

      const staleGetStatus = await apiRequestWithSelectedOrg(request, 'GET', STATUS_PATH, {
        token: superadminToken,
        selectedOrgId: staleOrgId,
      })
      expect(staleGetStatus.status(), 'stale org GET /status must return 422').toBe(422)
      expect((await readJsonSafe<{ code?: string }>(staleGetStatus))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(staleGetStatus), 'stale GET /status must clear om_selected_org cookie').toBe(true)

      for (const attempt of [
        { method: 'POST', path: BINDINGS_PATH, data: { key: `stale-${stamp}`, name: 'Stale', remoteAgentId } },
        { method: 'PUT', path: BINDINGS_PATH, data: { id: bindingA, name: 'Stale' } },
        { method: 'DELETE', path: `${BINDINGS_PATH}?id=${encodeURIComponent(bindingA)}` },
        { method: 'POST', path: TOOL_SECRET_PATH, data: {} },
      ]) {
        const res = await apiRequestWithSelectedOrg(request, attempt.method, attempt.path, {
          token: superadminToken,
          selectedOrgId: staleOrgId,
          ...(attempt.data !== undefined ? { data: attempt.data } : {}),
        })
        expect(res.status(), `stale org ${attempt.method} ${attempt.path} must return 422`).toBe(422)
        expect((await readJsonSafe<{ code?: string }>(res))?.code).toBe('organization_selection_invalid')
        expect(
          hasExpiredSelectedOrgCookie(res),
          `stale ${attempt.method} ${attempt.path} must NOT clear om_selected_org cookie`,
        ).toBe(false)
      }

      // 8. Unauthenticated requests return 401.
      await withCredentialIsolatedRequest(async (isolated) => {
        const unauthBindings = await isolated.fetch(BINDINGS_PATH, { method: 'GET' })
        expect(unauthBindings.status()).toBe(401)
        const unauthStatus = await isolated.fetch(STATUS_PATH, { method: 'GET' })
        expect(unauthStatus.status()).toBe(401)
      })
    } finally {
      await runCleanup(request, cleanup)
    }
  })
})
