import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-CRM-11959: Adding a task to a child organization's deal while the parent
 * organization is selected succeeds instead of failing with untranslated
 * "Customer not found".
 *
 * Issue: https://github.com/open-mercato/open-mercato/issues/11959
 */
test.describe('TC-CRM-11959: Child-organization deal task creation under parent org scope', () => {
  test('saves a task on a child-org deal via browser and API while parent org is selected', async ({ page, request }) => {
    test.slow()
    const baseUrl = process.env.BASE_URL || 'http://localhost:3000'
    const token = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(token)
    const stamp = Date.now()

    let parentOrgId: string | null = null
    let childOrgId: string | null = null
    let personId: string | null = null
    let dealId: string | null = null
    let uiInteractionId: string | null = null
    let apiInteractionId: string | null = null

    try {
      parentOrgId = await createOrganizationFixture(request, token, {
        name: `QA 11959 Parent ${stamp}`,
        tenantId,
      })
      childOrgId = await createOrganizationFixture(request, token, {
        name: `QA 11959 Child ${stamp}`,
        tenantId,
        parentId: parentOrgId,
      })

      const personRes = await apiRequest(request, 'POST', '/api/customers/people', {
        token,
        headers: { cookie: `om_selected_org=${childOrgId}` },
        data: {
          organizationId: childOrgId,
          firstName: 'Child',
          lastName: `Contact ${stamp}`,
          displayName: `Child Contact ${stamp}`,
        },
      })
      expect(personRes.status(), 'creating child-org person should succeed').toBe(201)
      const personBody = await readJsonSafe<{ id?: string; entityId?: string }>(personRes)
      personId = expectId(personBody?.entityId ?? personBody?.id, 'person id')

      const dealRes = await apiRequest(request, 'POST', '/api/customers/deals', {
        token,
        headers: { cookie: `om_selected_org=${childOrgId}` },
        data: {
          organizationId: childOrgId,
          title: `QA 11959 Child Deal ${stamp}`,
          personIds: [personId],
        },
      })
      expect(dealRes.status(), 'creating child-org deal should succeed').toBe(201)
      const dealBody = await readJsonSafe<{ id?: string; dealId?: string }>(dealRes)
      dealId = expectId(dealBody?.dealId ?? dealBody?.id, 'deal id')

      // 1. API check: omitting organizationId while Parent is selected resolves Child org cleanly
      const apiTaskTitle = `QA 11959 API Task ${stamp}`
      const apiTaskRes = await apiRequest(request, 'POST', '/api/customers/interactions', {
        token,
        headers: { cookie: `om_selected_org=${parentOrgId}` },
        data: {
          entityId: personId,
          dealId,
          interactionType: 'task',
          title: apiTaskTitle,
          status: 'planned',
        },
      })
      expect(apiTaskRes.status(), 'POST /api/customers/interactions should succeed under parent org scope').toBe(201)
      apiInteractionId = (await readJsonSafe<{ id?: string }>(apiTaskRes))?.id ?? null
      expect(apiInteractionId).toBeTruthy()

      // 2. UI check: open child deal with Parent selected and save a task via ScheduleActivityDialog
      await login(page, 'admin')
      await page.context().addCookies([
        { name: 'om_selected_org', value: parentOrgId, url: baseUrl, sameSite: 'Lax' },
      ])
      await page.goto(`/backend/customers/deals/${encodeURIComponent(dealId)}?tab=activities`)
      await expect(page.getByText(`QA 11959 Child Deal ${stamp}`)).toBeVisible({ timeout: 20_000 })

      const scheduleButton = page.getByRole('button', { name: /schedule|zaplanuj/i }).first()
      await expect(scheduleButton).toBeVisible({ timeout: 15_000 })
      await scheduleButton.click()

      const taskTab = page.getByRole('button', { name: /^task$|^zadanie$/i }).first()
      await expect(taskTab).toBeVisible({ timeout: 10_000 })
      await taskTab.click()

      const uiTaskTitle = `QA 11959 UI Task ${stamp}`
      const titleInput = page.locator('[role="dialog"] input[type="text"], [role="dialog"] input:not([type])').first()
      await titleInput.fill(uiTaskTitle)

      const postPromise = page.waitForResponse(
        (res) => res.url().includes('/api/customers/interactions') && res.request().method() === 'POST',
      )
      await page.getByRole('button', { name: /save task|zapisz zadanie/i }).click()
      const postRes = await postPromise
      expect(postRes.status(), 'UI task save should return 201, not 404 Customer not found').toBe(201)
      uiInteractionId = ((await postRes.json().catch(() => null)) as { id?: string } | null)?.id ?? null

      await expect(page.locator('[role="dialog"]')).toBeHidden({ timeout: 15_000 })
      await page.getByRole('button', { name: /^(task|zadanie)\s+\d+$/i, pressed: false }).click()
      await expect(page.getByText(uiTaskTitle)).toBeVisible({ timeout: 15_000 })
    } finally {
      if (uiInteractionId) {
        await apiRequest(request, 'DELETE', `/api/customers/interactions?id=${encodeURIComponent(uiInteractionId)}`, {
          token,
          ...(childOrgId ? { headers: { cookie: `om_selected_org=${childOrgId}` } } : {}),
        }).catch(() => undefined)
      }
      if (apiInteractionId) {
        await apiRequest(request, 'DELETE', `/api/customers/interactions?id=${encodeURIComponent(apiInteractionId)}`, {
          token,
          ...(childOrgId ? { headers: { cookie: `om_selected_org=${childOrgId}` } } : {}),
        }).catch(() => undefined)
      }
      await deleteEntityIfExists(request, token, '/api/customers/deals', dealId)
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
      await deleteOrganizationIfExists(request, token, childOrgId)
      await deleteOrganizationIfExists(request, token, parentOrgId)
    }
  })
})
