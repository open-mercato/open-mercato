import { expect, test, type Locator, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createCompanyFixture,
  createDealFixture,
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'

/**
 * TC-CRM-15151: Deal detail tabs stay colocated with their tab content across
 * desktop side-by-side, medium constrained (~1300x900), and narrow (<1024px)
 * viewports (issue #15151).
 *
 * Previously, DealDetailTabs wrapped CollapsibleZoneLayout instead of living
 * inside zone2 (unlike companies-v2 and people-v2). In stacked mode (expanded
 * form at ~1300x900 or always at <1024px), the tall Deal details form sat
 * between the tab bar and the tab content, pushing tab content ~1900px off
 * screen when clicking tabs.
 */

async function selectDealTab(page: Page, rail: Locator, name: RegExp): Promise<Locator> {
  const inlineTab = rail.getByRole('tab', { name })
  if (await inlineTab.isVisible().catch(() => false)) {
    await inlineTab.click()
    await expect(inlineTab).toHaveAttribute('aria-selected', 'true')
    return inlineTab
  }

  const moreButton = page.getByTestId('detail-tabs-more')
  await expect(moreButton).toBeVisible({ timeout: 10_000 })
  await moreButton.click()
  const menuItem = page.getByRole('menu', { name: 'More' }).getByRole('menuitem', { name })
  await expect(menuItem).toBeVisible({ timeout: 5_000 })
  await menuItem.click()

  const liftedTab = rail.getByRole('tab', { name })
  await expect(liftedTab).toBeVisible({ timeout: 10_000 })
  await expect(liftedTab).toHaveAttribute('aria-selected', 'true')
  return liftedTab
}

async function expectTabPanelAdjacentAndVisible(
  page: Page,
  tab: Locator,
  label: string,
): Promise<Locator> {
  const panelId = (await tab.getAttribute('aria-controls')) ?? ''
  expect(panelId, `${label}: active tab exposes aria-controls`).not.toBe('')

  const panel = page.getByRole('tabpanel').and(page.locator(`[id=${JSON.stringify(panelId)}]`))
  await expect(panel, `${label}: linked tabpanel is visible`).toBeVisible({ timeout: 10_000 })

  // The Deal details form must never live inside the tabpanel.
  await expect(
    panel.locator('[data-crud-field-id="title"]'),
    `${label}: Deal details form is not inside tabpanel`,
  ).toHaveCount(0)

  // The tabpanel must start directly below the clicked tab (not pushed down by the ~1600px form).
  const [tabBox, panelBox] = await Promise.all([tab.boundingBox(), panel.boundingBox()])
  expect(tabBox, `${label}: tab has bounding box`).not.toBeNull()
  expect(panelBox, `${label}: tabpanel has bounding box`).not.toBeNull()
  const verticalGap = panelBox!.y - (tabBox!.y + tabBox!.height)
  expect(
    verticalGap,
    `${label}: tabpanel starts immediately below tab bar (gap=${Math.round(verticalGap)}px)`,
  ).toBeGreaterThanOrEqual(-2)
  expect(
    verticalGap,
    `${label}: tabpanel is not separated from tab bar by the Deal details form`,
  ).toBeLessThan(120)

  return panel
}

test.describe('TC-CRM-15151: Deal detail tabs stay colocated with tab content on narrow and medium viewports', () => {
  test('keeps tabs next to tab content at 1300x900, <1024px, and desktop side-by-side viewports', async ({
    page,
    request,
  }) => {
    test.slow()

    const stamp = Date.now()
    let token: string | null = null
    let companyId: string | null = null
    let personId: string | null = null
    let dealId: string | null = null

    try {
      token = await getAuthToken(request, 'admin')
      const companyName = `QA 15151 Co ${stamp}`
      const personName = `QA 15151 Person ${stamp}`
      const dealTitle = `QA 15151 Deal ${stamp}`

      companyId = await createCompanyFixture(request, token, companyName)
      personId = await createPersonFixture(request, token, {
        firstName: 'QA',
        lastName: `15151 ${stamp}`,
        displayName: personName,
        companyEntityId: companyId,
      })
      dealId = await createDealFixture(request, token, {
        title: dealTitle,
        companyIds: [companyId],
        personIds: [personId],
      })

      await login(page, 'admin')
      const dealPath = `/backend/customers/deals/${dealId}`

      // 1. Medium constrained desktop (~1300x900): collapsed by default, expands into stacked mode.
      await page.setViewportSize({ width: 1300, height: 900 })
      await page.goto(dealPath, { waitUntil: 'domcontentloaded' })

      const layout = page.locator('[data-zone-layout-mode]').first()
      await expect(layout).toBeVisible({ timeout: 20_000 })
      await expect(layout).toHaveAttribute('data-zone-layout-mode', 'collapsed', { timeout: 10_000 })

      const rail = page.getByRole('tablist', { name: 'Deal detail sections' })
      await expect(rail).toBeVisible({ timeout: 15_000 })

      // Expand the Deal details form (stacked mode at 1300x900).
      await page.getByRole('button', { name: 'Expand form panel' }).click()
      await expect(layout).toHaveAttribute('data-zone-layout-mode', 'stacked', { timeout: 5_000 })

      // In stacked mode, the tab bar sits below the Deal details form, directly above its content.
      const formTitleInput = page.locator('[data-crud-field-id="title"] input').first()
      await expect(formTitleInput).toBeVisible({ timeout: 10_000 })
      const formBox = await formTitleInput.boundingBox()
      const stackedRailBox = await rail.boundingBox()
      expect(formBox).not.toBeNull()
      expect(stackedRailBox).not.toBeNull()
      expect(stackedRailBox!.y).toBeGreaterThan(formBox!.y)

      // Scroll to the tab bar and click Notes, Lines, People: each tab's content is immediately adjacent and visible.
      await rail.scrollIntoViewIfNeeded()

      const notesTab = await selectDealTab(page, rail, /^Notes\b/)
      await expect(page).toHaveURL(/[?&]tab=notes/)
      await expectTabPanelAdjacentAndVisible(page, notesTab, '1300x900 stacked Notes')

      const linesTab = await selectDealTab(page, rail, /^Lines\b/)
      await expect(page).toHaveURL(/[?&]tab=lines/)
      await expectTabPanelAdjacentAndVisible(page, linesTab, '1300x900 stacked Lines')

      const peopleTab = await selectDealTab(page, rail, /^People\b/)
      await expect(page).toHaveURL(/[?&]tab=people/)
      const peoplePanel = await expectTabPanelAdjacentAndVisible(page, peopleTab, '1300x900 stacked People')
      await expect(peoplePanel.getByText(personName)).toBeVisible({ timeout: 10_000 })

      // Collapsing the form returns to collapsed rail with tabs + content at the top.
      await page.getByRole('button', { name: 'Collapse form panel' }).click()
      await expect(layout).toHaveAttribute('data-zone-layout-mode', 'collapsed', { timeout: 5_000 })
      await expectTabPanelAdjacentAndVisible(page, peopleTab, '1300x900 collapsed People')

      // 2. Narrow viewport (<1024px): always stacked with no collapse button.
      await page.setViewportSize({ width: 900, height: 900 })
      await expect(layout).toHaveAttribute('data-zone-layout-mode', 'stacked', { timeout: 5_000 })
      await expect(page.getByRole('button', { name: 'Collapse form panel' })).toHaveCount(0)

      await rail.scrollIntoViewIfNeeded()
      const companiesTab = await selectDealTab(page, rail, /^Companies\b/)
      await expect(page).toHaveURL(/[?&]tab=companies/)
      const companiesPanel = await expectTabPanelAdjacentAndVisible(page, companiesTab, '900x900 stacked Companies')
      await expect(companiesPanel.getByText(companyName)).toBeVisible({ timeout: 10_000 })

      // 3. Wide desktop (1680x1000): side-by-side layout preserved.
      await page.setViewportSize({ width: 1680, height: 1000 })
      // If localStorage persisted collapsed=true from step 1, expand so side-by-side renders.
      const expandButton = page.getByRole('button', { name: 'Expand form panel' })
      if (await expandButton.isVisible().catch(() => false)) {
        await expandButton.click()
      }
      await expect(layout).toHaveAttribute('data-zone-layout-mode', 'side-by-side', { timeout: 10_000 })
      await expect(formTitleInput).toBeVisible({ timeout: 10_000 })

      const desktopNotesTab = await selectDealTab(page, rail, /^Notes\b/)
      await expect(page).toHaveURL(/[?&]tab=notes/)
      const desktopNotesPanel = await expectTabPanelAdjacentAndVisible(page, desktopNotesTab, '1680x1000 side-by-side Notes')

      // Verify side-by-side horizontal placement: tabpanel sits to the right of the form.
      const [desktopFormBox, desktopPanelBox] = await Promise.all([
        formTitleInput.boundingBox(),
        desktopNotesPanel.boundingBox(),
      ])
      expect(desktopFormBox).not.toBeNull()
      expect(desktopPanelBox).not.toBeNull()
      expect(desktopPanelBox!.x).toBeGreaterThan(desktopFormBox!.x + desktopFormBox!.width)
    } finally {
      await deleteEntityIfExists(request, token, '/api/customers/deals', dealId)
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
      await deleteEntityIfExists(request, token, '/api/customers/companies', companyId)
    }
  })
})
