import { expect, test } from '@playwright/test'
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
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createMinimalRoleUser,
  createMultiOrgAdmin,
  type ScopedActor,
} from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { FIXTURE_PASSWORD, uniqueStamp } from './helpers/agentAccessFixtures'

/**
 * TC-AGENT-REGISTRY-AUTH-001: Agent list, detail, and settings HTTP authorization
 * and organization-scope boundaries.
 *
 * Verifies through the real Next.js API dispatcher and DI `agentRegistry`:
 *  1. Unauthenticated callers receive 401 on list, detail, and settings write.
 *  2. Callers lacking `agent_orchestrator.agents.view` receive 403 on list, detail,
 *     and settings write.
 *  3. A non-superadmin multi-org manager acting in a selected organization other than
 *     its home organization can list, read detail, and update agent settings in that
 *     selected organization without mutating its home organization.
 *  4. A caller with `agent_orchestrator.agents.view` only (lacking `agents.manage`)
 *     can read list/detail in that organization, receives 403 on settings write, and
 *     leaves the persisted settings row unchanged.
 *  5. Selecting a disallowed organization (sibling organization outside the manager's
 *     role ACL) is rejected with 422 `organization_selection_invalid` on settings
 *     write, and leaves the settings rows in the authorized, home, and disallowed
 *     organizations unchanged.
 */

type AgentListItem = {
  id: string
  icon?: string | null
  tags?: string[]
  principal?: unknown
}

type AgentDetailResponse = {
  id: string
  icon: string | null
  tags: string[]
  iconUpdatedAt: string | null
  principal?: unknown
}

type AgentSettingsResponse = {
  agentId: string
  icon: string | null
  tags: string[]
  updatedAt: string
}

test.describe('TC-AGENT-REGISTRY-AUTH-001: agent registry and settings HTTP authorization boundaries', () => {
  test('enforces dispatcher auth, feature ACL, and organization scope across list, detail, and settings PUT', async ({
    request,
  }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = uniqueStamp()

    let manager: ScopedActor | null = null
    let noAccessActor: ScopedActor | null = null
    let viewOnlyRoleId: string | null = null
    let viewOnlyUserId: string | null = null
    let disallowedOrgId: string | null = null

    try {
      manager = await createMultiOrgAdmin(request, {
        label: 'ao-reg-mgr',
        features: ['agent_orchestrator.agents.view', 'agent_orchestrator.agents.manage'],
      })
      expect(manager.otherOrgId, 'createMultiOrgAdmin should provision otherOrgId').toBeTruthy()
      const selectedOrgId = manager.otherOrgId!

      noAccessActor = await createMinimalRoleUser(request, {
        label: 'ao-reg-none',
        features: ['customers.people.view'],
      })

      // Sibling organization in the same tenant that is NOT in manager's role ACL.
      disallowedOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA AO Disallowed Org ${stamp}`,
        tenantId: manager.tenantId,
      })

      // View-only actor authorized in the same selected organization, without agents.manage.
      viewOnlyRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-ao-view-only-${stamp}`,
        tenantId: manager.tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: viewOnlyRoleId,
        features: ['agent_orchestrator.agents.view'],
        organizations: [manager.homeOrgId, selectedOrgId],
      })
      const viewOnlyEmail = `qa-ao-view-only-${stamp}@acme.com`
      viewOnlyUserId = await createUserFixture(request, superadminToken, {
        email: viewOnlyEmail,
        password: FIXTURE_PASSWORD,
        organizationId: manager.homeOrgId,
        roles: [viewOnlyRoleId],
        name: 'QA AO View Only',
      })
      const viewOnlyToken = await getAuthToken(request, viewOnlyEmail, FIXTURE_PASSWORD)

      // 1. Valid multi-org manager reads list in selected non-home organization.
      const listRes = await apiRequest(request, 'GET', '/api/agent_orchestrator/agents', {
        token: manager.token,
        headers: manager.selectedOrgHeaders,
      })
      expect(listRes.status(), `GET /agents: ${await listRes.text()}`).toBe(200)
      const listBody = await readJsonSafe<{ items?: AgentListItem[] }>(listRes)
      const items = listBody?.items ?? []
      expect(items.length, 'Agent registry list should include at least one registered agent').toBeGreaterThan(0)
      const targetAgent = items.find((item) => item.id === 'deals.health_check') ?? items[0]
      const agentId = targetAgent.id
      const encodedAgentId = encodeURIComponent(agentId)

      // 2. Unauthenticated requests are rejected with 401 by the dispatcher.
      const unauthList = await request.get('/api/agent_orchestrator/agents')
      expect(unauthList.status(), 'unauthenticated GET /agents').toBe(401)
      const unauthDetail = await request.get(`/api/agent_orchestrator/agents/${encodedAgentId}`)
      expect(unauthDetail.status(), 'unauthenticated GET /agents/:id').toBe(401)
      const unauthPut = await request.put(`/api/agent_orchestrator/agents/${encodedAgentId}/settings`, {
        data: { icon: 'bot', tags: ['unauth'] },
      })
      expect(unauthPut.status(), 'unauthenticated PUT /agents/:id/settings').toBe(401)

      // 3. Actor lacking agents.view is denied with 403 across list, detail, and settings.
      const noAccessList = await apiRequest(request, 'GET', '/api/agent_orchestrator/agents', {
        token: noAccessActor.token,
      })
      expect(noAccessList.status(), 'denied feature GET /agents').toBe(403)
      const noAccessDetail = await apiRequest(request, 'GET', `/api/agent_orchestrator/agents/${encodedAgentId}`, {
        token: noAccessActor.token,
      })
      expect(noAccessDetail.status(), 'denied feature GET /agents/:id').toBe(403)
      const noAccessPut = await apiRequest(request, 'PUT', `/api/agent_orchestrator/agents/${encodedAgentId}/settings`, {
        token: noAccessActor.token,
        data: { icon: 'bot', tags: ['no-access'] },
      })
      expect(noAccessPut.status(), 'denied feature PUT /agents/:id/settings').toBe(403)

      // 4. Snapshot home org detail before writing to selectedOrgId.
      const homeBeforeRes = await apiRequest(request, 'GET', `/api/agent_orchestrator/agents/${encodedAgentId}`, {
        token: manager.token,
        headers: { Cookie: `om_selected_org=${manager.homeOrgId}` },
      })
      expect(homeBeforeRes.status(), `GET /agents/:id (home before): ${await homeBeforeRes.text()}`).toBe(200)
      const homeBefore = await readJsonSafe<AgentDetailResponse>(homeBeforeRes)
      expect(homeBefore?.id).toBe(agentId)

      // 5. Valid multi-org manager reads initial detail and saves settings in selectedOrgId.
      const detailBeforeRes = await apiRequest(request, 'GET', `/api/agent_orchestrator/agents/${encodedAgentId}`, {
        token: manager.token,
        headers: manager.selectedOrgHeaders,
      })
      expect(detailBeforeRes.status(), `GET /agents/:id (selected before): ${await detailBeforeRes.text()}`).toBe(200)
      const detailBefore = await readJsonSafe<AgentDetailResponse>(detailBeforeRes)
      expect(detailBefore?.id).toBe(agentId)
      expect(detailBefore?.icon).toBeNull()
      expect(detailBefore?.tags).toEqual([])
      expect(detailBefore?.iconUpdatedAt).toBeNull()

      const saveRes = await apiRequest(request, 'PUT', `/api/agent_orchestrator/agents/${encodedAgentId}/settings`, {
        token: manager.token,
        headers: manager.selectedOrgHeaders,
        data: { icon: 'bot', tags: ['alpha', 'beta'] },
      })
      expect(saveRes.status(), `PUT /agents/:id/settings (valid): ${await saveRes.text()}`).toBe(200)
      const saved = await readJsonSafe<AgentSettingsResponse>(saveRes)
      expect(saved).toMatchObject({
        agentId,
        icon: 'bot',
        tags: ['alpha', 'beta'],
      })
      expect(typeof saved?.updatedAt).toBe('string')

      // Confirm persisted settings appear in both detail and list for selectedOrgId.
      const detailAfterSaveRes = await apiRequest(request, 'GET', `/api/agent_orchestrator/agents/${encodedAgentId}`, {
        token: manager.token,
        headers: manager.selectedOrgHeaders,
      })
      expect(detailAfterSaveRes.status()).toBe(200)
      const detailAfterSave = await readJsonSafe<AgentDetailResponse>(detailAfterSaveRes)
      expect(detailAfterSave).toMatchObject({
        id: agentId,
        icon: 'bot',
        tags: ['alpha', 'beta'],
        iconUpdatedAt: saved!.updatedAt,
      })

      const listAfterSaveRes = await apiRequest(request, 'GET', '/api/agent_orchestrator/agents', {
        token: manager.token,
        headers: manager.selectedOrgHeaders,
      })
      expect(listAfterSaveRes.status()).toBe(200)
      const listAfterSave = await readJsonSafe<{ items?: AgentListItem[] }>(listAfterSaveRes)
      const updatedItem = (listAfterSave?.items ?? []).find((item) => item.id === agentId)
      expect(updatedItem).toMatchObject({
        id: agentId,
        icon: 'bot',
        tags: ['alpha', 'beta'],
      })

      // 6. View-only actor can read list/detail in selectedOrgId, but PUT settings is denied (403)
      //    and leaves the settings row unchanged.
      const viewOnlyListRes = await apiRequest(request, 'GET', '/api/agent_orchestrator/agents', {
        token: viewOnlyToken,
        headers: manager.selectedOrgHeaders,
      })
      expect(viewOnlyListRes.status(), 'view-only GET /agents').toBe(200)

      const viewOnlyDetailRes = await apiRequest(request, 'GET', `/api/agent_orchestrator/agents/${encodedAgentId}`, {
        token: viewOnlyToken,
        headers: manager.selectedOrgHeaders,
      })
      expect(viewOnlyDetailRes.status(), 'view-only GET /agents/:id').toBe(200)
      const viewOnlyDetail = await readJsonSafe<AgentDetailResponse>(viewOnlyDetailRes)
      expect(viewOnlyDetail?.icon).toBe('bot')
      expect(viewOnlyDetail?.tags).toEqual(['alpha', 'beta'])
      expect(viewOnlyDetail?.principal).toBeUndefined()

      const deniedFeaturePut = await apiRequest(
        request,
        'PUT',
        `/api/agent_orchestrator/agents/${encodedAgentId}/settings`,
        {
          token: viewOnlyToken,
          headers: manager.selectedOrgHeaders,
          data: { icon: 'shield-check', tags: ['tampered-feature'], updatedAt: saved!.updatedAt },
        },
      )
      expect(deniedFeaturePut.status(), 'view-only PUT /agents/:id/settings must be denied with 403').toBe(403)

      // 7. Disallowed organization selection on settings PUT is rejected (422 organization_selection_invalid)
      //    and leaves selectedOrgId, homeOrgId, and disallowedOrgId rows unchanged.
      const disallowedHeaders = { Cookie: `om_selected_org=${disallowedOrgId}` }
      const disallowedPutWithLock = await apiRequest(
        request,
        'PUT',
        `/api/agent_orchestrator/agents/${encodedAgentId}/settings`,
        {
          token: manager.token,
          headers: disallowedHeaders,
          data: { icon: 'sparkles', tags: ['disallowed-org'], updatedAt: saved!.updatedAt },
        },
      )
      expect(
        disallowedPutWithLock.status(),
        `disallowed org PUT (with updatedAt): ${await disallowedPutWithLock.text()}`,
      ).toBe(422)
      expect(await readJsonSafe<{ code?: string }>(disallowedPutWithLock)).toMatchObject({
        code: 'organization_selection_invalid',
      })

      const disallowedPutFresh = await apiRequest(
        request,
        'PUT',
        `/api/agent_orchestrator/agents/${encodedAgentId}/settings`,
        {
          token: manager.token,
          headers: disallowedHeaders,
          data: { icon: 'sparkles', tags: ['disallowed-org-fresh'] },
        },
      )
      expect(
        disallowedPutFresh.status(),
        `disallowed org PUT (without updatedAt): ${await disallowedPutFresh.text()}`,
      ).toBe(422)
      expect(await readJsonSafe<{ code?: string }>(disallowedPutFresh)).toMatchObject({
        code: 'organization_selection_invalid',
      })

      // 8. Confirm all three organizations remain untouched after the denied writes.
      const selectedAfterDeniedRes = await apiRequest(
        request,
        'GET',
        `/api/agent_orchestrator/agents/${encodedAgentId}`,
        {
          token: manager.token,
          headers: manager.selectedOrgHeaders,
        },
      )
      expect(selectedAfterDeniedRes.status()).toBe(200)
      expect(await readJsonSafe<AgentDetailResponse>(selectedAfterDeniedRes)).toMatchObject({
        id: agentId,
        icon: 'bot',
        tags: ['alpha', 'beta'],
        iconUpdatedAt: saved!.updatedAt,
      })

      const homeAfterDeniedRes = await apiRequest(request, 'GET', `/api/agent_orchestrator/agents/${encodedAgentId}`, {
        token: manager.token,
        headers: { Cookie: `om_selected_org=${manager.homeOrgId}` },
      })
      expect(homeAfterDeniedRes.status()).toBe(200)
      expect(await readJsonSafe<AgentDetailResponse>(homeAfterDeniedRes)).toMatchObject({
        id: agentId,
        icon: homeBefore!.icon,
        tags: homeBefore!.tags,
        iconUpdatedAt: homeBefore!.iconUpdatedAt,
      })

      const disallowedAfterDeniedRes = await apiRequest(
        request,
        'GET',
        `/api/agent_orchestrator/agents/${encodedAgentId}`,
        {
          token: superadminToken,
          headers: disallowedHeaders,
        },
      )
      expect(disallowedAfterDeniedRes.status()).toBe(200)
      expect(await readJsonSafe<AgentDetailResponse>(disallowedAfterDeniedRes)).toMatchObject({
        id: agentId,
        icon: null,
        tags: [],
        iconUpdatedAt: null,
      })
    } finally {
      await deleteUserIfExists(request, superadminToken, viewOnlyUserId)
      await deleteRoleIfExists(request, superadminToken, viewOnlyRoleId)
      await deleteOrganizationIfExists(request, superadminToken, disallowedOrgId)
      await noAccessActor?.cleanup()
      await manager?.cleanup()
    }
  })
})
