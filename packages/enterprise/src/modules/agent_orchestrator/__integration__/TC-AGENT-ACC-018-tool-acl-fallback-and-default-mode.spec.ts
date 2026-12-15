import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { FIXTURE_PASSWORD, uniqueStamp } from './helpers/agentAccessFixtures'
import { deleteAgentPrincipalRows, insertAgentPrincipalRow } from './helpers/agentIdentityFixtures'
import { deleteAgentRunsWithTraceByIds, insertAgentRunFixtures } from './helpers/agentPerfFixtures'

/**
 * TC-AGENT-ACC-018: persisted RunManifestCard tool-ACL fallback badges and
 * AgentAccessSection default `intersect` mode display (PR #12234).
 *
 * No model call is needed:
 * - Trace inspector rendering of `om.tool_acl` is exercised against persisted
 *   `agent_runs` + `run.manifest` `agent_spans` rows seeded via `dbFixtures`
 *   (same precedent as TC-AGENT-ACC-012 / TC-AGENT-ACC-016) for:
 *     1) `no_principal` caller fallback in English and Polish,
 *     2) generic caller fallback without `no_principal`,
 *     3) active `intersect` mode with a principal-denied tool.
 * - Agent Access default `intersect` rendering is verified on `deals.health_check`
 *   (which declares no explicit `principal.toolAcl`) with a provisioned principal
 *   row created via auth API + `insertAgentPrincipalRow` when absent.
 *
 * Self-contained: every run, span, principal, user, and role created by this
 * spec is removed in `finally`.
 */

const AGENT_ID = 'deals.health_check'
const DENIED_TOOL_NAME = 'customers.delete_deal'

const integrationDirectory = path.dirname(fileURLToPath(import.meta.url))
const englishMessages = JSON.parse(
  readFileSync(path.join(integrationDirectory, '../i18n/en.json'), 'utf8'),
) as Record<string, string>
const polishMessages = JSON.parse(
  readFileSync(path.join(integrationDirectory, '../i18n/pl.json'), 'utf8'),
) as Record<string, string>

function messageFor(dict: Record<string, string>, localeName: string, key: string): string {
  const value = dict[key]
  if (!value) throw new Error(`[internal] ${localeName}.json is missing "${key}"`)
  return value
}

function formatMessage(template: string, params: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(params[key] ?? ''))
}

async function insertRunManifestSpan(input: {
  tenantId: string
  organizationId: string
  agentRunId: string
  toolAcl: {
    mode: 'intersect' | 'caller'
    effective_mode?: 'intersect' | 'caller'
    fallback_reason?: string
    denied_by_principal: string[]
    denied_count: number
  }
  createdAt: Date
}): Promise<string> {
  const id = randomUUID()
  const attributes = {
    'om.manifest.version': 1,
    'om.runtime': 'native',
    'om.agent.id': AGENT_ID,
    'om.agent.source': 'code',
    'om.tool_acl': input.toolAcl,
  }
  await withClient(async (client) => {
    await client.query(
      `insert into agent_spans (
         id, tenant_id, organization_id, agent_run_id, external_span_id, sequence,
         name, kind, started_at, ended_at, duration_ms, status, attributes, created_at
       ) values ($1, $2, $3, $4, $5, 0, 'run.manifest', 'system', $6, $6, 0, 'ok', $7::jsonb, $6)`,
      [
        id,
        input.tenantId,
        input.organizationId,
        input.agentRunId,
        `manifest-${id}`,
        input.createdAt,
        JSON.stringify(attributes),
      ],
    )
  })
  return id
}

async function findLivePrincipalId(
  tenantId: string,
  organizationId: string,
  agentId: string,
): Promise<string | null> {
  return withClient(async (client) => {
    const result = await client.query<{ id: string }>(
      `select id from agent_principals
        where tenant_id = $1 and organization_id = $2 and agent_definition_id = $3 and deleted_at is null
        limit 1`,
      [tenantId, organizationId, agentId],
    )
    return result.rows[0]?.id ?? null
  })
}

type AgentDetailResponse = {
  id?: string
  principal?: {
    provisioned?: boolean
    enabled?: boolean
    toolAcl?: string
  } | null
}

test.describe('TC-AGENT-ACC-018: tool ACL fallback badges and default intersect display', () => {
  test('RunManifestCard renders caller-fallback badges (en/pl) and intersect denied tools on persisted runs', async ({
    page,
    request,
  }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenScope(adminToken)
    const runIds: string[] = []
    try {
      const now = new Date()
      const [noPrincipalRunId, genericFallbackRunId, intersectDeniedRunId] = await insertAgentRunFixtures([
        { tenantId, organizationId, agentId: AGENT_ID, status: 'ok', createdAt: now, completedAt: now },
        { tenantId, organizationId, agentId: AGENT_ID, status: 'ok', createdAt: now, completedAt: now },
        { tenantId, organizationId, agentId: AGENT_ID, status: 'ok', createdAt: now, completedAt: now },
      ])
      runIds.push(noPrincipalRunId, genericFallbackRunId, intersectDeniedRunId)

      await Promise.all([
        insertRunManifestSpan({
          tenantId,
          organizationId,
          agentRunId: noPrincipalRunId,
          toolAcl: {
            mode: 'intersect',
            effective_mode: 'caller',
            fallback_reason: 'no_principal',
            denied_by_principal: [],
            denied_count: 0,
          },
          createdAt: now,
        }),
        insertRunManifestSpan({
          tenantId,
          organizationId,
          agentRunId: genericFallbackRunId,
          toolAcl: {
            mode: 'intersect',
            effective_mode: 'caller',
            denied_by_principal: [],
            denied_count: 0,
          },
          createdAt: now,
        }),
        insertRunManifestSpan({
          tenantId,
          organizationId,
          agentRunId: intersectDeniedRunId,
          toolAcl: {
            mode: 'intersect',
            effective_mode: 'intersect',
            denied_by_principal: [DENIED_TOOL_NAME],
            denied_count: 1,
          },
          createdAt: now,
        }),
      ])

      const enNoPrincipalBadge = messageFor(
        englishMessages,
        'en',
        'agent_orchestrator.traces.detail.manifest.toolAclFallbackNoPrincipal',
      )
      const plNoPrincipalBadge = messageFor(
        polishMessages,
        'pl',
        'agent_orchestrator.traces.detail.manifest.toolAclFallbackNoPrincipal',
      )
      const enGenericFallbackBadge = messageFor(
        englishMessages,
        'en',
        'agent_orchestrator.traces.detail.manifest.toolAclFallback',
      )
      const enDeniedBadge = formatMessage(
        messageFor(englishMessages, 'en', 'agent_orchestrator.traces.detail.manifest.toolAclDenied'),
        { count: 1 },
      )

      await login(page, 'admin')
      const baseOrigin = new URL('/', page.url()).toString()
      await page.context().addCookies([{ name: 'locale', value: 'en', url: baseOrigin }])

      // 1. no_principal fallback in English
      await page.goto(`/backend/traces/${noPrincipalRunId}`, { waitUntil: 'domcontentloaded' })
      const toolAclRow = page.getByTestId('run-manifest-tool-acl')
      await expect(toolAclRow).toBeVisible({ timeout: 15_000 })
      await expect(toolAclRow).toContainText('intersect → caller')
      await expect(toolAclRow).toContainText(enNoPrincipalBadge)

      // 2. no_principal fallback in Polish
      await page.context().addCookies([{ name: 'locale', value: 'pl', url: baseOrigin }])
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(toolAclRow).toBeVisible({ timeout: 15_000 })
      await expect(toolAclRow).toContainText('intersect → caller')
      await expect(toolAclRow).toContainText(plNoPrincipalBadge)

      // 3. Generic fallback (without no_principal) in English
      await page.context().addCookies([{ name: 'locale', value: 'en', url: baseOrigin }])
      await page.goto(`/backend/traces/${genericFallbackRunId}`, { waitUntil: 'domcontentloaded' })
      await expect(toolAclRow).toBeVisible({ timeout: 15_000 })
      await expect(toolAclRow).toContainText('intersect → caller')
      await expect(toolAclRow).toContainText(enGenericFallbackBadge)
      await expect(toolAclRow).not.toContainText(enNoPrincipalBadge)

      // 4. Normal intersect run with denied tool
      await page.goto(`/backend/traces/${intersectDeniedRunId}`, { waitUntil: 'domcontentloaded' })
      await expect(toolAclRow).toBeVisible({ timeout: 15_000 })
      await expect(toolAclRow).toContainText('intersect')
      await expect(toolAclRow).not.toContainText('→')
      await expect(toolAclRow).toContainText(enDeniedBadge)
      await expect(toolAclRow).toContainText(DENIED_TOOL_NAME)
    } finally {
      await deleteAgentRunsWithTraceByIds(runIds).catch(() => undefined)
    }
  })

  test('AgentAccessSection displays default intersect tool-access mode for a provisioned principal', async ({
    page,
    request,
  }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenScope(adminToken)

    let createdRoleId: string | null = null
    let createdUserId: string | null = null
    let createdPrincipalId: string | null = null
    try {
      const existingPrincipalId = await findLivePrincipalId(tenantId, organizationId, AGENT_ID)
      if (!existingPrincipalId) {
        const stamp = uniqueStamp()
        createdRoleId = await createRoleFixture(request, adminToken, { name: `IT agent default acl ${stamp}` })
        await setRoleAclFeatures(request, adminToken, {
          roleId: createdRoleId,
          features: ['customers.deals.view'],
          organizations: null,
        })
        createdUserId = await createUserFixture(request, adminToken, {
          email: `it-agent-default-acl-${stamp}@example.com`,
          password: FIXTURE_PASSWORD,
          organizationId,
          roles: [createdRoleId],
        })
        createdPrincipalId = await insertAgentPrincipalRow({
          tenantId,
          organizationId,
          userId: createdUserId,
          roleId: createdRoleId,
          agentDefinitionId: AGENT_ID,
          credentialMode: 'internal',
        })
      }

      const detailRes = await apiRequest(
        request,
        'GET',
        `/api/agent_orchestrator/agents/${encodeURIComponent(AGENT_ID)}`,
        { token: adminToken },
      )
      expect(detailRes.status(), await detailRes.text()).toBe(200)
      const detail = await readJsonSafe<AgentDetailResponse>(detailRes)
      expect(detail?.principal?.provisioned).toBe(true)
      expect(detail?.principal?.toolAcl).toBe('intersect')

      const accessTitle = messageFor(englishMessages, 'en', 'agent_orchestrator.agentDetail.access.title')
      const configTabLabel = messageFor(englishMessages, 'en', 'agent_orchestrator.agentDetail.tabs.configuration')
      const toolAclLabel = messageFor(englishMessages, 'en', 'agent_orchestrator.agentDetail.access.toolAcl')
      const intersectModeLabel = messageFor(
        englishMessages,
        'en',
        'agent_orchestrator.agentDetail.access.toolAclMode.intersect',
      )
      const callerModeLabel = messageFor(
        englishMessages,
        'en',
        'agent_orchestrator.agentDetail.access.toolAclMode.caller',
      )

      await login(page, 'admin')
      const baseOrigin = new URL('/', page.url()).toString()
      await page.context().addCookies([{ name: 'locale', value: 'en', url: baseOrigin }])

      await page.goto(`/backend/agents/${encodeURIComponent(AGENT_ID)}`, { waitUntil: 'domcontentloaded' })
      const configTab = page.getByRole('tab', { name: configTabLabel, exact: true })
      await expect(configTab).toBeVisible({ timeout: 15_000 })
      await configTab.click()

      const accessSection = page.locator(`section[aria-label="${accessTitle}"]`)
      await expect(accessSection).toBeVisible({ timeout: 15_000 })
      await expect(accessSection).toContainText(toolAclLabel)
      await expect(accessSection).toContainText(intersectModeLabel)
      await expect(accessSection).not.toContainText(callerModeLabel)
    } finally {
      if (createdPrincipalId) await deleteAgentPrincipalRows([createdPrincipalId]).catch(() => undefined)
      await deleteUserIfExists(request, adminToken, createdUserId).catch(() => undefined)
      await deleteRoleIfExists(request, adminToken, createdRoleId).catch(() => undefined)
    }
  })
})
