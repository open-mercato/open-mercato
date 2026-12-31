import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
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
import { ALL_ORGANIZATIONS_COOKIE_VALUE } from '@open-mercato/shared/lib/scope/cookies'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'ai_assistant'],
}

const SETTINGS_PATH = '/api/ai_assistant/settings'
const ALLOWLIST_PATH = '/api/ai_assistant/settings/allowlist'
const AGENTS_PATH = '/api/ai_assistant/ai/agents'

type AgentSummary = { id: string }

async function cleanupOrgScopedAiOverrides(tenantId: string, organizationId: string | null): Promise<void> {
  if (!tenantId || !organizationId) return
  await withClient(async (client) => {
    await client.query(
      'delete from ai_agent_runtime_overrides where tenant_id = $1 and organization_id = $2',
      [tenantId, organizationId],
    )
    await client.query(
      'delete from ai_tenant_model_allowlists where tenant_id = $1 and organization_id = $2',
      [tenantId, organizationId],
    )
    await client.query(
      'delete from ai_agent_prompt_overrides where tenant_id = $1 and organization_id = $2',
      [tenantId, organizationId],
    )
    await client.query(
      'delete from ai_agent_mutation_policy_overrides where tenant_id = $1 and organization_id = $2',
      [tenantId, organizationId],
    )
  })
}

test.describe('TC-AI-TENANT-WIDE-SETTINGS-SCOPE-14754: Tenant-wide write access for ai_assistant settings & agent overrides', () => {
  test('org-restricted admin gets 403 on settings, allowlist, loop-override, prompt-override, and mutation-policy writes while tenant-wide admin succeeds', async ({
    request,
  }) => {
    test.slow()
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(superadminToken)
    const stamp = randomUUID()
    const password = `AiScopeTest-${stamp}!`

    let orgAId: string | null = null
    let orgBId: string | null = null
    let restrictedRoleId: string | null = null
    let tenantWideRoleId: string | null = null
    let restrictedUserId: string | null = null
    let tenantWideUserId: string | null = null

    try {
      orgAId = await createOrganizationFixture(request, superadminToken, {
        name: `AI Scope Org A ${stamp}`,
        tenantId,
      })
      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `AI Scope Org B ${stamp}`,
        tenantId,
      })

      restrictedRoleId = await createRoleFixture(request, superadminToken, {
        name: `ai-settings-org-a-only-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: restrictedRoleId,
        features: ['ai_assistant.view', 'ai_assistant.settings.manage'],
        organizations: [orgAId],
      })

      tenantWideRoleId = await createRoleFixture(request, superadminToken, {
        name: `ai-settings-all-orgs-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: tenantWideRoleId,
        features: ['ai_assistant.view', 'ai_assistant.settings.manage'],
        organizations: null,
      })

      const restrictedEmail = `ai-restricted-${stamp}@example.com`
      restrictedUserId = await createUserFixture(request, superadminToken, {
        email: restrictedEmail,
        password,
        organizationId: orgAId,
        roles: [restrictedRoleId],
      })

      const tenantWideEmail = `ai-tenant-wide-${stamp}@example.com`
      tenantWideUserId = await createUserFixture(request, superadminToken, {
        email: tenantWideEmail,
        password,
        organizationId: orgAId,
        roles: [tenantWideRoleId],
      })

      const restrictedToken = await getAuthToken(request, restrictedEmail, password)
      const tenantWideToken = await getAuthToken(request, tenantWideEmail, password)

      // Discover a real registered agent id dynamically (superadmin sees all registered agents).
      const agentsRes = await apiRequest(request, 'GET', AGENTS_PATH, { token: superadminToken })
      expect(agentsRes.status()).toBe(200)
      const agentsBody = await readJsonSafe<{ agents?: AgentSummary[] }>(agentsRes)
      expect(Array.isArray(agentsBody?.agents) && (agentsBody?.agents?.length ?? 0) > 0).toBe(true)
      const agentId = agentsBody!.agents![0].id

      const loopOverridePath = `${AGENTS_PATH}/${encodeURIComponent(agentId)}/loop-override`
      const promptOverridePath = `${AGENTS_PATH}/${encodeURIComponent(agentId)}/prompt-override`
      const mutationPolicyPath = `${AGENTS_PATH}/${encodeURIComponent(agentId)}/mutation-policy`

      // 1. Tenant-wide admin succeeds (200) across all five write surfaces.
      await withCredentialIsolatedRequest(async (isolated) => {
        const putSettings = await apiRequestWithSelectedOrg(isolated, 'PUT', SETTINGS_PATH, {
          token: tenantWideToken,
          selectedOrgId: orgAId!,
          data: { agentId, inputModeration: true },
        })
        expect(putSettings.status(), 'Tenant-wide admin PUT /settings should return 200').toBe(200)
        expect((await readJsonSafe<{ inputModeration?: boolean | null }>(putSettings))?.inputModeration).toBe(true)

        const putAllowlist = await apiRequestWithSelectedOrg(isolated, 'PUT', ALLOWLIST_PATH, {
          token: tenantWideToken,
          selectedOrgId: orgAId!,
          data: { allowedProviders: ['openai'], allowedModelsByProvider: { openai: ['gpt-5-mini'] } },
        })
        expect(putAllowlist.status(), 'Tenant-wide admin PUT /settings/allowlist should return 200').toBe(200)

        const putLoop = await apiRequestWithSelectedOrg(isolated, 'PUT', loopOverridePath, {
          token: tenantWideToken,
          selectedOrgId: orgAId!,
          data: { loopMaxSteps: 6 },
        })
        expect(putLoop.status(), 'Tenant-wide admin PUT /loop-override should return 200').toBe(200)

        const postPrompt = await apiRequestWithSelectedOrg(isolated, 'POST', promptOverridePath, {
          token: tenantWideToken,
          selectedOrgId: orgAId!,
          data: { sections: { tone: 'Tenant-wide baseline.' } },
        })
        expect(postPrompt.status(), 'Tenant-wide admin POST /prompt-override should return 200').toBe(200)

        const postPolicy = await apiRequestWithSelectedOrg(isolated, 'POST', mutationPolicyPath, {
          token: tenantWideToken,
          selectedOrgId: orgAId!,
          data: { mutationPolicy: 'read-only' },
        })
        expect(postPolicy.status(), 'Tenant-wide admin POST /mutation-policy should return 200').toBe(200)
      })

      // 2. Org-restricted admin (scoped only to orgA) gets 403 on all write/delete endpoints,
      //    even when selecting their authorized orgA, and leaves tenant-wide state intact.
      await withCredentialIsolatedRequest(async (isolated) => {
        const deniedPutSettings = await apiRequestWithSelectedOrg(isolated, 'PUT', SETTINGS_PATH, {
          token: restrictedToken,
          selectedOrgId: orgAId!,
          data: { agentId, inputModeration: false },
        })
        expect(deniedPutSettings.status(), 'Org-restricted admin PUT /settings must be 403').toBe(403)

        const deniedDeleteSettings = await apiRequestWithSelectedOrg(isolated, 'DELETE', SETTINGS_PATH, {
          token: restrictedToken,
          selectedOrgId: orgAId!,
          data: { agentId },
        })
        expect(deniedDeleteSettings.status(), 'Org-restricted admin DELETE /settings must be 403').toBe(403)

        const deniedPutAllowlist = await apiRequestWithSelectedOrg(isolated, 'PUT', ALLOWLIST_PATH, {
          token: restrictedToken,
          selectedOrgId: orgAId!,
          data: { allowedProviders: ['anthropic'] },
        })
        expect(deniedPutAllowlist.status(), 'Org-restricted admin PUT /settings/allowlist must be 403').toBe(403)

        const deniedDeleteAllowlist = await apiRequestWithSelectedOrg(isolated, 'DELETE', ALLOWLIST_PATH, {
          token: restrictedToken,
          selectedOrgId: orgAId!,
        })
        expect(deniedDeleteAllowlist.status(), 'Org-restricted admin DELETE /settings/allowlist must be 403').toBe(403)

        const deniedPutLoop = await apiRequestWithSelectedOrg(isolated, 'PUT', loopOverridePath, {
          token: restrictedToken,
          selectedOrgId: orgAId!,
          data: { loopMaxSteps: 99 },
        })
        expect(deniedPutLoop.status(), 'Org-restricted admin PUT /loop-override must be 403').toBe(403)

        const deniedDeleteLoop = await apiRequestWithSelectedOrg(isolated, 'DELETE', loopOverridePath, {
          token: restrictedToken,
          selectedOrgId: orgAId!,
        })
        expect(deniedDeleteLoop.status(), 'Org-restricted admin DELETE /loop-override must be 403').toBe(403)

        const deniedPostPrompt = await apiRequestWithSelectedOrg(isolated, 'POST', promptOverridePath, {
          token: restrictedToken,
          selectedOrgId: orgAId!,
          data: { sections: { tone: 'Unauthorized org-restricted overwrite.' } },
        })
        expect(deniedPostPrompt.status(), 'Org-restricted admin POST /prompt-override must be 403').toBe(403)

        const deniedPostPolicy = await apiRequestWithSelectedOrg(isolated, 'POST', mutationPolicyPath, {
          token: restrictedToken,
          selectedOrgId: orgAId!,
          data: { mutationPolicy: 'read-only', notes: 'unauthorized' },
        })
        expect(deniedPostPolicy.status(), 'Org-restricted admin POST /mutation-policy must be 403').toBe(403)

        const deniedDeletePolicy = await apiRequestWithSelectedOrg(isolated, 'DELETE', mutationPolicyPath, {
          token: restrictedToken,
          selectedOrgId: orgAId!,
        })
        expect(deniedDeletePolicy.status(), 'Org-restricted admin DELETE /mutation-policy must be 403').toBe(403)

        // Selecting an unauthorized org B fails closed (422) rather than 500.
        const rejectedOrgGet = await apiRequestWithSelectedOrg(isolated, 'GET', SETTINGS_PATH, {
          token: restrictedToken,
          selectedOrgId: orgBId!,
        })
        expect(rejectedOrgGet.status(), 'Unauthorized selected org GET /settings must fail closed with 422').toBe(422)

        // Selecting "All organizations" (__all__) still refuses org-restricted writes with 403.
        const deniedAllOrgsSettings = await apiRequestWithSelectedOrg(isolated, 'PUT', SETTINGS_PATH, {
          token: restrictedToken,
          selectedOrgId: ALL_ORGANIZATIONS_COOKIE_VALUE,
          data: { agentId, inputModeration: false },
        })
        expect(deniedAllOrgsSettings.status(), 'Org-restricted admin with __all__ cookie must still get 403').toBe(403)
      })

      // 2b. Non-superadmin tenant-wide admin selecting org B (selectedOrg !== homeOrg) succeeds and scopes to org B.
      await withCredentialIsolatedRequest(async (isolated) => {
        const putOrgBSettings = await apiRequestWithSelectedOrg(isolated, 'PUT', SETTINGS_PATH, {
          token: tenantWideToken,
          selectedOrgId: orgBId!,
          data: { agentId, inputModeration: false },
        })
        expect(putOrgBSettings.status(), 'Tenant-wide admin selecting non-home org B PUT /settings should return 200').toBe(200)
        expect((await readJsonSafe<{ organizationId?: string | null }>(putOrgBSettings))?.organizationId).toBe(orgBId)

        const putOrgBAllowlist = await apiRequestWithSelectedOrg(isolated, 'PUT', ALLOWLIST_PATH, {
          token: tenantWideToken,
          selectedOrgId: orgBId!,
          data: { allowedProviders: ['openai'] },
        })
        expect(putOrgBAllowlist.status(), 'Tenant-wide admin selecting non-home org B PUT /allowlist should return 200').toBe(200)
        expect((await readJsonSafe<{ organizationId?: string | null }>(putOrgBAllowlist))?.organizationId).toBe(orgBId)

        const superadminPut = await apiRequestWithSelectedOrg(isolated, 'PUT', SETTINGS_PATH, {
          token: superadminToken,
          selectedOrgId: orgBId!,
          data: { agentId, inputModeration: true },
        })
        expect(superadminPut.status(), 'Superadmin PUT /settings should return 200').toBe(200)
      })

      // 3. Verify tenant-wide admin's persisted values were untouched and DELETEs succeed (200).
      await withCredentialIsolatedRequest(async (isolated) => {
        const getLoop = await apiRequestWithSelectedOrg(isolated, 'GET', loopOverridePath, {
          token: tenantWideToken,
          selectedOrgId: orgAId!,
        })
        expect(getLoop.status()).toBe(200)
        expect((await readJsonSafe<{ override?: { loopMaxSteps?: number } | null }>(getLoop))?.override?.loopMaxSteps).toBe(6)

        const getPrompt = await apiRequestWithSelectedOrg(isolated, 'GET', promptOverridePath, {
          token: tenantWideToken,
          selectedOrgId: orgAId!,
        })
        expect(getPrompt.status()).toBe(200)
        expect((await readJsonSafe<{ override?: { sections?: Record<string, string> } | null }>(getPrompt))?.override?.sections?.tone).toBe(
          'Tenant-wide baseline.',
        )

        const delLoop = await apiRequestWithSelectedOrg(isolated, 'DELETE', loopOverridePath, {
          token: tenantWideToken,
          selectedOrgId: orgAId!,
        })
        expect(delLoop.status(), 'Tenant-wide admin DELETE /loop-override should return 200').toBe(200)

        const delPolicy = await apiRequestWithSelectedOrg(isolated, 'DELETE', mutationPolicyPath, {
          token: tenantWideToken,
          selectedOrgId: orgAId!,
        })
        expect(delPolicy.status(), 'Tenant-wide admin DELETE /mutation-policy should return 200').toBe(200)

        const delAllowlist = await apiRequestWithSelectedOrg(isolated, 'DELETE', ALLOWLIST_PATH, {
          token: tenantWideToken,
          selectedOrgId: orgAId!,
        })
        expect(delAllowlist.status(), 'Tenant-wide admin DELETE /settings/allowlist should return 200').toBe(200)

        const delSettings = await apiRequestWithSelectedOrg(isolated, 'DELETE', SETTINGS_PATH, {
          token: tenantWideToken,
          selectedOrgId: orgAId!,
          data: { agentId },
        })
        expect(delSettings.status(), 'Tenant-wide admin DELETE /settings should return 200').toBe(200)
      })
    } finally {
      await cleanupOrgScopedAiOverrides(tenantId, orgBId).catch(() => undefined)
      await cleanupOrgScopedAiOverrides(tenantId, orgAId).catch(() => undefined)
      await deleteUserIfExists(request, superadminToken, restrictedUserId).catch(() => undefined)
      await deleteUserIfExists(request, superadminToken, tenantWideUserId).catch(() => undefined)
      await deleteRoleIfExists(request, superadminToken, restrictedRoleId).catch(() => undefined)
      await deleteRoleIfExists(request, superadminToken, tenantWideRoleId).catch(() => undefined)
      await deleteOrganizationIfExists(request, superadminToken, orgBId).catch(() => undefined)
      await deleteOrganizationIfExists(request, superadminToken, orgAId).catch(() => undefined)
    }
  })
})
