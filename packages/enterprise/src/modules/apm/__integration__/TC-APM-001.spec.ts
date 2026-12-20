import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'

/**
 * TC-APM-001: Performance Monitoring Settings UI hydration smoke, range switch, and probe interaction
 */
test.describe('TC-APM-001: Enterprise APM Settings UI', () => {
  test.describe.configure({ timeout: 90_000 })

  test('renders Performance Monitoring page cleanly with zero console/hydration errors and supports range switching', async ({
    page,
  }) => {
    const consoleErrors: string[] = []
    const pageErrors: string[] = []
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })
    page.on('pageerror', (err) => {
      pageErrors.push(String(err))
    })

    await login(page, 'superadmin')
    await page.goto('/backend/config/performance-monitoring')
    await page.waitForLoadState('networkidle')

    await expect(page.getByRole('heading', { name: /Performance Monitoring/i })).toBeVisible()

    // Range segmented control renders and switches cleanly
    const range1h = page.getByRole('radio', { name: '1h' })
    await expect(range1h).toBeVisible()
    await range1h.click()
    await page.waitForLoadState('networkidle')

    // Either live dashboard KPIs or setup state with Test connection button is visible
    const testConnectionBtn = page.getByRole('button', { name: /Test connection/i })
    if (await testConnectionBtn.isVisible().catch(() => false)) {
      await testConnectionBtn.click()
      await page.waitForLoadState('networkidle')
    } else {
      await expect(page.getByText(/Throughput/i)).toBeVisible()
      await expect(page.getByText(/Top 10 Endpoints/i)).toBeVisible()
    }

    expect(pageErrors).toEqual([])
    const hydrationErrors = consoleErrors.filter((line) => /hydration|mismatch/i.test(line))
    expect(hydrationErrors).toEqual([])
  })
})
