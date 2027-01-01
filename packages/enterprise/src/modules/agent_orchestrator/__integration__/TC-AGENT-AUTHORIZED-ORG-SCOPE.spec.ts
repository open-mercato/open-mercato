import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteAgentEvalCasesByIds } from './helpers/agentPerfFixtures'

/**
 * TC-AGENT-AUTHORIZED-ORG-SCOPE — Enforces authorized organization scope on
 * agent_orchestrator eval-assertions, eval-cases, and processes API routes
 * without falling back to the caller's raw home `auth.orgId`.
 *
 * Setup:
 * - Creates two sibling organizations in the same tenant: `orgA` (caller home org)
 *   and `orgB` (separate authorized org).
 * - Creates three non-superadmin users (all with home organization `orgA`):
 *   1. `orgBOnlyUser`: holds ONLY `roleB` (`organizations: [orgB]` with `agent_orchestrator.*`).
 *      Under `om_selected_org=__all__`, the API dispatcher authorizes in `orgB`, so requests
 *      reach the route handlers and directly exercise `resolveAuthorizedCrudWriteScope`,
 *      `afterList` per-org grouping, and non-superadmin detail guards.
 *   2. `splitRoleUser`: holds `roleA` (`organizations: [orgA]`, `customers.people.view`) AND
 *      `roleB` (`organizations: [orgB]`, `agent_orchestrator.*`). Verifies cross-role
 *      feature/org split enforcement (`orgA` -> 403, `orgB` -> 201).
 *   3. `emptyScopeUser`: holds `emptyRole` (`organizations: []`) -> 403 on all writes.
 * - Also verifies `superadmin` under `om_selected_org=__all__` retains `GET /processes/:id`
 *   detail access across organizations in the tenant.
 */

export const integrationMeta = { dependsOnModules: ['workflows'] }

const EVAL_ASSERTIONS_PATH = '/api/agent_orchestrator/eval-assertions'
const EVAL_CASES_PATH = '/api/agent_orchestrator/eval-cases'
const PROCESSES_PATH = '/api/agent_orchestrator/processes'
const SINGLE_AGENT = { agentId: 'deals.health_check', onResult: { alwaysAsk: true as const } }

test('TC-AGENT-AUTHORIZED-ORG-SCOPE: eval and process routes enforce authorized org scope without home-org fallback', async ({
  request,
}) => {
  const stamp = randomUUID().slice(0, 8)
  const password = `QaAgentOrgScope1!${stamp}`

  const createdAssertionIds: Array<{ id: string; orgId: string }> = []
  const createdCaseIds: string[] = []
  const createdProcessIds: Array<{ id: string; orgId: string }> = []

  await withCredentialIsolatedRequest(async (provisioning) => {
    const superadmin = await getAuthToken(provisioning, 'superadmin')
    const { tenantId } = getTokenContext(superadmin)

    let orgA: string | null = null
    let orgB: string | null = null
    let roleA: string | null = null
    let roleB: string | null = null
    let emptyRole: string | null = null
    let orgBOnlyUserId: string | null = null
    let splitRoleUserId: string | null = null
    let emptyScopeUserId: string | null = null

    try {
      orgA = await createOrganizationFixture(provisioning, superadmin, {
        name: `QA Agent Scope Home A ${stamp}`,
        tenantId,
      })
      orgB = await createOrganizationFixture(provisioning, superadmin, {
        name: `QA Agent Scope Authz B ${stamp}`,
        tenantId,
      })

      roleA = await createRoleFixture(provisioning, superadmin, {
        name: `qa-agent-scope-home-a-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(provisioning, superadmin, {
        roleId: roleA,
        features: ['customers.people.view'],
        organizations: [orgA],
      })

      roleB = await createRoleFixture(provisioning, superadmin, {
        name: `qa-agent-scope-authz-b-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(provisioning, superadmin, {
        roleId: roleB,
        features: [
          'agent_orchestrator.eval.manage',
          'agent_orchestrator.processes.view',
          'agent_orchestrator.processes.manage',
          'agent_orchestrator.processes.run',
          'agent_orchestrator.agents.view',
        ],
        organizations: [orgB],
      })

      emptyRole = await createRoleFixture(provisioning, superadmin, {
        name: `qa-agent-scope-empty-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(provisioning, superadmin, {
        roleId: emptyRole,
        features: [
          'agent_orchestrator.eval.manage',
          'agent_orchestrator.processes.view',
          'agent_orchestrator.processes.manage',
        ],
        organizations: [],
      })

      const orgBOnlyEmail = `qa-agent-orgb-only-${stamp}@acme.com`
      orgBOnlyUserId = await createUserFixture(provisioning, superadmin, {
        email: orgBOnlyEmail,
        password,
        organizationId: orgA,
        roles: [roleB],
        name: `QA Agent OrgB Only ${stamp}`,
      })

      const splitRoleEmail = `qa-agent-split-role-${stamp}@acme.com`
      splitRoleUserId = await createUserFixture(provisioning, superadmin, {
        email: splitRoleEmail,
        password,
        organizationId: orgA,
        roles: [roleA, roleB],
        name: `QA Agent Split Role ${stamp}`,
      })

      const emptyEmail = `qa-agent-empty-scope-${stamp}@acme.com`
      emptyScopeUserId = await createUserFixture(provisioning, superadmin, {
        email: emptyEmail,
        password,
        organizationId: orgA,
        roles: [emptyRole],
        name: `QA Agent Empty Scope ${stamp}`,
      })

      const orgBOnlyToken = await withCredentialIsolatedRequest((isolated) =>
        getAuthToken(isolated, orgBOnlyEmail, password),
      )
      const splitRoleToken = await withCredentialIsolatedRequest((isolated) =>
        getAuthToken(isolated, splitRoleEmail, password),
      )
      const emptyToken = await withCredentialIsolatedRequest((isolated) =>
        getAuthToken(isolated, emptyEmail, password),
      )

      expect(getTokenContext(orgBOnlyToken).organizationId, 'orgBOnly caller home auth.orgId must be orgA').toBe(orgA)
      expect(getTokenContext(splitRoleToken).organizationId, 'splitRole caller home auth.orgId must be orgA').toBe(orgA)

      const orgAHeaders = { Cookie: `om_selected_org=${orgA}` }
      const orgBHeaders = { Cookie: `om_selected_org=${orgB}` }
      const allOrgsHeaders = { Cookie: 'om_selected_org=__all__' }
      const staleOrgHeaders = { Cookie: `om_selected_org=${randomUUID()}` }

      // Seed a baseline process in orgA as superadmin to verify orgA isolation.
      const seedOrgAProcessRes = await apiRequest(request, 'POST', PROCESSES_PATH, {
        token: superadmin,
        headers: orgAHeaders,
        data: {
          name: `Org A Confidential Process ${stamp}`,
          workflowMode: 'single_agent',
          singleAgent: SINGLE_AGENT,
          triggers: [{ kind: 'manual' }],
          enabled: true,
        },
      })
      expect(seedOrgAProcessRes.status(), await seedOrgAProcessRes.text()).toBe(201)
      const orgAProcessId = expectId(
        (await readJsonSafe<{ id?: string }>(seedOrgAProcessRes))?.id,
        'orgA seeded process id',
      )
      createdProcessIds.push({ id: orgAProcessId, orgId: orgA })

      // 1. orgBOnlyUser under __all__ passes dispatcher in orgB and hits route write-scope checks -> 400 organization_scope_required.
      const assertionKeyAll = `tc_scope_all_${stamp}`
      const assertionAllRes = await apiRequest(request, 'POST', EVAL_ASSERTIONS_PATH, {
        token: orgBOnlyToken,
        headers: allOrgsHeaders,
        data: {
          key: assertionKeyAll,
          scorerKey: 'output_present',
          title: 'Blocked under __all__',
          appliesTo: '*',
          type: 'deterministic',
          severity: 'warn',
        },
      })
      expect(assertionAllRes.status(), 'eval-assertions POST under __all__ must fail closed with 400').toBe(400)
      expect(await readJsonSafe(assertionAllRes)).toMatchObject({ code: 'organization_scope_required' })

      const assertionOrgARes = await apiRequest(request, 'POST', EVAL_ASSERTIONS_PATH, {
        token: orgBOnlyToken,
        headers: orgAHeaders,
        data: {
          key: assertionKeyAll,
          scorerKey: 'output_present',
          title: 'Blocked under unauthorized home orgA',
          appliesTo: '*',
          type: 'deterministic',
          severity: 'warn',
        },
      })
      expect(assertionOrgARes.status()).toBe(422)
      expect(await readJsonSafe(assertionOrgARes)).toMatchObject({ code: 'organization_selection_invalid' })

      const assertionStaleRes = await apiRequest(request, 'POST', EVAL_ASSERTIONS_PATH, {
        token: orgBOnlyToken,
        headers: staleOrgHeaders,
        data: {
          key: assertionKeyAll,
          scorerKey: 'output_present',
          title: 'Blocked under stale org',
          appliesTo: '*',
          type: 'deterministic',
          severity: 'warn',
        },
      })
      expect(assertionStaleRes.status()).toBe(422)
      expect(await readJsonSafe(assertionStaleRes)).toMatchObject({ code: 'organization_selection_invalid' })

      // Confirm zero eval assertions were written into home orgA.
      const orgAAssertionsAfterReject = await apiRequest(request, 'GET', EVAL_ASSERTIONS_PATH, {
        token: superadmin,
        headers: orgAHeaders,
      })
      expect(orgAAssertionsAfterReject.status()).toBe(200)
      const orgAAssertionItems =
        (await readJsonSafe<{ items?: Array<{ key?: string }> }>(orgAAssertionsAfterReject))?.items ?? []
      expect(orgAAssertionItems.some((item) => item.key === assertionKeyAll)).toBe(false)

      // Authorized orgB create succeeds and lands strictly in orgB.
      const assertionKeyB = `tc_scope_b_${stamp}`
      const createdAssertionRes = await apiRequest(request, 'POST', EVAL_ASSERTIONS_PATH, {
        token: orgBOnlyToken,
        headers: orgBHeaders,
        data: {
          key: assertionKeyB,
          scorerKey: 'output_present',
          title: `Authorized Org B Assertion ${stamp}`,
          appliesTo: '*',
          type: 'deterministic',
          severity: 'warn',
        },
      })
      expect(createdAssertionRes.status(), await createdAssertionRes.text()).toBe(201)
      const createdAssertionId = expectId(
        (await readJsonSafe<{ id?: string }>(createdAssertionRes))?.id,
        'orgB assertion id',
      )
      createdAssertionIds.push({ id: createdAssertionId, orgId: orgB })

      const orgBAssertions = await apiRequest(
        request,
        'GET',
        `${EVAL_ASSERTIONS_PATH}?id=${encodeURIComponent(createdAssertionId)}`,
        {
          token: superadmin,
          headers: orgBHeaders,
        },
      )
      expect(orgBAssertions.status()).toBe(200)
      const orgBAssertionBody =
        await readJsonSafe<{ items?: Array<{ id?: string; organization_id?: string }> }>(orgBAssertions)
      expect(orgBAssertionBody?.items).toHaveLength(1)
      expect(orgBAssertionBody?.items?.[0]?.organization_id).toBe(orgB)

      // 2. POST /eval-cases under __all__ -> 400 organization_scope_required; orgA & stale -> 422 organization_selection_invalid; orgB -> 201.
      const caseNameBlocked = `Blocked Case ${stamp}`
      const caseAllRes = await apiRequest(request, 'POST', EVAL_CASES_PATH, {
        token: orgBOnlyToken,
        headers: allOrgsHeaders,
        data: {
          agentDefinitionId: 'deals.health_check',
          name: caseNameBlocked,
          input: { dealId: `blocked-${stamp}` },
        },
      })
      expect(caseAllRes.status(), 'eval-cases POST under __all__ must fail closed with 400').toBe(400)
      expect(await readJsonSafe(caseAllRes)).toMatchObject({ code: 'organization_scope_required' })

      const caseOrgARes = await apiRequest(request, 'POST', EVAL_CASES_PATH, {
        token: orgBOnlyToken,
        headers: orgAHeaders,
        data: {
          agentDefinitionId: 'deals.health_check',
          name: caseNameBlocked,
          input: { dealId: `blocked-${stamp}` },
        },
      })
      expect(caseOrgARes.status()).toBe(422)
      expect(await readJsonSafe(caseOrgARes)).toMatchObject({ code: 'organization_selection_invalid' })

      const caseStaleRes = await apiRequest(request, 'POST', EVAL_CASES_PATH, {
        token: orgBOnlyToken,
        headers: staleOrgHeaders,
        data: {
          agentDefinitionId: 'deals.health_check',
          name: caseNameBlocked,
          input: { dealId: `blocked-${stamp}` },
        },
      })
      expect(caseStaleRes.status()).toBe(422)
      expect(await readJsonSafe(caseStaleRes)).toMatchObject({ code: 'organization_selection_invalid' })

      const orgACasesAfterReject = await apiRequest(request, 'GET', EVAL_CASES_PATH, {
        token: superadmin,
        headers: orgAHeaders,
      })
      expect(orgACasesAfterReject.status()).toBe(200)
      const orgACaseItems = (await readJsonSafe<{ items?: Array<{ name?: string }> }>(orgACasesAfterReject))?.items ?? []
      expect(orgACaseItems.some((item) => item.name === caseNameBlocked)).toBe(false)

      const caseNameB = `Authorized Org B Case ${stamp}`
      const createdCaseRes = await apiRequest(request, 'POST', EVAL_CASES_PATH, {
        token: orgBOnlyToken,
        headers: orgBHeaders,
        data: {
          agentDefinitionId: 'deals.health_check',
          name: caseNameB,
          input: { dealId: `org-b-${stamp}` },
        },
      })
      expect(createdCaseRes.status(), await createdCaseRes.text()).toBe(201)
      const createdCaseId = expectId((await readJsonSafe<{ id?: string }>(createdCaseRes))?.id, 'orgB eval case id')
      createdCaseIds.push(createdCaseId)

      const caseDetailInOrgA = await apiRequest(request, 'GET', `${EVAL_CASES_PATH}/${encodeURIComponent(createdCaseId)}`, {
        token: superadmin,
        headers: orgAHeaders,
      })
      expect(caseDetailInOrgA.status(), 'orgB eval case must not exist in orgA').toBe(404)

      const caseDetailInOrgB = await apiRequest(request, 'GET', `${EVAL_CASES_PATH}/${encodeURIComponent(createdCaseId)}`, {
        token: orgBOnlyToken,
        headers: orgBHeaders,
      })
      expect(caseDetailInOrgB.status()).toBe(200)

      // 3. POST /processes under __all__ -> 400 organization_scope_required; orgA & stale -> 422 organization_selection_invalid; orgB -> 201.
      const blockedProcessName = `Blocked Process ${stamp}`
      const processAllRes = await apiRequest(request, 'POST', PROCESSES_PATH, {
        token: orgBOnlyToken,
        headers: allOrgsHeaders,
        data: {
          name: blockedProcessName,
          workflowMode: 'single_agent',
          singleAgent: SINGLE_AGENT,
          triggers: [{ kind: 'manual' }],
          enabled: true,
        },
      })
      expect(processAllRes.status(), 'processes POST under __all__ must fail closed with 400').toBe(400)
      expect(await readJsonSafe(processAllRes)).toMatchObject({ code: 'organization_scope_required' })

      const processOrgARes = await apiRequest(request, 'POST', PROCESSES_PATH, {
        token: orgBOnlyToken,
        headers: orgAHeaders,
        data: {
          name: blockedProcessName,
          workflowMode: 'single_agent',
          singleAgent: SINGLE_AGENT,
          triggers: [{ kind: 'manual' }],
          enabled: true,
        },
      })
      expect(processOrgARes.status()).toBe(422)
      expect(await readJsonSafe(processOrgARes)).toMatchObject({ code: 'organization_selection_invalid' })

      const processStaleRes = await apiRequest(request, 'POST', PROCESSES_PATH, {
        token: orgBOnlyToken,
        headers: staleOrgHeaders,
        data: {
          name: blockedProcessName,
          workflowMode: 'single_agent',
          singleAgent: SINGLE_AGENT,
          triggers: [{ kind: 'manual' }],
          enabled: true,
        },
      })
      expect(processStaleRes.status()).toBe(422)
      expect(await readJsonSafe(processStaleRes)).toMatchObject({ code: 'organization_selection_invalid' })

      const orgAProcessesAfterReject = await apiRequest(request, 'GET', PROCESSES_PATH, {
        token: superadmin,
        headers: orgAHeaders,
      })
      expect(orgAProcessesAfterReject.status()).toBe(200)
      const orgAProcessItems =
        (await readJsonSafe<{ items?: Array<{ name?: string }> }>(orgAProcessesAfterReject))?.items ?? []
      expect(orgAProcessItems.some((item) => item.name === blockedProcessName)).toBe(false)

      const orgBProcessName = `Authorized Org B Process ${stamp}`
      const createdProcessRes = await apiRequest(request, 'POST', PROCESSES_PATH, {
        token: orgBOnlyToken,
        headers: orgBHeaders,
        data: {
          name: orgBProcessName,
          workflowMode: 'single_agent',
          singleAgent: SINGLE_AGENT,
          triggers: [{ kind: 'manual' }],
          enabled: true,
        },
      })
      expect(createdProcessRes.status(), await createdProcessRes.text()).toBe(201)
      const createdProcessId = expectId(
        (await readJsonSafe<{ id?: string }>(createdProcessRes))?.id,
        'orgB process id',
      )
      createdProcessIds.push({ id: createdProcessId, orgId: orgB })

      // 4. GET /processes under __all__ for orgBOnlyUser returns ONLY orgB processes (never orgA) with valid afterList facts.
      const listAllRes = await apiRequest(request, 'GET', PROCESSES_PATH, {
        token: orgBOnlyToken,
        headers: allOrgsHeaders,
      })
      expect(listAllRes.status(), await listAllRes.text()).toBe(200)
      const listAllBody = await readJsonSafe<{
        items?: Array<{ id?: string; organization_id?: string; workflow_mode?: string; single_agent?: { agentId?: string } | null }>
      }>(listAllRes)
      const listedIds = (listAllBody?.items ?? []).map((item) => item.id)
      expect(listedIds).toContain(createdProcessId)
      expect(listedIds).not.toContain(orgAProcessId)
      const listedOrgBItem = (listAllBody?.items ?? []).find((item) => item.id === createdProcessId)
      expect(listedOrgBItem?.organization_id).toBe(orgB)
      expect(listedOrgBItem?.workflow_mode).toBe('single_agent')
      expect(listedOrgBItem?.single_agent?.agentId).toBe(SINGLE_AGENT.agentId)

      // 5. GET /processes/:orgAProcessId fails closed for non-superadmin under __all__ (400) and orgB (404),
      //    while superadmin under __all__ retains tenant-wide detail access (200).
      const detailUnderAll = await apiRequest(request, 'GET', `${PROCESSES_PATH}/${encodeURIComponent(orgAProcessId)}`, {
        token: orgBOnlyToken,
        headers: allOrgsHeaders,
      })
      expect(detailUnderAll.status()).toBe(400)
      expect(await readJsonSafe(detailUnderAll)).toMatchObject({ code: 'organization_scope_required' })

      const detailUnderOrgB = await apiRequest(request, 'GET', `${PROCESSES_PATH}/${encodeURIComponent(orgAProcessId)}`, {
        token: orgBOnlyToken,
        headers: orgBHeaders,
      })
      expect(detailUnderOrgB.status()).toBe(404)

      const superadminDetailUnderAll = await apiRequest(
        request,
        'GET',
        `${PROCESSES_PATH}/${encodeURIComponent(orgAProcessId)}`,
        {
          token: superadmin,
          headers: allOrgsHeaders,
        },
      )
      expect(superadminDetailUnderAll.status(), await superadminDetailUnderAll.text()).toBe(200)

      // 6. splitRoleUser (roleA on orgA + roleB on orgB): blocked on orgA (403), succeeds on orgB (201).
      const splitOrgARes = await apiRequest(request, 'POST', EVAL_ASSERTIONS_PATH, {
        token: splitRoleToken,
        headers: orgAHeaders,
        data: {
          key: `tc_split_a_${stamp}`,
          scorerKey: 'output_present',
          title: 'Split role blocked in orgA',
          appliesTo: '*',
          type: 'deterministic',
          severity: 'warn',
        },
      })
      expect(splitOrgARes.status()).toBe(403)

      const splitOrgBRes = await apiRequest(request, 'POST', EVAL_ASSERTIONS_PATH, {
        token: splitRoleToken,
        headers: orgBHeaders,
        data: {
          key: `tc_split_b_${stamp}`,
          scorerKey: 'output_present',
          title: 'Split role allowed in orgB',
          appliesTo: '*',
          type: 'deterministic',
          severity: 'warn',
        },
      })
      expect(splitOrgBRes.status(), await splitOrgBRes.text()).toBe(201)
      const splitAssertionId = expectId((await readJsonSafe<{ id?: string }>(splitOrgBRes))?.id, 'split orgB assertion id')
      createdAssertionIds.push({ id: splitAssertionId, orgId: orgB })

      // 7. Explicitly empty organization scope (organizations: []) fails closed with 403 on all three routes
      //    using an isolated request context so no cookie jar state leaks across actors.
      await withCredentialIsolatedRequest(async (emptyRequest) => {
        const emptyAssertionRes = await apiRequest(emptyRequest, 'POST', EVAL_ASSERTIONS_PATH, {
          token: emptyToken,
          data: {
            key: `tc_empty_${stamp}`,
            scorerKey: 'output_present',
            title: 'Empty Scope Assertion',
            appliesTo: '*',
            type: 'deterministic',
            severity: 'warn',
          },
        })
        expect(emptyAssertionRes.status()).toBe(403)

        const emptyCaseRes = await apiRequest(emptyRequest, 'POST', EVAL_CASES_PATH, {
          token: emptyToken,
          data: {
            agentDefinitionId: 'deals.health_check',
            name: `Empty Scope Case ${stamp}`,
            input: {},
          },
        })
        expect(emptyCaseRes.status()).toBe(403)

        const emptyProcessRes = await apiRequest(emptyRequest, 'POST', PROCESSES_PATH, {
          token: emptyToken,
          data: {
            name: `Empty Scope Process ${stamp}`,
            workflowMode: 'single_agent',
            singleAgent: SINGLE_AGENT,
            triggers: [{ kind: 'manual' }],
            enabled: true,
          },
        })
        expect(emptyProcessRes.status()).toBe(403)
      })
    } finally {
      if (createdCaseIds.length > 0) {
        await deleteAgentEvalCasesByIds(createdCaseIds).catch(() => undefined)
      }
      for (const entry of createdAssertionIds) {
        await apiRequest(request, 'DELETE', `${EVAL_ASSERTIONS_PATH}?id=${encodeURIComponent(entry.id)}`, {
          token: superadmin,
          headers: { Cookie: `om_selected_org=${entry.orgId}` },
        }).catch(() => undefined)
      }
      for (const entry of createdProcessIds) {
        await apiRequest(request, 'DELETE', `${PROCESSES_PATH}?id=${encodeURIComponent(entry.id)}`, {
          token: superadmin,
          headers: { Cookie: `om_selected_org=${entry.orgId}` },
        }).catch(() => undefined)
      }
      await deleteUserIfExists(provisioning, superadmin, orgBOnlyUserId)
      await deleteUserIfExists(provisioning, superadmin, splitRoleUserId)
      await deleteUserIfExists(provisioning, superadmin, emptyScopeUserId)
      await deleteRoleIfExists(provisioning, superadmin, roleA)
      await deleteRoleIfExists(provisioning, superadmin, roleB)
      await deleteRoleIfExists(provisioning, superadmin, emptyRole)
      await deleteOrganizationIfExists(provisioning, superadmin, orgB)
      await deleteOrganizationIfExists(provisioning, superadmin, orgA)
    }
  })
})
