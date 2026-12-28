import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'

const overridesPath = '/api/agent_orchestrator/pricing/overrides'

test('model pricing refreshes to the fallback and closes when the last override is retired', async ({ page, request, baseURL }, testInfo) => {
  const token = await getAuthToken(request, 'superadmin')
  const { tenantId } = getTokenScope(token)
  const model = `qa-price-${randomUUID()}`
  const provider = 'openai'

  try {
    for (const [effectiveFrom, input, output] of [
      ['2026-01-01T00:00:00Z', '0.15', '0.60'],
      ['2026-01-02T00:00:00Z', '0.25', '1.25'],
    ]) {
      const response = await apiRequest(request, 'POST', overridesPath, {
        token,
        data: {
          provider,
          model,
          effectiveFrom,
          rules: [{ meter: 'input', usdPerMillion: input }, { meter: 'output', usdPerMillion: output }],
        },
      })
      expect(response.status(), `price version effective ${effectiveFrom}`).toBe(201)
    }

    await page.setViewportSize({ width: 1440, height: 900 })
    await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'en' })
    await page.goto('/backend/settings/model-pricing', { waitUntil: 'domcontentloaded' })
    const filteredCatalog = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return url.pathname === '/api/agent_orchestrator/pricing/models' && url.searchParams.get('q') === model
    })
    await page.getByPlaceholder('Search models…').fill(model)
    expect((await filteredCatalog).ok()).toBe(true)
    const row = page.getByRole('row').filter({ hasText: model })
    await row.getByText(model, { exact: true }).click()
    const drawer = page.getByRole('dialog', { name: model })
    const newest = drawer.getByRole('listitem').filter({ hasText: 'in $0.25 · out $1.25' })
    const fallback = drawer.getByRole('listitem').filter({ hasText: 'in $0.15 · out $0.60' })

    await test.step('retiring the in-force version updates the open drawer and price prefill', async () => {
      await expect(newest.getByText('In force', { exact: true })).toBeVisible()
      await newest.getByRole('button', { name: 'Retire', exact: true }).click()
      await expect(newest.getByText('Retired', { exact: true })).toBeVisible()
      await expect(newest.getByText('In force', { exact: true })).toHaveCount(0)
      await expect(fallback.getByText('In force', { exact: true })).toBeVisible()
      await expect(drawer.getByRole('cell', { name: '$0.15', exact: true })).toBeVisible()
      await expect(drawer.getByText('Cache what-if', { exact: true })).toBeVisible()
      await testInfo.attach('pricing-fallback-in-force', { body: await page.screenshot(), contentType: 'image/png' })

      await drawer.getByRole('button', { name: 'New price version', exact: true }).click()
      const editor = page.getByRole('dialog', { name: 'Price version' })
      await expect(editor.getByRole('textbox', { name: 'Input *', exact: true })).toHaveValue('0.15')
      await expect(editor.getByRole('textbox', { name: 'Output *', exact: true })).toHaveValue('0.60')
      await page.keyboard.press('Escape')
      await expect(editor).toBeHidden()
      await expect(drawer).toBeVisible()
    })

    await test.step('retiring the last override removes the Tracked row and closes its drawer', async () => {
      await fallback.getByRole('button', { name: 'Retire', exact: true }).click()
      await expect(row).toHaveCount(0)
      await expect(drawer).toBeHidden()
      await testInfo.attach('pricing-untracked-after-retire', { body: await page.screenshot(), contentType: 'image/png' })
    })
  } finally {
    await withClient((client) => client.query(
      "delete from agent_model_price_schedules where tenant_id = $1 and provider = $2 and model = $3 and source = 'override'",
      [tenantId, provider, model],
    ))
  }
})
