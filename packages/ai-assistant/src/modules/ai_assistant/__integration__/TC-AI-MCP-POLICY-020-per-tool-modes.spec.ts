import { test, expect, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createRoleFixture,
  deleteRoleIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { createDealFixture } from '@open-mercato/core/helpers/integration/crmFixtures'
import { getTokenContext, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMultiOrgAdmin, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import {
  OPTIMISTIC_LOCK_HEADER_NAME,
  OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import {
  DEAL_INITIAL_STATUS,
  DEAL_MUTATION_TOOL,
  DEAL_TARGET_STATUS,
  createScopedUser,
  deleteDeal,
  deleteScopedUser,
  uniqueStamp,
  type ScopedUserFixture,
} from './helpers/mcpFixtures'
import {
  deleteSessionKeysInDb,
  issueSessionToken,
  startMcpHttpServer,
  type McpHttpServerHandle,
} from './helpers/mcpHttpServer'

export const integrationMeta = { dependsOnModules: ['customers', 'audit_logs'] }

const POLICIES_PATH = '/api/ai_assistant/mcp-policies'

type PolicyToolItem = {
  name: string
  isMutation: boolean
  isDestructive: boolean
  effectiveMutationMode: 'deny' | 'approval' | 'direct' | null
  storedOverride: 'deny' | 'approval' | 'direct' | null
  inheritedTenantOverride?: 'deny' | 'approval' | 'direct' | null
  allowedMutationModes: Array<'deny' | 'approval' | 'direct'>
}

type PoliciesSnapshot = {
  scope: { kind: 'tenant' | 'organization'; organizationId: string | null; organizationName: string | null }
  envDefault: 'deny' | 'approval' | 'direct'
  envCeiling: 'deny' | 'approval' | 'direct' | null
  canManage: boolean
  updatedAt: string | null
  actionLogId?: string | null
  undoToken?: string | null
  tools: PolicyToolItem[]
}

async function createServerApiKey(
  request: APIRequestContext,
  adminToken: string,
  roleId: string,
): Promise<{ id: string; secret: string }> {
  const { organizationId } = getTokenScope(adminToken)
  const response = await apiRequest(request, 'POST', '/api/api_keys/keys', {
    token: adminToken,
    data: { name: `it-mcp-policy-${uniqueStamp()}`, roles: [roleId], organizationId },
  })
  expect(response.ok(), `API key creation failed: ${response.status()}`).toBeTruthy()
  const body = await readJsonSafe<{ id?: string; secret?: string }>(response)
  expect(typeof body?.id === 'string' && typeof body?.secret === 'string').toBe(true)
  return { id: body!.id!, secret: body!.secret! }
}

test.describe('TC-AI-MCP-POLICY-020: Per-tool MCP mutation policies', () => {
  test('API RBAC, optimistic lock 409, destructive gate, audit undo, and reset', async ({ request }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    let settingsOnlyUser: ScopedUserFixture | null = null

    try {
      // Ensure clean baseline
      await apiRequest(request, 'DELETE', POLICIES_PATH, { token: adminToken })

      const initialRes = await apiRequest(request, 'GET', POLICIES_PATH, { token: adminToken })
      expect(initialRes.status()).toBe(200)
      const initial = await readJsonSafe<PoliciesSnapshot>(initialRes)
      expect(initial?.canManage).toBe(true)

      const safeMutationTool = initial!.tools.find(
        (item) =>
          item.isMutation &&
          !item.isDestructive &&
          item.allowedMutationModes.includes('direct') &&
          item.allowedMutationModes.includes('deny'),
      )
      const destructiveTool = initial!.tools.find(
        (item) => item.isMutation && item.isDestructive && item.allowedMutationModes.includes('direct'),
      )
      expect(safeMutationTool, 'at least one non-destructive mutation tool should exist').toBeTruthy()

      // settings.manage alone must NOT grant write access to mcp-policies (403)
      settingsOnlyUser = await createScopedUser(request, adminToken, {
        label: 'settings-only',
        features: ['ai_assistant.view', 'ai_assistant.settings.manage'],
      })
      const viewAsSettingsOnly = await apiRequest(request, 'GET', POLICIES_PATH, { token: settingsOnlyUser.token })
      expect(viewAsSettingsOnly.status()).toBe(200)
      expect((await readJsonSafe<PoliciesSnapshot>(viewAsSettingsOnly))?.canManage).toBe(false)

      const forbiddenPut = await apiRequest(request, 'PUT', POLICIES_PATH, {
        token: settingsOnlyUser.token,
        data: { overrides: { [safeMutationTool!.name]: 'deny' } },
      })
      expect(forbiddenPut.status(), 'settings.manage without mcp_policies.manage must be 403').toBe(403)

      // Destructive confirmation gate (400 without confirmDestructiveDirect, 200 with explicit confirmation)
      expect(destructiveTool, 'at least one destructive mutation tool should exist').toBeTruthy()
      const unconfirmed = await apiRequest(request, 'PUT', POLICIES_PATH, {
        token: adminToken,
        data: { overrides: { [destructiveTool!.name]: 'direct' } },
      })
      expect(unconfirmed.status()).toBe(400)
      expect((await readJsonSafe<{ code?: string }>(unconfirmed))?.code).toBe('destructive_confirmation_required')

      const confirmedDirect = await apiRequest(request, 'PUT', POLICIES_PATH, {
        token: adminToken,
        data: {
          overrides: { [destructiveTool!.name]: 'direct' },
          confirmDestructiveDirect: [destructiveTool!.name],
        },
      })
      expect(confirmedDirect.status(), await confirmedDirect.text()).toBe(200)
      const confirmedSnapshot = await readJsonSafe<PoliciesSnapshot>(confirmedDirect)
      expect(
        confirmedSnapshot?.tools.find((item) => item.name === destructiveTool!.name)?.storedOverride,
      ).toBe('direct')

      // Reset destructive override before testing optimistic lock and audit undo
      const resetAfterDestructive = await apiRequest(request, 'DELETE', POLICIES_PATH, { token: adminToken })
      expect(resetAfterDestructive.status(), await resetAfterDestructive.text()).toBe(200)
      const resetSnapshot = await readJsonSafe<PoliciesSnapshot>(
        await apiRequest(request, 'GET', POLICIES_PATH, { token: adminToken }),
      )

      // First save with optimistic lock header
      const lockHeader = resetSnapshot!.updatedAt ?? OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION
      const firstPut = await apiRequest(request, 'PUT', POLICIES_PATH, {
        token: adminToken,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: lockHeader },
        data: { overrides: { [safeMutationTool!.name]: 'deny' } },
      })
      expect(firstPut.status(), await firstPut.text()).toBe(200)
      const saved = await readJsonSafe<PoliciesSnapshot>(firstPut)
      expect(saved?.updatedAt).toBeTruthy()
      const savedTool = saved?.tools.find((item) => item.name === safeMutationTool!.name)
      expect(savedTool?.storedOverride).toBe('deny')
      expect(savedTool?.effectiveMutationMode).toBe('deny')

      // Stale optimistic lock must return 409
      const stalePut = await apiRequest(request, 'PUT', POLICIES_PATH, {
        token: adminToken,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: '2000-01-01T00:00:00.000Z' },
        data: { overrides: { [safeMutationTool!.name]: 'approval' } },
      })
      expect(stalePut.status()).toBe(409)
      expect((await readJsonSafe<{ code?: string }>(stalePut))?.code).toBe('optimistic_lock_conflict')

      // Audit undo restores default state unconditionally
      expect(saved?.undoToken, 'PUT /api/ai_assistant/mcp-policies must return undoToken').toBeTruthy()
      const undoRes = await apiRequest(request, 'POST', '/api/audit_logs/audit-logs/actions/undo', {
        token: adminToken,
        data: { undoToken: saved!.undoToken },
      })
      expect(undoRes.status(), await undoRes.text()).toBe(200)
      const afterUndo = await readJsonSafe<PoliciesSnapshot>(
        await apiRequest(request, 'GET', POLICIES_PATH, { token: adminToken }),
      )
      const restored = afterUndo?.tools.find((item) => item.name === safeMutationTool!.name)
      expect(restored?.storedOverride).toBeNull()
    } finally {
      await apiRequest(request, 'DELETE', POLICIES_PATH, { token: adminToken }).catch(() => undefined)
      await deleteScopedUser(request, adminToken, settingsOnlyUser).catch(() => undefined)
    }
  })

  test('MCP HTTP server enforces per-tool direct and immediately blocks after live DB revocation', async ({ request }) => {
    test.setTimeout(300_000)
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)
    let serverRoleId: string | null = null
    let serverKeyId: string | null = null
    let user: ScopedUserFixture | null = null
    let dealId: string | null = null
    let server: McpHttpServerHandle | null = null

    try {
      await apiRequest(request, 'DELETE', POLICIES_PATH, { token: adminToken })

      // Check whether the environment permits direct overrides (skip only if hard-capped below direct)
      const baseline = await readJsonSafe<PoliciesSnapshot>(
        await apiRequest(request, 'GET', POLICIES_PATH, { token: adminToken }),
      )
      const dealTool = baseline?.tools.find((item) => item.name === DEAL_MUTATION_TOOL)
      test.skip(
        !dealTool || !dealTool.allowedMutationModes.includes('direct'),
        'Active server ceiling prevents per-tool direct overrides in this environment',
      )

      // Override DEAL_MUTATION_TOOL to direct
      const enableDirect = await apiRequest(request, 'PUT', POLICIES_PATH, {
        token: adminToken,
        data: {
          overrides: { [DEAL_MUTATION_TOOL]: 'direct' },
          ...(dealTool!.isDestructive ? { confirmDestructiveDirect: [DEAL_MUTATION_TOOL] } : {}),
        },
      })
      expect(enableDirect.status(), await enableDirect.text()).toBe(200)

      serverRoleId = await createRoleFixture(request, adminToken, { name: `IT MCP policy ${uniqueStamp()}` })
      await setRoleAclFeatures(request, adminToken, {
        roleId: serverRoleId,
        features: ['ai_assistant.view', 'customers.deals.view', 'customers.deals.manage'],
        organizations: null,
      })
      const serverKey = await createServerApiKey(request, adminToken, serverRoleId)
      serverKeyId = serverKey.id

      user = await createScopedUser(request, adminToken, {
        label: 'policy-mcp-user',
        features: ['ai_assistant.view', 'customers.deals.view', 'customers.deals.manage'],
      })
      const dealTitle = `IT MCP policy deal ${uniqueStamp()}`
      dealId = await createDealFixture(request, adminToken, { title: dealTitle, status: 'open' })
      const sessionToken = await issueSessionToken(request, user.token)

      server = await startMcpHttpServer(serverKey.secret)

      // 1. Overridden to direct -> executes without pending_approval
      const directCall = await server.callTool(serverKey.secret, DEAL_MUTATION_TOOL, {
        dealId,
        toStage: DEAL_TARGET_STATUS,
        _sessionToken: sessionToken,
      })
      expect(directCall.isError, `Expected direct call to succeed: ${JSON.stringify(directCall.payload)}`).toBe(false)
      expect((directCall.payload as { status?: string } | null)?.status).not.toBe('pending_approval')

      // 2. Revoke to deny via app API -> very next call on the SAME running MCP server is immediately refused
      const revoke = await apiRequest(request, 'PUT', POLICIES_PATH, {
        token: adminToken,
        data: { overrides: { [DEAL_MUTATION_TOOL]: 'deny' } },
      })
      expect(revoke.status(), await revoke.text()).toBe(200)

      const revokedCall = await server.callTool(serverKey.secret, DEAL_MUTATION_TOOL, {
        dealId,
        toStage: DEAL_INITIAL_STATUS,
        _sessionToken: sessionToken,
      })
      expect(revokedCall.isError, 'Revoked tool must be refused immediately across processes').toBe(true)
    } finally {
      await server?.stop().catch(() => undefined)
      await apiRequest(request, 'DELETE', POLICIES_PATH, { token: adminToken }).catch(() => undefined)
      await deleteDeal(request, adminToken, dealId).catch(() => undefined)
      await deleteScopedUser(request, adminToken, user).catch(() => undefined)
      if (serverKeyId) {
        await apiRequest(request, 'DELETE', `/api/api_keys/keys/${serverKeyId}`, { token: adminToken }).catch(() => undefined)
      }
      await deleteRoleIfExists(request, adminToken, serverRoleId).catch(() => undefined)
      await deleteSessionKeysInDb(tenantId).catch(() => undefined)
    }
  })

  test('UI: navigates from AI Settings to MCP Tools, filters, saves override, and persists on reload', async ({ page, request }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    try {
      await apiRequest(request, 'DELETE', POLICIES_PATH, { token: adminToken })

      await login(page, 'admin')
      await page.goto('/backend/config/ai-assistant/settings')
      const manageLink = page.locator('[data-mcp-exposure-manage-link]')
      await expect(manageLink).toBeVisible({ timeout: 20_000 })
      await manageLink.click()

      await page.waitForURL('**/backend/config/ai-assistant/mcp-tools**')
      await expect(page.locator('[data-mcp-policies-page]')).toBeVisible({ timeout: 20_000 })
      await expect(page.locator('[data-mcp-policy-scope-badge]')).toBeVisible()
      await expect(page.locator('[data-mcp-policy-kpi-strip]')).toBeVisible()

      const candidateRow = page
        .locator('[data-mcp-policy-tool]:has(button[value="deny"][data-state="unchecked"])')
        .first()
      await expect(candidateRow).toBeVisible({ timeout: 20_000 })
      const toolName = await candidateRow.getAttribute('data-mcp-policy-tool')
      expect(toolName).toBeTruthy()

      // Filter by tool name before staging and saving the override
      const searchInput = page.locator('[data-mcp-policy-search]')
      await expect(searchInput).toBeVisible()
      await searchInput.fill(toolName!)
      const filteredRow = page.locator(`[data-mcp-policy-tool="${toolName}"]`)
      await expect(filteredRow).toBeVisible()

      const denyRadio = filteredRow.locator('button[value="deny"]')
      await expect(denyRadio).toHaveAttribute('data-state', 'unchecked')
      await denyRadio.click()
      await expect(page.locator('[data-mcp-policy-save-bar]')).toBeVisible()
      await page.locator('[data-mcp-policy-save]').click()
      await expect(page.locator('[data-mcp-policy-save-bar]')).toBeHidden({ timeout: 15_000 })

      await page.reload()
      await expect(page.locator(`[data-mcp-policy-tool="${toolName}"] button[value="deny"]`)).toHaveAttribute(
        'data-state',
        'checked',
        { timeout: 15_000 },
      )
    } finally {
      await apiRequest(request, 'DELETE', POLICIES_PATH, { token: adminToken }).catch(() => undefined)
    }
  })

  test('multi-org isolation, non-superadmin selectedOrg != homeOrg, __all__ 403, and tenant-wide inheritance', async ({ request }) => {
    test.slow()
    const superadminToken = await getAuthToken(request, 'superadmin')
    let multiOrgManager: ScopedActor | null = null

    try {
      multiOrgManager = await createMultiOrgAdmin(request, {
        label: 'mcp-policy-multiorg',
        features: ['ai_assistant.view', 'ai_assistant.mcp_policies.manage'],
      })
      const homeOrgHeaders = { Cookie: `om_selected_org=${multiOrgManager.homeOrgId}` }
      const otherOrgHeaders = multiOrgManager.selectedOrgHeaders
      const allOrgsHeaders = { Cookie: 'om_selected_org=__all__' }

      await apiRequest(request, 'DELETE', POLICIES_PATH, { token: superadminToken, headers: allOrgsHeaders })
      await apiRequest(request, 'DELETE', POLICIES_PATH, { token: multiOrgManager.token, headers: homeOrgHeaders })
      await apiRequest(request, 'DELETE', POLICIES_PATH, { token: multiOrgManager.token, headers: otherOrgHeaders })

      // Non-superadmin reading with selectedOrg !== homeOrg resolves otherOrgId
      const otherRes = await apiRequest(request, 'GET', POLICIES_PATH, {
        token: multiOrgManager.token,
        headers: otherOrgHeaders,
      })
      expect(otherRes.status(), await otherRes.text()).toBe(200)
      const otherSnapshot = await readJsonSafe<PoliciesSnapshot>(otherRes)
      expect(otherSnapshot?.scope.kind).toBe('organization')
      expect(otherSnapshot?.scope.organizationId).toBe(multiOrgManager.otherOrgId)
      expect(otherSnapshot?.canManage).toBe(true)

      const safeMutationTool = otherSnapshot!.tools.find(
        (item) =>
          item.isMutation &&
          !item.isDestructive &&
          item.allowedMutationModes.includes('deny'),
      )
      expect(safeMutationTool, 'at least one non-destructive mutation tool should exist').toBeTruthy()

      // Org-scoped write in otherOrgId must NOT leak into homeOrgId
      const putOther = await apiRequest(request, 'PUT', POLICIES_PATH, {
        token: multiOrgManager.token,
        headers: otherOrgHeaders,
        data: { overrides: { [safeMutationTool!.name]: 'deny' } },
      })
      expect(putOther.status(), await putOther.text()).toBe(200)

      const homeAfterOtherPut = await readJsonSafe<PoliciesSnapshot>(
        await apiRequest(request, 'GET', POLICIES_PATH, {
          token: multiOrgManager.token,
          headers: homeOrgHeaders,
        }),
      )
      expect(homeAfterOtherPut?.scope.organizationId).toBe(multiOrgManager.homeOrgId)
      expect(
        homeAfterOtherPut?.tools.find((item) => item.name === safeMutationTool!.name)?.storedOverride,
      ).toBeNull()

      // Org-restricted non-superadmin selecting __all__ is denied tenant-wide writes (403)
      const putAllForbidden = await apiRequest(request, 'PUT', POLICIES_PATH, {
        token: multiOrgManager.token,
        headers: allOrgsHeaders,
        data: { overrides: { [safeMutationTool!.name]: 'deny' } },
      })
      expect(putAllForbidden.status()).toBe(403)
      expect((await readJsonSafe<{ code?: string }>(putAllForbidden))?.code).toBe(
        'tenant_wide_authority_required',
      )

      const deleteAllForbidden = await apiRequest(request, 'DELETE', POLICIES_PATH, {
        token: multiOrgManager.token,
        headers: allOrgsHeaders,
      })
      expect(deleteAllForbidden.status()).toBe(403)
      expect((await readJsonSafe<{ code?: string }>(deleteAllForbidden))?.code).toBe(
        'tenant_wide_authority_required',
      )

      // Tenant-wide write by superadmin inherits into homeOrgId without populating storedOverride
      const putTenant = await apiRequest(request, 'PUT', POLICIES_PATH, {
        token: superadminToken,
        headers: allOrgsHeaders,
        data: { overrides: { [safeMutationTool!.name]: 'deny' } },
      })
      expect(putTenant.status(), await putTenant.text()).toBe(200)

      const homeInherited = await readJsonSafe<PoliciesSnapshot>(
        await apiRequest(request, 'GET', POLICIES_PATH, {
          token: multiOrgManager.token,
          headers: homeOrgHeaders,
        }),
      )
      const inheritedTool = homeInherited?.tools.find((item) => item.name === safeMutationTool!.name)
      expect(inheritedTool?.storedOverride).toBeNull()
      expect(inheritedTool?.inheritedTenantOverride).toBe('deny')
      expect(inheritedTool?.effectiveMutationMode).toBe('deny')
    } finally {
      await apiRequest(request, 'DELETE', POLICIES_PATH, {
        token: superadminToken,
        headers: { Cookie: 'om_selected_org=__all__' },
      }).catch(() => undefined)
      if (multiOrgManager) {
        await apiRequest(request, 'DELETE', POLICIES_PATH, {
          token: multiOrgManager.token,
          headers: multiOrgManager.selectedOrgHeaders,
        }).catch(() => undefined)
        await apiRequest(request, 'DELETE', POLICIES_PATH, {
          token: multiOrgManager.token,
          headers: { Cookie: `om_selected_org=${multiOrgManager.homeOrgId}` },
        }).catch(() => undefined)
        await multiOrgManager.cleanup().catch(() => undefined)
      }
    }
  })
})
