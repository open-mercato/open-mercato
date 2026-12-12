import { expect, type Page } from '@playwright/test'

export async function openActivityTab(page: Page, surface: 'companies' | 'people' | 'deals') {
  if (surface === 'people') {
    const activityZone = page.getByRole('tablist', { name: 'Zone selector' })
      .getByRole('tab', { name: 'Activity', exact: true })
    if (await page.evaluate(() => window.matchMedia('(max-width: 767px)').matches)) {
      await expect(activityZone).toBeVisible({ timeout: 10_000 })
      const zoneDeadline = Date.now() + 8_000
      while (Date.now() < zoneDeadline) {
        if ((await activityZone.getAttribute('aria-selected').catch(() => null)) === 'true') break
        await activityZone.click({ timeout: 2_000 }).catch(() => {})
        const selected = await expect(activityZone).toHaveAttribute('aria-selected', 'true', { timeout: 1_000 })
          .then(() => true)
          .catch(() => false)
        if (selected) break
      }
      await expect(activityZone).toHaveAttribute('aria-selected', 'true', { timeout: 5_000 })
    } else {
      await expect(activityZone).toBeHidden({ timeout: 5_000 })
    }
  }

  const heading = page.getByRole('heading', { name: 'Add activity', level: 3, exact: true })
  const name = surface === 'companies' ? /^Activity log/ : /^Activities\b/
  const tab = page.getByRole('tab', { name })
  const more = page.getByTestId('detail-tabs-more')
  const menuItem = page.getByRole('menuitem', { name })
  await expect(heading.or(tab).or(more).filter({ visible: true }).first()).toBeVisible({ timeout: 10_000 })
  if (await heading.isVisible().catch(() => false)) return

  const deadline = Date.now() + 12_000
  while (Date.now() < deadline) {
    if (await heading.isVisible().catch(() => false)) return
    if (await tab.isVisible().catch(() => false)) {
      await tab.click({ timeout: 1_500 }).catch(() => {})
    } else if (await more.isVisible().catch(() => false)) {
      const expanded = await more.getAttribute('aria-expanded').catch(() => null)
      if (expanded !== 'true') {
        await more.click({ timeout: 1_500 }).catch(() => {})
      }
      if (await menuItem.isVisible().catch(() => false)) {
        await menuItem.click({ timeout: 1_500 }).catch(() => {})
      }
    }
    const opened = await expect(heading).toBeVisible({ timeout: 1_000 }).then(() => true).catch(() => false)
    if (opened) return
  }

  await expect(heading).toBeVisible({ timeout: 5_000 })
}
