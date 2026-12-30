import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createMinimalRoleUser,
  createMultiOrgAdmin,
  type ScopedActor,
} from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { deleteAgentRunsByIds, insertAgentRunFixtures } from './helpers/agentPerfFixtures'

const TRACE_FEATURES = ['agent_orchestrator.trace.view', 'agent_orchestrator.agents.view']

type HierarchySummary = { id: string; parentRunId: string | null }
type HierarchyDetail = {
  parentRun: HierarchySummary | null
  childRuns: HierarchySummary[]
  workflowRuns: HierarchySummary[]
}
type RunList = {
  items: Array<{ id: string; parentRunId: string | null; childRunCount: number }>
}

test.describe('TC-AGENT-TRACE-HIERARCHY: live run hierarchy boundaries and navigation', () => {
  test('list and detail hierarchies follow the selected organization and exclude deleted and foreign runs', async ({ request }) => {
    let actor: ScopedActor | null = null
    const runIds: string[] = []
    try {
      actor = await createMultiOrgAdmin(request, { features: TRACE_FEATURES, label: 'trace-hierarchy-scope' })
      const selectedOrgId = actor.otherOrgId!
      const workflowId = randomUUID()
      const agentId = `hierarchy.scope.${randomUUID()}`
      const startedAt = Date.now() - 10_000
      const scopes = [
        [actor.tenantId, selectedOrgId],
        [actor.tenantId, selectedOrgId],
        [actor.tenantId, selectedOrgId],
        [actor.tenantId, selectedOrgId],
        [actor.tenantId, actor.homeOrgId],
        [randomUUID(), randomUUID()],
      ]
      runIds.push(...await insertAgentRunFixtures(scopes.map(([tenantId, organizationId], index) => ({
        tenantId,
        organizationId,
        agentId,
        createdAt: new Date(startedAt + index * 100),
        latencyMs: 100,
      }))))
      const [parentId, firstChildId, secondChildId, deletedChildId, homeChildId, foreignChildId] = runIds
      await withClient(async (client) => {
        await client.query('update agent_runs set workflow_instance_id = $1 where id = any($2::uuid[])', [workflowId, runIds])
        await client.query('update agent_runs set parent_run_id = $1 where id = any($2::uuid[])', [parentId, runIds.slice(1)])
        await client.query('update agent_runs set deleted_at = now() where id = $1', [deletedChildId])
      })

      const listResponse = await apiRequest(request, 'GET', `/api/agent_orchestrator/runs?agentId=${agentId}`, {
        token: actor.token,
        headers: actor.selectedOrgHeaders,
      })
      expect(listResponse.status(), await listResponse.text()).toBe(200)
      const list = await readJsonSafe<RunList>(listResponse)
      expect(list?.items.map((run) => run.id).sort()).toEqual([parentId, firstChildId, secondChildId].sort())
      expect(list?.items.find((run) => run.id === parentId)?.childRunCount).toBe(2)

      const topLevelResponse = await apiRequest(request, 'GET', `/api/agent_orchestrator/runs?agentId=${agentId}&topLevelOnly=true`, {
        token: actor.token,
        headers: actor.selectedOrgHeaders,
      })
      expect(topLevelResponse.status(), await topLevelResponse.text()).toBe(200)
      expect((await readJsonSafe<RunList>(topLevelResponse))?.items.map((run) => run.id)).toEqual([parentId])

      const childListResponse = await apiRequest(request, 'GET', `/api/agent_orchestrator/runs?parentRunId=${parentId}&sortField=createdAt&sortDir=asc`, {
        token: actor.token,
        headers: actor.selectedOrgHeaders,
      })
      expect(childListResponse.status(), await childListResponse.text()).toBe(200)
      expect((await readJsonSafe<RunList>(childListResponse))?.items.map((run) => run.id)).toEqual([firstChildId, secondChildId])

      const parentResponse = await apiRequest(request, 'GET', `/api/agent_orchestrator/runs/${parentId}`, {
        token: actor.token,
        headers: actor.selectedOrgHeaders,
      })
      expect(parentResponse.status(), await parentResponse.text()).toBe(200)
      const parent = await readJsonSafe<HierarchyDetail>(parentResponse)
      expect(parent?.parentRun).toBeNull()
      expect(parent?.childRuns.map((run) => run.id)).toEqual([firstChildId, secondChildId])
      expect(parent?.workflowRuns.map((run) => run.id)).toEqual([parentId, firstChildId, secondChildId])

      const childResponse = await apiRequest(request, 'GET', `/api/agent_orchestrator/runs/${firstChildId}`, {
        token: actor.token,
        headers: actor.selectedOrgHeaders,
      })
      expect(childResponse.status(), await childResponse.text()).toBe(200)
      expect((await readJsonSafe<HierarchyDetail>(childResponse))?.parentRun?.id).toBe(parentId)

      for (const hiddenId of [deletedChildId, homeChildId, foreignChildId]) {
        const hiddenResponse = await apiRequest(request, 'GET', `/api/agent_orchestrator/runs/${hiddenId}`, {
          token: actor.token,
          headers: actor.selectedOrgHeaders,
        })
        expect(hiddenResponse.status()).toBe(404)
      }
    } finally {
      await deleteAgentRunsByIds(runIds)
      if (actor) await actor.cleanup()
    }
  })

  test('a narrow role without trace permission cannot list or inspect hierarchy data', async ({ request }) => {
    const actor = await createMinimalRoleUser(request, {
      features: ['agent_orchestrator.agents.view'],
      label: 'trace-hierarchy-denied',
      organizations: 'fresh',
    })
    try {
      for (const path of ['/api/agent_orchestrator/runs', `/api/agent_orchestrator/runs/${randomUUID()}`]) {
        const response = await apiRequest(request, 'GET', path, { token: actor.token })
        expect(response.status()).toBe(403)
      }
    } finally {
      await actor.cleanup()
    }
  })

  test('Traces defaults to top-level runs, expands children, surfaces sub-agent errors and agent filters, and links back to parent', async ({ page, request }) => {
    let actor: ScopedActor | null = null
    const runIds: string[] = []
    try {
      actor = await createMinimalRoleUser(request, {
        features: TRACE_FEATURES,
        label: 'trace-hierarchy-ui',
        organizations: 'fresh',
      })
      const parentAgentId = `hierarchy.parent.${randomUUID()}`
      const childAgentId = `hierarchy.child.${randomUUID()}`
      const failedChildAgentId = `hierarchy.failed.${randomUUID()}`
      runIds.push(...await insertAgentRunFixtures([
        {
          tenantId: actor.tenantId,
          organizationId: actor.homeOrgId,
          agentId: parentAgentId,
          status: 'ok',
          createdAt: new Date(Date.now() - 5_000),
          latencyMs: 100,
        },
        {
          tenantId: actor.tenantId,
          organizationId: actor.homeOrgId,
          agentId: childAgentId,
          status: 'ok',
          createdAt: new Date(Date.now() - 4_900),
          latencyMs: 100,
        },
        {
          tenantId: actor.tenantId,
          organizationId: actor.homeOrgId,
          agentId: failedChildAgentId,
          status: 'error',
          createdAt: new Date(Date.now() - 4_800),
          latencyMs: 100,
        },
      ]))
      const [parentId, childId, failedChildId] = runIds
      await withClient((client) => client.query('update agent_runs set parent_run_id = $1 where id = any($2::uuid[])', [parentId, [childId, failedChildId]]))
      await actor.openSession(page, { locale: 'en' })
      await page.goto('/backend/traces', { waitUntil: 'domcontentloaded' })
      const parentRow = page.getByRole('row').filter({ hasText: parentAgentId })
      await expect(parentRow).toBeVisible()
      const topLevel = page.getByRole('switch', { name: 'Top-level only', exact: true })
      await expect(topLevel).toHaveAttribute('aria-checked', 'true')
      await expect(page.getByText(childAgentId, { exact: true })).toHaveCount(0)
      await expect(page.getByText(failedChildAgentId, { exact: true })).toHaveCount(0)
      await expect(page.getByRole('tab', { name: /^All\s+1$/ })).toBeVisible()
      await expect(page.getByRole('tab', { name: /^Errors\s+1$/ })).toBeVisible()

      const childLoad = page.waitForResponse((response) => {
        const url = new URL(response.url())
        return url.pathname === '/api/agent_orchestrator/runs' && url.searchParams.get('parentRunId') === parentId
      })
      await parentRow.getByRole('button', { name: 'Expand row', exact: true }).click()
      expect((await childLoad).status()).toBe(200)
      await expect(parentRow.getByRole('button', { name: 'Collapse row', exact: true })).toBeVisible()
      await expect(page.getByText(childAgentId, { exact: true })).toHaveCount(1)
      await expect(page.getByText(failedChildAgentId, { exact: true })).toHaveCount(1)

      await topLevel.click()
      await expect(page).toHaveURL(/topLevelOnly=false/)
      await expect(page.getByText(childAgentId, { exact: true })).toHaveCount(1)
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(topLevel).toHaveAttribute('aria-checked', 'false')
      await expect(page.getByText(childAgentId, { exact: true })).toHaveCount(1)
      await expect(page.getByText(parentAgentId, { exact: true })).toBeVisible()

      await topLevel.click()
      await expect(page).not.toHaveURL(/topLevelOnly=false/)
      await expect(topLevel).toHaveAttribute('aria-checked', 'true')
      await expect(page.getByText(childAgentId, { exact: true })).toHaveCount(0)

      await page.getByRole('tab', { name: /^Errors\s+1$/ }).click()
      await expect(topLevel).toBeDisabled()
      await expect(topLevel).toHaveAttribute('aria-checked', 'false')
      await expect(page.getByText(failedChildAgentId, { exact: true })).toHaveCount(1)

      await page.goto(`/backend/traces?agent=${encodeURIComponent(childAgentId)}`, { waitUntil: 'domcontentloaded' })
      await expect(topLevel).toBeDisabled()
      await expect(topLevel).toHaveAttribute('aria-checked', 'false')
      await expect(page.getByRole('table').getByText(childAgentId, { exact: true })).toHaveCount(1)
      await expect(page.getByRole('table').getByText(parentAgentId, { exact: true })).toHaveCount(0)

      await page.goto(`/backend/traces/${childId}`, { waitUntil: 'domcontentloaded' })
      const parentLink = page.getByTestId('trace-detail-parent-link')
      await expect(parentLink).toHaveAttribute('href', `/backend/traces/${parentId}`)
      await parentLink.click()
      await expect(page).toHaveURL(new RegExp(`/backend/traces/${parentId}$`))
      await expect(page.getByTestId('run-child-runs-list')).toContainText(childAgentId)
      await expect(page.getByTestId('trace-explorer')).toContainText(childAgentId)
    } finally {
      await deleteAgentRunsByIds(runIds)
      if (actor) await actor.cleanup()
    }
  })
})
