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

  for (const item of items) {
    await expect(item.locator, `${viewportLabel}: ${item.label} is visible`).toBeVisible()
    await expect(item.locator, `${viewportLabel}: ${item.label} stays in viewport`).toBeInViewport({ ratio: 1 })
  }

  // Measure the popover and all footer items atomically in one layout frame so async
  // toolbar chip shifts that reposition Floating UI between RPCs cannot skew boxes.
  await expect
    .poll(async () => {
      const snapshot = await popover.evaluate((root) => {
        let animating = false
        for (let node: Element | null = root; node; node = node.parentElement) {
          if (node.getAnimations().some((animation) => animation.playState === 'running' || animation.pending)) {
            animating = true
            break
          }
        }
        const toBox = (el: Element): Box => {
          const rect = el.getBoundingClientRect()
          return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
        }
        const statusEl = Array.from(root.querySelectorAll('span')).find(
          (el) => el.textContent?.trim() === 'Zakres ustawiony',
        )
        const buttons = Array.from(root.querySelectorAll('button'))
        const findButton = (label: string) => buttons.find((el) => el.textContent?.trim() === label)
        const entries: Array<{ label: string; element: Element | undefined }> = [
          { label: 'Zakres ustawiony', element: statusEl },
          { label: 'Wyczyść', element: findButton('Wyczyść') },
          { label: 'Anuluj', element: findButton('Anuluj') },
          { label: 'Zastosuj', element: findButton('Zastosuj') },
        ]
        return {
          animating,
          popoverBox: toBox(root),
          measured: entries.map((entry) => ({
            label: entry.label,
            box: entry.element ? toBox(entry.element) : null,
          })),
        }
      })

      if (snapshot.animating) {
        return `${viewportLabel}: popover animation still running`
      }
      const { popoverBox } = snapshot
      if (popoverBox.width <= 0 || popoverBox.height <= 0) {
        return `${viewportLabel}: popover has an empty bounding box`
      }

      const resolved: Array<{ label: string; box: Box }> = []
      for (const item of snapshot.measured) {
        if (!item.box || item.box.width <= 0 || item.box.height <= 0) {
          return `${viewportLabel}: ${item.label} has no bounding box`
        }
        const rect = item.box
        if (rect.x < popoverBox.x - 1) {
          return `${viewportLabel}: ${item.label} left edge outside popover (${rect.x} < ${popoverBox.x - 1})`
        }
        if (rect.x + rect.width > popoverBox.x + popoverBox.width + 1) {
          return `${viewportLabel}: ${item.label} right edge outside popover (${rect.x + rect.width} > ${popoverBox.x + popoverBox.width + 1})`
        }
        if (rect.y < popoverBox.y - 1) {
          return `${viewportLabel}: ${item.label} top edge outside popover (${rect.y} < ${popoverBox.y - 1})`
        }
        if (rect.y + rect.height > popoverBox.y + popoverBox.height + 1) {
          return `${viewportLabel}: ${item.label} bottom edge outside popover (${rect.y + rect.height} > ${popoverBox.y + popoverBox.height + 1})`
        }
        resolved.push({ label: item.label, box: rect })
      }

      const statusBox = resolved.find((item) => item.label === 'Zakres ustawiony')!.box
      const cancelBox = resolved.find((item) => item.label === 'Anuluj')!.box
      const clearance = cancelBox.x - (statusBox.x + statusBox.width)
      if (clearance < 4) {
        return `${viewportLabel}: Zakres ustawiony clearance from Anuluj too small (${clearance} < 4)`
      }

      for (let firstIndex = 0; firstIndex < resolved.length; firstIndex += 1) {
        for (let secondIndex = firstIndex + 1; secondIndex < resolved.length; secondIndex += 1) {
          const first = resolved[firstIndex]
          const second = resolved[secondIndex]
          if (boxesOverlap(first.box, second.box)) {
            return `${viewportLabel}: ${first.label} overlaps ${second.label}`
          }
        }
      }

      return null
    }, { message: `${viewportLabel}: footer elements must stay contained inside popover without overlap` })
    .toBeNull()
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
