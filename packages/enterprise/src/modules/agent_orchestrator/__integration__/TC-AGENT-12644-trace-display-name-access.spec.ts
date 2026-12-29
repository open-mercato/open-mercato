import { randomUUID } from 'node:crypto'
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
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { FIXTURE_PASSWORD, uniqueStamp } from './helpers/agentAccessFixtures'
import {
  deleteAgentProposalsByIds,
  deleteAgentRunsByIds,
  insertAgentProposalFixtures,
  insertAgentRunFixtures,
  stampAgentRunColumns,
} from './helpers/agentPerfFixtures'
import { RUN_ACTIONS_AGENT_ID, TRACE_VIEW_FEATURE } from './helpers/runActionFixtures'

/**
 * TC-AGENT-12644-trace-display-name-access (PR #12644).
 *
 * GET /api/agent_orchestrator/runs/:id resolves display names for the user and
 * API-key ids recorded on a run: `proposals[].dispositionByName` (the decider),
 * `review.reviewedByName` and `manifestUserNames` (invoker and principal ids).
 * Names are personal data, so the trace viewer only receives them when it may
 * list them elsewhere:
 *   - `agent_orchestrator.trace.view` alone → every name is null/absent, and the
 *     decider's name, email and the API key's name never appear in the body;
 *   - + `auth.users.list` → user names resolve, API-key labels stay hidden;
 *   - + `api_keys.view` as well → API-key labels resolve too.
 *
 * The run, its proposal (decided by an API key) and its review (by a user) are
 * seeded through dbFixtures (no public creation API without a model); users,
 * roles, the organization and the API key (by an in-organization key admin, as
 * organization-scoped keys must be) are created through the API.
 * Self-contained: every seeded row and created record is removed in `finally`.
 */

const USERS_LIST_FEATURE = 'auth.users.list'
const API_KEYS_VIEW_FEATURE = 'api_keys.view'

type RunDetailBody = {
  proposals?: Array<{ id?: string; dispositionByUserId?: string | null; dispositionByName?: string | null }>
  review?: { reviewedByUserId?: string; reviewedByName?: string | null } | null
  manifestUserNames?: Record<string, string>
}

async function readRunDetail(request: APIRequestContext, token: string, runId: string) {
  const response = await apiRequest(request, 'GET', `/api/agent_orchestrator/runs/${encodeURIComponent(runId)}`, { token })
  const text = await response.text()
  expect(response.status(), text).toBe(200)
  return { text, body: JSON.parse(text) as RunDetailBody }
}

test.describe('TC-AGENT-12644: trace viewer display names follow user and API-key list access', () => {
  test('names of the decider, reviewer and invoker are disclosed only with auth.users.list / api_keys.view', async ({
    request,
  }) => {
    test.slow()
    expect(process.env.DATABASE_URL?.trim(), 'The integration runner must provide its database').toBeTruthy()
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenScope(await getAuthToken(request, 'admin'))
    expect(tenantId).toBeTruthy()

    const stamp = uniqueStamp()
    const deciderName = `QA Decider ${stamp}`
    const deciderEmail = `qa-tc-agent-12644-decider-${stamp}@example.com`
    const apiKeyName = `qa-tc-agent-12644-key-${stamp}`
    let organizationId: string | null = null
    const roleIds: string[] = []
    const userIds: string[] = []
    let apiKeyId: string | null = null
    let keyAdminToken: string | null = null
    const runIds: string[] = []
    const proposalIds: string[] = []

    const createViewer = async (label: string, features: string[]) => {
      const roleId = await createRoleFixture(request, superadminToken, {
        name: `qa-tc-agent-12644-${label}-${stamp}`,
        tenantId,
      })
      roleIds.push(roleId)
      await setRoleAclFeatures(request, superadminToken, { roleId, features, organizations: [organizationId!] })
      const email = `qa-tc-agent-12644-${label}-${stamp}@example.com`
      const userId = await createUserFixture(request, superadminToken, {
        email,
        password: FIXTURE_PASSWORD,
        organizationId: organizationId!,
        roles: [roleId],
      })
      userIds.push(userId)
      return { userId, roleId, token: await getAuthToken(request, email, FIXTURE_PASSWORD) }
    }

    try {
      organizationId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-AGENT-12644 ${stamp}`,
        tenantId,
      })

      const traceOnly = await createViewer('trace-only', [TRACE_VIEW_FEATURE])
      const usersOnly = await createViewer('users', [TRACE_VIEW_FEATURE, USERS_LIST_FEATURE])
      const fullAccess = await createViewer('full', [TRACE_VIEW_FEATURE, USERS_LIST_FEATURE, API_KEYS_VIEW_FEATURE])

      const deciderUserId = await createUserFixture(request, superadminToken, {
        email: deciderEmail,
        password: FIXTURE_PASSWORD,
        organizationId,
        roles: [traceOnly.roleId],
        name: deciderName,
      })
      userIds.push(deciderUserId)

      const keyAdmin = await createViewer('key-admin', ['api_keys.create', 'api_keys.delete'])
      keyAdminToken = keyAdmin.token
      const keyResponse = await apiRequest(request, 'POST', '/api/api_keys/keys', {
        token: keyAdmin.token,
        data: { name: apiKeyName, organizationId, roles: [] },
      })
      const keyBody = await readJsonSafe<{ id?: string }>(keyResponse)
      expect(keyResponse.status(), JSON.stringify(keyBody)).toBe(201)
      apiKeyId = keyBody?.id ?? null
      if (!apiKeyId) throw new Error('[internal] API key fixture has no ID')

      const [runId] = await insertAgentRunFixtures([
        { tenantId, organizationId, agentId: RUN_ACTIONS_AGENT_ID, createdAt: new Date() },
      ])
      runIds.push(runId)
      await stampAgentRunColumns(runId, { invokerKind: 'user', invokerUserId: deciderUserId })
      const [proposalId] = await insertAgentProposalFixtures([
        {
          tenantId,
          organizationId,
          agentId: RUN_ACTIONS_AGENT_ID,
          runId,
          disposition: 'approved',
          createdAt: new Date(),
        },
      ])
      proposalIds.push(proposalId)
      await withClient(async (client) => {
        await client.query('update agent_proposals set disposition_by_user_id = $1 where id = $2', [apiKeyId, proposalId])
        await client.query(
          `insert into agent_run_reviews (id, tenant_id, organization_id, agent_run_id, disposition, note, reviewed_by, reviewed_at, created_at)
           values ($1, $2, $3, $4, 'acknowledged', null, $5, now(), now())`,
          [randomUUID(), tenantId, organizationId, runId, deciderUserId],
        )
      })

      const hidden = await readRunDetail(request, traceOnly.token, runId)
      expect(hidden.body.proposals?.[0]?.dispositionByUserId).toBe(apiKeyId)
      expect(hidden.body.proposals?.[0]?.dispositionByName ?? null).toBeNull()
      expect(hidden.body.review?.reviewedByUserId).toBe(deciderUserId)
      expect(hidden.body.review?.reviewedByName ?? null).toBeNull()
      expect(hidden.body.manifestUserNames ?? {}).toEqual({})
      expect(hidden.text).not.toContain(deciderName)
      expect(hidden.text).not.toContain(deciderEmail)
      expect(hidden.text).not.toContain(apiKeyName)

      const usersVisible = await readRunDetail(request, usersOnly.token, runId)
      expect(usersVisible.body.review?.reviewedByName).toBe(deciderName)
      expect(usersVisible.body.manifestUserNames).toEqual({ [deciderUserId]: deciderName })
      expect(usersVisible.body.proposals?.[0]?.dispositionByName ?? null).toBeNull()
      expect(usersVisible.text).not.toContain(apiKeyName)

      const allVisible = await readRunDetail(request, fullAccess.token, runId)
      expect(allVisible.body.review?.reviewedByName).toBe(deciderName)
      expect(allVisible.body.manifestUserNames).toEqual({ [deciderUserId]: deciderName })
      expect(allVisible.body.proposals?.[0]?.dispositionByName).toContain(apiKeyName)
    } finally {
      if (runIds.length) {
        await withClient((client) =>
          client.query('delete from agent_run_reviews where agent_run_id = any($1::uuid[])', [runIds]),
        ).catch(() => undefined)
      }
      await deleteAgentProposalsByIds(proposalIds).catch(() => undefined)
      await deleteAgentRunsByIds(runIds).catch(() => undefined)
      if (apiKeyId) {
        await apiRequest(request, 'DELETE', `/api/api_keys/keys?id=${encodeURIComponent(apiKeyId)}`, {
          token: keyAdminToken ?? superadminToken,
        }).catch(() => undefined)
      }
      for (const userId of userIds) await deleteUserIfExists(request, superadminToken, userId)
      for (const roleId of roleIds) await deleteRoleIfExists(request, superadminToken, roleId)
      await deleteOrganizationIfExists(request, superadminToken, organizationId)
    }
  })
})
