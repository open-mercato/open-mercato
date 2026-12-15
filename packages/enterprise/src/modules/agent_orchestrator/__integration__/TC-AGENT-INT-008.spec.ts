import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  POLICY_CHECK_AGENT_ID,
  deleteSeededIntegrityRuns,
  seedNotApplicableRun,
  seedReviewHoldRun,
  type SeededRun,
} from './helpers/integrityFixtures'

/**
 * TC-AGENT-INT-008: not-applicable runs are listed in the Traces "not applicable" facet, without notifications.
 * Source: .ai/specs/enterprise/agent-orchestrator/2026-10-21-output-integrity-guardrails.md (Changelog 2026-12-02).
 *
 * No model needed:
 *   - `GET /runs?filter=not-applicable` returns a run whose `abstain_or_review`
 *     check passed with outcome `not_applicable`;
 *   - a needs-review run and a not-applicable check that blocked
 *     (`integrity_repair_invalid`) stay out of the facet;
 *   - a not-applicable run seeded under another organization is not returned;
 *   - `/backend/traces?agent=<id>&facet=not-applicable` (the not-applicable
 *     notification link) opens with the "Not applicable" tab selected and
 *     requests the filtered list.
 *
 * Documented gap: no registered example agent declares `abstain_or_review`, so
 * the opt-in `notApplicable.route: 'review'` notification and the failure
 * escalation cannot be driven end to end without a model; the rule, event and
 * subscriber unit tests cover them.
 *
 * Fixtures: runs and check rows are seeded through dbFixtures and removed in `finally`.
 */

const integrationDirectory = path.dirname(fileURLToPath(import.meta.url))
const englishMessages = JSON.parse(
  readFileSync(path.join(integrationDirectory, '../i18n/en.json'), 'utf8'),
) as Record<string, string>

type RunListBody = { items?: Array<{ id?: string }> }

function notApplicablePath(agentId: string): string {
  const params = new URLSearchParams({ filter: 'not-applicable', agentId, window: '24h', pageSize: '100' })
  return `/api/agent_orchestrator/runs?${params.toString()}`
}

async function listIds(request: Parameters<typeof apiRequest>[0], token: string, agentId: string): Promise<string[]> {
  const response = await apiRequest(request, 'GET', notApplicablePath(agentId), { token })
  expect(response.status(), await response.text()).toBe(200)
  const body = await readJsonSafe<RunListBody>(response)
  return (body?.items ?? []).map((item) => String(item.id))
}

test.describe('TC-AGENT-INT-008: not-applicable facet lists abstentions', () => {
  test('the runs list facet returns passing not-applicable runs of the caller organization only', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenScope(token)
    expect(tenantId, 'the admin token carries a tenant').toBeTruthy()
    expect(organizationId, 'the admin token carries an organization').toBeTruthy()

    const seeds: SeededRun[] = []
    try {
      const abstained = await seedNotApplicableRun({ tenantId, organizationId })
      seeds.push(abstained)
      const blocked = await seedNotApplicableRun({ tenantId, organizationId }, { result: 'block' })
      seeds.push(blocked)
      const held = await seedReviewHoldRun({ tenantId, organizationId })
      seeds.push(held)
      const foreign = await seedNotApplicableRun({ tenantId, organizationId: randomUUID() })
      seeds.push(foreign)

      const ids = await listIds(request, token, POLICY_CHECK_AGENT_ID)
      expect(ids).toContain(abstained.runId)
      expect(ids, 'a blocked not-applicable check is not an abstention').not.toContain(blocked.runId)
      expect(ids, 'a needs-review run stays out of the facet').not.toContain(held.runId)
      expect(ids, 'another organization run is not listed').not.toContain(foreign.runId)
    } finally {
      await deleteSeededIntegrityRuns(seeds).catch(() => undefined)
    }
  })

  test('the not-applicable link opens Traces filtered to the agent and the not-applicable facet', async ({
    page,
    request,
  }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenScope(token)

    const seeds: SeededRun[] = []
    try {
      const abstained = await seedNotApplicableRun({ tenantId, organizationId })
      seeds.push(abstained)

      await login(page, 'admin')
      const filteredList = page.waitForResponse((response) => {
        const url = new URL(response.url())
        return (
          url.pathname === '/api/agent_orchestrator/runs' &&
          url.searchParams.get('filter') === 'not-applicable' &&
          url.searchParams.get('agentId') === POLICY_CHECK_AGENT_ID &&
          url.searchParams.get('pageSize') !== '1'
        )
      })
      const params = new URLSearchParams({ agent: POLICY_CHECK_AGENT_ID, facet: 'not-applicable' })
      await page.goto(`/backend/traces?${params.toString()}`, { waitUntil: 'domcontentloaded' })

      const response = await filteredList
      expect(response.status()).toBe(200)
      const body = (await response.json()) as RunListBody
      expect((body.items ?? []).map((item) => item.id)).toContain(abstained.runId)

      const notApplicableTab = page.getByRole('tab', {
        name: new RegExp(englishMessages['agent_orchestrator.traces.facet.notApplicable']),
      })
      await expect(notApplicableTab).toHaveAttribute('aria-selected', 'true', { timeout: 15_000 })

      await test.info().attach('traces-not-applicable-deep-link', {
        body: await page.screenshot({ fullPage: true }),
        contentType: 'image/png',
      })
    } finally {
      await deleteSeededIntegrityRuns(seeds).catch(() => undefined)
    }
  })
})
