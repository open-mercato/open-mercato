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
 * without falling back to the caller's raw home `auth.orgId` (GHSA-gc7f-6wj9-chc2).
 *
 * Setup:
 * - Creates two sibling organizations in the same tenant: `orgA` (caller home org)
 *   and `orgB` (separate authorized org).
 * - Creates a non-superadmin user whose home organization is `orgA`, with:
 *   - Role A scoped strictly to `orgA` with an unrelated non-agent feature (`customers.people.view`),
 *   - Role B scoped strictly to `orgB` with `agent_orchestrator.eval.manage`,
 *     `agent_orchestrator.processes.view`, `agent_orchestrator.processes.manage`,
 *     `agent_orchestrator.processes.run`, and `agent_orchestrator.agents.view`.
 * - Creates a second user with an explicitly empty organization scope (`organizations: []`).
 *
 * Verifies:
 * 1. Under `om_selected_org=__all__` (or no cookie), POST to `eval-assertions`,
 *    `eval-cases`, and `processes` fails closed (400/403) and NEVER writes into home `orgA`.
 * 2. Under `om_selected_org=${orgA}` (unauthorized home org), POST fails closed (403).
 * 3. Under `om_selected_org=${unknownOrgId}` (stale/non-existent org), POST fails closed (403/422).
 * 4. Under `om_selected_org=${orgB}` (authorized org), POST succeeds (201), records land
 *    strictly in `orgB`, and are invisible when querying `orgA` as superadmin.
 * 5. `GET /processes` under `om_selected_org=__all__` lists only `orgB` records with
 *    authorized projections and never leaks `orgA` records.
 * 6. `GET /processes/:id` under `om_selected_org=__all__` or `orgB` never exposes an `orgA` record.
 * 7. An actor with explicitly empty organization scope (`organizations: []`) receives 403
 *    on `eval-assertions`, `eval-cases`, and `processes`.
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
    let scopedUserId: string | null = null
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

      const scopedEmail = `qa-agent-scope-${stamp}@acme.com`
      scopedUserId = await createUserFixture(provisioning, superadmin, {
        email: scopedEmail,
        password,
        organizationId: orgA,
        roles: [roleA, roleB],
        name: `QA Agent Scope ${stamp}`,
      })

      const emptyEmail = `qa-agent-empty-scope-${stamp}@acme.com`
      emptyScopeUserId = await createUserFixture(provisioning, superadmin, {
        email: emptyEmail,
        password,
        organizationId: orgA,
        roles: [emptyRole],
        name: `QA Agent Empty Scope ${stamp}`,
      })

      const scopedToken = await withCredentialIsolatedRequest((isolated) =>
        getAuthToken(isolated, scopedEmail, password),
      )
      const emptyToken = await withCredentialIsolatedRequest((isolated) =>
        getAuthToken(isolated, emptyEmail, password),
      )

      const scopedClaims = getTokenContext(scopedToken)
      expect(scopedClaims.organizationId, 'caller home auth.orgId must be orgA').toBe(orgA)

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

      // 1. POST /eval-assertions fails closed under __all__, orgA, stale org, and succeeds in orgB.
      const assertionKeyAll = `tc_scope_all_${stamp}`
      for (const [label, headers, expectedStatuses] of [
        ['__all__', allOrgsHeaders, [400, 403]],
        ['unauthorized home orgA', orgAHeaders, [403]],
        ['stale/non-existent org', staleOrgHeaders, [403, 422]],
      ] as const) {
        const res = await apiRequest(request, 'POST', EVAL_ASSERTIONS_PATH, {
          token: scopedToken,
          headers,
          data: {
            key: assertionKeyAll,
            scorerKey: 'output_present',
            title: `Should fail (${label})`,
            appliesTo: '*',
            type: 'deterministic',
            severity: 'warn',
          },
        })
        expect(expectedStatuses, `eval-assertions POST under ${label} must fail closed`).toContain(res.status())
      }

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
        token: scopedToken,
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

      const orgBAssertions = await apiRequest(request, 'GET', `${EVAL_ASSERTIONS_PATH}?id=${encodeURIComponent(createdAssertionId)}`, {
        token: superadmin,
        headers: orgBHeaders,
      })
      expect(orgBAssertions.status()).toBe(200)
      const orgBAssertionBody = await readJsonSafe<{ items?: Array<{ id?: string; organization_id?: string }> }>(orgBAssertions)
      expect(orgBAssertionBody?.items).toHaveLength(1)
      expect(orgBAssertionBody?.items?.[0]?.organization_id).toBe(orgB)

      // 2. POST /eval-cases fails closed under __all__, orgA, stale org, and succeeds in orgB.
      const caseNameBlocked = `Blocked Case ${stamp}`
      for (const [label, headers, expectedStatuses] of [
        ['__all__', allOrgsHeaders, [400, 403]],
        ['unauthorized home orgA', orgAHeaders, [403]],
        ['stale/non-existent org', staleOrgHeaders, [403, 422]],
      ] as const) {
        const res = await apiRequest(request, 'POST', EVAL_CASES_PATH, {
          token: scopedToken,
          headers,
          data: {
            agentDefinitionId: 'deals.health_check',
            name: caseNameBlocked,
            input: { dealId: `blocked-${stamp}` },
          },
        })
        expect(expectedStatuses, `eval-cases POST under ${label} must fail closed`).toContain(res.status())
      }

      // Confirm zero eval cases were written into home orgA.
      const orgACasesAfterReject = await apiRequest(request, 'GET', EVAL_CASES_PATH, {
        token: superadmin,
        headers: orgAHeaders,
      })
      expect(orgACasesAfterReject.status()).toBe(200)
      const orgACaseItems = (await readJsonSafe<{ items?: Array<{ name?: string }> }>(orgACasesAfterReject))?.items ?? []
      expect(orgACaseItems.some((item) => item.name === caseNameBlocked)).toBe(false)

      const caseNameB = `Authorized Org B Case ${stamp}`
      const createdCaseRes = await apiRequest(request, 'POST', EVAL_CASES_PATH, {
        token: scopedToken,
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
        token: scopedToken,
        headers: orgBHeaders,
      })
      expect(caseDetailInOrgB.status()).toBe(200)

      // 3. POST /processes fails closed under __all__, orgA, stale org, and succeeds in orgB.
      const blockedProcessName = `Blocked Process ${stamp}`
      for (const [label, headers, expectedStatuses] of [
        ['__all__', allOrgsHeaders, [400, 403]],
        ['unauthorized home orgA', orgAHeaders, [403]],
        ['stale/non-existent org', staleOrgHeaders, [403, 422]],
      ] as const) {
        const res = await apiRequest(request, 'POST', PROCESSES_PATH, {
          token: scopedToken,
          headers,
          data: {
            name: blockedProcessName,
            workflowMode: 'single_agent',
            singleAgent: SINGLE_AGENT,
            triggers: [{ kind: 'manual' }],
            enabled: true,
          },
        })
        expect(expectedStatuses, `processes POST under ${label} must fail closed`).toContain(res.status())
      }

      // Confirm zero blocked processes were written into home orgA.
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
        token: scopedToken,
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

      // 4. GET /processes under __all__ returns ONLY orgB processes (never orgA) with valid workflow facts.
      const listAllRes = await apiRequest(request, 'GET', PROCESSES_PATH, {
        token: scopedToken,
        headers: allOrgsHeaders,
      })
      expect(listAllRes.status(), await listAllRes.text()).toBe(200)
      const listAllBody = await readJsonSafe<{
        items?: Array<{ id?: string; organization_id?: string; workflow_mode?: string }>
      }>(listAllRes)
      const listedIds = (listAllBody?.items ?? []).map((item) => item.id)
      expect(listedIds).toContain(createdProcessId)
      expect(listedIds).not.toContain(orgAProcessId)
      for (const item of listAllBody?.items ?? []) {
        expect(item.organization_id).toBe(orgB)
      }

      // 5. GET /processes/:id for orgA's process fails closed under __all__ and orgB.
      const detailUnderAll = await apiRequest(request, 'GET', `${PROCESSES_PATH}/${encodeURIComponent(orgAProcessId)}`, {
        token: scopedToken,
        headers: allOrgsHeaders,
      })
      expect([400, 403, 404]).toContain(detailUnderAll.status())

      const detailUnderOrgB = await apiRequest(request, 'GET', `${PROCESSES_PATH}/${encodeURIComponent(orgAProcessId)}`, {
        token: scopedToken,
        headers: orgBHeaders,
      })
      expect(detailUnderOrgB.status()).toBe(404)

      // 6. Explicitly empty organization scope (organizations: []) fails closed with 403 on all three routes.
      const emptyAssertionRes = await apiRequest(request, 'POST', EVAL_ASSERTIONS_PATH, {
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

      const emptyCaseRes = await apiRequest(request, 'POST', EVAL_CASES_PATH, {
        token: emptyToken,
        data: {
          agentDefinitionId: 'deals.health_check',
          name: `Empty Scope Case ${stamp}`,
          input: {},
        },
      })
      expect(emptyCaseRes.status()).toBe(403)

      const emptyProcessRes = await apiRequest(request, 'POST', PROCESSES_PATH, {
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
      await deleteUserIfExists(provisioning, superadmin, scopedUserId)
      await deleteUserIfExists(provisioning, superadmin, emptyScopeUserId)
      await deleteRoleIfExists(provisioning, superadmin, roleA)
      await deleteRoleIfExists(provisioning, superadmin, roleB)
      await deleteRoleIfExists(provisioning, superadmin, emptyRole)
      await deleteOrganizationIfExists(provisioning, superadmin, orgB)
      await deleteOrganizationIfExists(provisioning, superadmin, orgA)
    }
  })
})
