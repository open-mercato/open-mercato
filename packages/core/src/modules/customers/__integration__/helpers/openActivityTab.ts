import { expect, type Page } from '@playwright/test'

export function activityComposerHeading(page: Page) {
  return page.getByRole('heading', { name: 'Add activity', level: 3, exact: true })
}

export async function openActivityTab(page: Page, surface: 'companies' | 'people' | 'deals') {
  if (surface === 'people') {
    const activityZone = page.getByRole('tablist', { name: 'Zone selector' })
      .getByRole('tab', { name: 'Activity', exact: true })
    if (await page.evaluate(() => window.matchMedia('(max-width: 767px)').matches)) {
      await expect(activityZone).toBeVisible()
      await activityZone.click()
      await expect(activityZone).toHaveAttribute('aria-selected', 'true')
    } else {
      await expect(activityZone).toBeHidden()
    }
  }

  const heading = activityComposerHeading(page)
  const name = surface === 'companies' ? /^Activity log/ : /^Activities\b/
  const tab = page.getByRole('tab', { name })
  const more = page.getByTestId('detail-tabs-more')
  await expect(heading.or(tab).or(more).filter({ visible: true }).first()).toBeVisible()
  if (await heading.isVisible()) return
  if (await tab.isVisible()) {
    await tab.click()
  } else {
    await more.click()
    await page.getByRole('menuitem', { name }).click()
  }
  await expect(heading).toBeVisible()
}
