import { expect, test, type Locator } from '@playwright/test'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'auth', 'directory'] }

type Box = { x: number; y: number; width: number; height: number }

function boxesOverlap(first: Box, second: Box): boolean {
  const tolerance = 1
  return (
    first.x + first.width > second.x + tolerance
    && second.x + second.width > first.x + tolerance
    && first.y + first.height > second.y + tolerance
    && second.y + second.height > first.y + tolerance
  )
}

async function expectFooterContainedWithoutOverlap(popover: Locator, viewportLabel: string): Promise<void> {
  await expect.poll(() => popover.evaluate(element =>
    element.getAnimations().some(animation => animation.playState === 'running' || animation.pending),
  )).toBe(false)
  const popoverBox = await popover.boundingBox()
  expect(popoverBox, `${viewportLabel}: popover has a bounding box`).not.toBeNull()

  const statusText = popover.getByText('Zakres ustawiony', { exact: true })
  const clearButton = popover.getByRole('button', { name: 'Wyczyść', exact: true })
  const cancelButton = popover.getByRole('button', { name: 'Anuluj', exact: true })
  const applyButton = popover.getByRole('button', { name: 'Zastosuj', exact: true })

  const items: Array<{ label: string; locator: Locator }> = [
    { label: 'Zakres ustawiony', locator: statusText },
    { label: 'Wyczyść', locator: clearButton },
    { label: 'Anuluj', locator: cancelButton },
    { label: 'Zastosuj', locator: applyButton },
  ]

  const measured: Array<{ label: string; box: Box }> = []
  for (const item of items) {
    await expect(item.locator, `${viewportLabel}: ${item.label} is visible`).toBeVisible()
    await expect(item.locator, `${viewportLabel}: ${item.label} stays in viewport`).toBeInViewport({ ratio: 1 })
    const box = await item.locator.boundingBox()
    expect(box, `${viewportLabel}: ${item.label} has a bounding box`).not.toBeNull()
    const rect = box!
    expect(rect.x, `${viewportLabel}: ${item.label} left edge inside popover`).toBeGreaterThanOrEqual(popoverBox!.x - 1)
    expect(rect.x + rect.width, `${viewportLabel}: ${item.label} right edge inside popover`).toBeLessThanOrEqual(
      popoverBox!.x + popoverBox!.width + 1,
    )
    expect(rect.y, `${viewportLabel}: ${item.label} top edge inside popover`).toBeGreaterThanOrEqual(popoverBox!.y - 1)
    expect(rect.y + rect.height, `${viewportLabel}: ${item.label} bottom edge inside popover`).toBeLessThanOrEqual(
      popoverBox!.y + popoverBox!.height + 1,
    )
    measured.push({ label: item.label, box: rect })
  }

  const statusBox = measured.find((item) => item.label === 'Zakres ustawiony')!.box
  const cancelBox = measured.find((item) => item.label === 'Anuluj')!.box
  expect(
    cancelBox.x - (statusBox.x + statusBox.width),
    `${viewportLabel}: Zakres ustawiony keeps visible horizontal clearance from Anuluj`,
  ).toBeGreaterThanOrEqual(4)

  for (let firstIndex = 0; firstIndex < measured.length; firstIndex += 1) {
    for (let secondIndex = firstIndex + 1; secondIndex < measured.length; secondIndex += 1) {
      const first = measured[firstIndex]
      const second = measured[secondIndex]
      expect(
        boxesOverlap(first.box, second.box),
        `${viewportLabel}: ${first.label} must not overlap ${second.label}`,
      ).toBe(false)
    }
  }
}

test('TC-CRM-11463: Polish close-date filter keeps Clear, Cancel, and Apply inside the popover without overlap', async ({
  page,
  request,
}) => {
  test.slow()
  let actor: ScopedActor | null = null

  try {
    actor = await createMinimalRoleUser(request, {
      features: ['customers.deals.view', 'customers.pipelines.view'],
      label: 'crm-11463-polish-filter',
    })
    await actor.openSession(page, { locale: 'pl' })
    const notice = page.getByRole('region', { name: 'Informacja o Enterprise i RODO' })
    await page.addLocatorHandler(notice, async () => {
      await notice.getByRole('button', { name: 'Zamknij' }).click()
    })

    for (const viewport of [
      { label: 'desktop 1280px', width: 1280, height: 800 },
      { label: 'narrow 375px', width: 375, height: 812 },
    ]) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      await page.goto('/backend/customers/deals/pipeline')

      const closeDateTrigger = page.getByRole('button', { name: /^Zamknięcie:/ })
      await expect(closeDateTrigger).toBeVisible({ timeout: 30_000 })
      await closeDateTrigger.scrollIntoViewIfNeeded()
      await closeDateTrigger.click()

      const popover = page
        .locator('[data-slot="popover-content"]')
        .filter({ hasText: 'Filtr: Planowane zamknięcie' })
      await expect(popover).toBeVisible()

      await popover.getByLabel('Od', { exact: true }).fill('2026-12-01')
      await popover.getByLabel('Do', { exact: true }).fill('2027-03-01')

      if (viewport.width === 375) {
        const filters = page.getByRole('group').filter({ has: closeDateTrigger })
        await filters.evaluate((row) => row.scrollTo({ left: 0, behavior: 'instant' }))
        await expect(closeDateTrigger).not.toBeInViewport()
      }
      await expectFooterContainedWithoutOverlap(popover, viewport.label)
      await test.info().attach(`close-date-filter-${viewport.width}`, {
        body: await popover.screenshot(),
        contentType: 'image/png',
      })

      await popover.getByRole('button', { name: 'Zastosuj', exact: true }).click()
      await expect(popover).toBeHidden()

      await closeDateTrigger.scrollIntoViewIfNeeded()
      await closeDateTrigger.click()
      await expect(popover).toBeVisible()
      await expect(popover.getByLabel('Od', { exact: true })).toHaveValue('2026-12-01')
      await expect(popover.getByLabel('Do', { exact: true })).toHaveValue('2027-03-01')
      await expectFooterContainedWithoutOverlap(popover, `${viewport.label} reopened`)

      await popover.getByRole('button', { name: 'Wyczyść', exact: true }).click()
      await popover.getByRole('button', { name: 'Zastosuj', exact: true }).click()
      await expect(popover).toBeHidden()
    }
  } finally {
    if (actor) await actor.cleanup()
  }
})
