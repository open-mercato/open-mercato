import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-AGENT-UIDEF-003: Playground draft dry-run (`?agent=custom.<slug>&lifecycle=draft`),
 * explicit error state when `?agent=` cannot be resolved (no silent fallback to
 * `firstInvocable`), and Traces `Draft` source filter option.
 * Source: .ai/specs/enterprise/agent-orchestrator/2026-12-24-ui-defined-agents.md (Phase 3, AC-8).
 */

const BASE_PATH = '/api/agent_orchestrator/agent-definitions'
const LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'

function uniqueSlug(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`.toLowerCase()
}

test.describe('TC-AGENT-UIDEF-003: Playground draft dry-run & Traces Draft filter', () => {
  test('loads draft + sampleInput in Playground, shows explicit error on invalid ?agent=, and exposes Draft filter in Traces', async ({
    page,
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const slug = uniqueSlug('pg_draft')
    const agentId = `custom.${slug}`

    const createRes = await apiRequest(request, 'POST', BASE_PATH, {
      token: adminToken,
      data: {
        slug,
        label: 'Playground Draft Test',
        description: 'Tests Playground draft loading',
        agentType: 'researcher',
        resultKind: 'research',
        instructions: 'Return a brief summary.',
        tools: [],
        skills: [],
        outcomeSchema: {
          type: 'object',
          properties: { summary: { type: 'string' } },
          required: ['summary'],
          additionalProperties: false,
        },
        sampleInput: { dealId: 'draft-fixture-42' },
      },
    })
    test.skip(createRes.status() === 404, 'Enterprise agent_orchestrator authoring is disabled in this environment')
    expect(createRes.status(), await createRes.text()).toBe(201)
    const created = await readJsonSafe<{ item: { updatedAt: string } }>(createRes)

    try {
      await login(page, 'admin')

      // 1. Playground draft mode loads Draft v1 banner and pre-fills sampleInput
      await page.goto(`/backend/playground?agent=${encodeURIComponent(agentId)}&lifecycle=draft`, {
        waitUntil: 'domcontentloaded',
      })
      const draftBanner = page.getByTestId('playground-draft-banner')
      await expect(draftBanner).toBeVisible({ timeout: 15_000 })
      await expect(draftBanner).toContainText('Draft v1')
      await expect(page.locator('#ao-pg-input')).toHaveValue(/draft-fixture-42/)

      // 2. Explicit unknown ?agent= renders explicit error alert instead of falling back silently
      await page.goto('/backend/playground?agent=custom.does_not_exist_xyz&lifecycle=draft', {
        waitUntil: 'domcontentloaded',
      })
      await expect(page.getByTestId('playground-agent-error')).toBeVisible({ timeout: 15_000 })

      // 3. Traces page exposes Draft filter option in source segmented control
      await page.goto('/backend/traces?source=draft', { waitUntil: 'domcontentloaded' })
      const sourceFilter = page.getByTestId('traces-source-filter')
      await expect(sourceFilter).toBeVisible({ timeout: 15_000 })
      await expect(sourceFilter.getByRole('radio', { name: /Draft/i })).toBeVisible()
    } finally {
      if (created?.item.updatedAt) {
        await apiRequest(request, 'DELETE', `${BASE_PATH}/${encodeURIComponent(agentId)}`, {
          token: adminToken,
          headers: { [LOCK_HEADER]: created.item.updatedAt },
        })
      }
    }
  })
})
