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
    const initialOverviewPromise = page.waitForResponse(
      (res) => new URL(res.url()).pathname === '/api/apm/overview',
    )
    await page.goto('/backend/config/performance-monitoring', { waitUntil: 'domcontentloaded' })
    await initialOverviewPromise

    await expect(page.getByRole('heading', { name: /Performance Monitoring/i })).toBeVisible()

    // Range segmented control renders and switches cleanly
    const range1h = page.getByRole('radio', { name: '1h' })
    await expect(range1h).toBeVisible()
    const [range1hRes] = await Promise.all([
      page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === '/api/apm/overview'
          && new URL(res.url()).searchParams.get('range') === '1h',
      ),
      range1h.click(),
    ])
    const overviewPayload = (await range1hRes.json().catch(() => null)) as { configured?: boolean } | null

    // Either live dashboard KPIs or setup/degraded state with Test connection button is visible
    if (!range1hRes.ok() || !overviewPayload?.configured) {
      const testConnectionBtn = page.getByRole('button', { name: /Test connection/i })
      await expect(testConnectionBtn).toBeVisible()
      await Promise.all([
        page.waitForResponse((res) => new URL(res.url()).pathname === '/api/apm/probe'),
        testConnectionBtn.click(),
      ])
    } else {
      await expect(page.getByText('Throughput', { exact: true })).toBeVisible()
      await expect(page.getByRole('heading', { name: /Top 10 Endpoints/i })).toBeVisible()
    }

    expect(pageErrors).toEqual([])
    const hydrationErrors = consoleErrors.filter((line) => /hydration|mismatch/i.test(line))
    expect(hydrationErrors).toEqual([])
  })
})
