/**
 * TC-CRM-7206: Deal detail page fits a 390px viewport in English and Polish
 * Source: https://github.com/open-mercato/open-mercato/issues/7206
 * Follow-up QA coverage: https://github.com/open-mercato/open-mercato/issues/9426
 *
 * Verifies:
 * - At 390px (EN and PL) the deal detail page does not scroll horizontally
 * - Add activity header, activity-type buttons, Planned activities actions,
 *   Mark done, and AI action chips stay inside their cards without clipping or overlap
 * - Link existing / New from template stay inside their card on the Related documents tab (EN and PL)
 * - At desktop width (1440px) the composer header, activity-type row, and Mark done row keep single-row alignment
 */
import { test, expect, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import {
  createDealFixture,
  createPersonFixture,
  deleteEntityIfExists,
  readJsonSafe,
} from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'documents'] }

type ButtonContainmentReport = {
  missing: string[]
  overflowing: Array<{
    text: string
    right: number
    cardRight: number
    viewportWidth: number
    scrollWidth: number
    clientWidth: number
  }>
}

type ActivityTypeLayoutReport = {
  missing: string[]
  overflowing: Array<{ text: string; scrollWidth: number; clientWidth: number; right: number; cardRight: number }>
  overlaps: Array<{ first: string; second: string; overlapX: number; overlapY: number }>
  rowSpreadPx: number
}

async function assertNoHorizontalOverflow(page: Page, contextLabel: string): Promise<void> {
  const metrics = await page.evaluate(() => {
    const scrollWidth = document.documentElement.scrollWidth
    const clientWidth = document.documentElement.clientWidth
    window.scrollTo(9999, 0)
    const scrollX = window.scrollX
    window.scrollTo(0, 0)
    return { scrollWidth, clientWidth, scrollX }
  })
  expect(metrics.scrollWidth, `${contextLabel}: scrollWidth should fit clientWidth`).toBeLessThanOrEqual(
    metrics.clientWidth,
  )
  expect(metrics.scrollX, `${contextLabel}: document must not scroll horizontally`).toBe(0)
}

async function assertButtonsWithinCards(page: Page, labels: string[], contextLabel: string): Promise<void> {
  const report = await page.evaluate((targetLabels): ButtonContainmentReport => {
    const buttons = Array.from(document.querySelectorAll('main button'))
    const matchedLabels = new Set<string>()
    const overflowing: ButtonContainmentReport['overflowing'] = []

    for (const button of buttons) {
      const text = (button.textContent ?? '').trim()
      if (!targetLabels.includes(text)) continue
      const rect = button.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) continue

      let insideScroller = false
      let ancestor = button.parentElement
      while (ancestor && ancestor !== document.body) {
        const overflowX = getComputedStyle(ancestor).overflowX
        if (overflowX === 'auto' || overflowX === 'scroll') {
          insideScroller = true
          break
        }
        ancestor = ancestor.parentElement
      }
      if (insideScroller) continue

      matchedLabels.add(text)
      const card = button.parentElement?.closest('section, .rounded-2xl, .rounded-xl, .rounded-lg, .rounded-\\[10px\\]')
      const cardRight = Math.round(card ? card.getBoundingClientRect().right : window.innerWidth)
      const right = Math.round(rect.right)
      const scrollWidth = Math.round(button.scrollWidth)
      const clientWidth = Math.round(button.clientWidth)

      if (right > cardRight + 1 || right > window.innerWidth + 1 || scrollWidth > clientWidth + 1) {
        overflowing.push({
          text,
          right,
          cardRight,
          viewportWidth: window.innerWidth,
          scrollWidth,
          clientWidth,
        })
      }
    }

    const missing = targetLabels.filter((label) => !matchedLabels.has(label))
    return { missing, overflowing }
  }, labels)

  expect(report.missing, `${contextLabel}: expected action buttons should be rendered`).toEqual([])
  expect(report.overflowing, `${contextLabel}: action buttons should stay inside their cards without clipping`).toEqual([])
}

async function measureActivityTypeButtons(page: Page, labels: string[]): Promise<ActivityTypeLayoutReport> {
  return page.evaluate((targetLabels): ActivityTypeLayoutReport => {
    const found: Array<{
      text: string
      left: number
      right: number
      top: number
      bottom: number
      scrollWidth: number
      clientWidth: number
      cardRight: number
    }> = []

    const composerCard = Array.from(document.querySelectorAll('main .rounded-2xl')).find((el) =>
      targetLabels.every((label) => (el.textContent ?? '').includes(label)),
    )
    const scope = composerCard ?? document.querySelector('main') ?? document.body

    for (const label of targetLabels) {
      const button = Array.from(scope.querySelectorAll('button[aria-pressed]')).find(
        (el) => (el.textContent ?? '').trim() === label,
      )
      if (!button) continue
      const rect = button.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) continue
      const cardRight = Math.round(composerCard ? composerCard.getBoundingClientRect().right : window.innerWidth)
      found.push({
        text: label,
        left: Math.round(rect.left),
        right: Math.round(rect.right),
        top: Math.round(rect.top),
        bottom: Math.round(rect.bottom),
        scrollWidth: Math.round(button.scrollWidth),
        clientWidth: Math.round(button.clientWidth),
        cardRight,
      })
    }

    const foundNames = new Set(found.map((entry) => entry.text))
    const missing = targetLabels.filter((label) => !foundNames.has(label))
    const overflowing = found
      .filter(
        (entry) =>
          entry.scrollWidth > entry.clientWidth + 1 ||
          entry.right > entry.cardRight + 1 ||
          entry.right > window.innerWidth + 1,
      )
      .map(({ text, scrollWidth, clientWidth, right, cardRight }) => ({
        text,
        scrollWidth,
        clientWidth,
        right,
        cardRight,
      }))

    const overlaps: ActivityTypeLayoutReport['overlaps'] = []
    for (let firstIndex = 0; firstIndex < found.length; firstIndex += 1) {
      for (let secondIndex = firstIndex + 1; secondIndex < found.length; secondIndex += 1) {
        const first = found[firstIndex]
        const second = found[secondIndex]
        const overlapX = Math.min(first.right, second.right) - Math.max(first.left, second.left)
        const overlapY = Math.min(first.bottom, second.bottom) - Math.max(first.top, second.top)
        if (overlapX > 1 && overlapY > 1) {
          overlaps.push({ first: first.text, second: second.text, overlapX, overlapY })
        }
      }
    }

    const tops = found.map((entry) => entry.top)
    const rowSpreadPx = tops.length > 0 ? Math.max(...tops) - Math.min(...tops) : 0
    return { missing, overflowing, overlaps, rowSpreadPx }
  }, labels)
}

async function verticalCenter(page: Page, locatorText: string, role: 'button' | 'heading'): Promise<number> {
  const box = await page.getByRole(role, { name: locatorText }).first().boundingBox()
  expect(box, `${locatorText} should be rendered`).not.toBeNull()
  return box ? box.y + box.height / 2 : 0
}

async function openWorkspaceTab(page: Page, label: RegExp): Promise<void> {
  await expect(async () => {
    const tab = page.getByRole('tab', { name: label })
    if (await tab.isVisible()) {
      await tab.click()
      return
    }
    await page.getByTestId('detail-tabs-more').click({ timeout: 2_000 })
    await page.getByRole('menuitem', { name: label }).click({ timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
}

async function setUiLocale(page: Page, locale: 'en' | 'pl'): Promise<void> {
  const status = await page.evaluate(async (targetLocale) => {
    const response = await fetch('/api/auth/locale', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ locale: targetLocale }),
    })
    return response.status
  }, locale)
  expect(status, `switching locale to ${locale} should succeed`).toBe(200)
}

test.describe('TC-CRM-7206: deal detail page fits a 390px viewport', () => {
  test('deal detail page stays within viewport without overflow or overlap in EN and PL', async ({ page, request }) => {
    test.slow()
    const stamp = Date.now()
    const plannedTitle = `Planned call ${stamp}`
    const overdueTitle = `Overdue meeting ${stamp}`
    const completedTitle = `Completed call ${stamp}`
    const canceledTitle = `Canceled call ${stamp}`
    let token: string | null = null
    let personId: string | null = null
    let dealId: string | null = null
    let documentId: string | null = null

    try {
      token = await getAuthToken(request, 'admin')
      personId = await createPersonFixture(request, token, {
        firstName: 'Mobile',
        lastName: `Layout ${stamp}`,
        displayName: `Mobile Layout ${stamp}`,
      })
      dealId = await createDealFixture(request, token, { title: `QA Mobile Deal ${stamp}`, personIds: [personId] })

      const planned = await apiRequest(request, 'POST', '/api/customers/interactions', {
        token,
        data: {
          entityId: personId,
          dealId,
          interactionType: 'call',
          title: plannedTitle,
          status: 'planned',
          scheduledAt: new Date(Date.now() + 86_400_000).toISOString(),
        },
      })
      expect(planned.status(), 'planned activity should be created').toBeLessThan(400)

      const overdue = await apiRequest(request, 'POST', '/api/customers/interactions', {
        token,
        data: {
          entityId: personId,
          dealId,
          interactionType: 'meeting',
          title: overdueTitle,
          status: 'planned',
          scheduledAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
        },
      })
      expect(overdue.status(), 'overdue planned activity should be created').toBeLessThan(400)

      const completed = await apiRequest(request, 'POST', '/api/customers/interactions', {
        token,
        data: {
          entityId: personId,
          dealId,
          interactionType: 'call',
          title: completedTitle,
          status: 'done',
          occurredAt: new Date(Date.now() - 86_400_000).toISOString(),
        },
      })
      expect(completed.status(), 'completed activity should be created').toBeLessThan(400)

      const canceled = await apiRequest(request, 'POST', '/api/customers/interactions', {
        token,
        data: {
          entityId: personId,
          dealId,
          interactionType: 'call',
          title: canceledTitle,
          status: 'canceled',
          occurredAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
        },
      })
      expect(canceled.status(), 'canceled activity should be created').toBeLessThan(400)

      const documentResponse = await apiRequest(request, 'POST', '/api/documents', {
        token,
        data: { title: `QA Mobile Doc ${stamp}`, folderId: null },
      })
      expect(documentResponse.status(), 'document should be created').toBe(201)
      documentId = ((await readJsonSafe(documentResponse)) as { id?: string } | null)?.id ?? null
      expect(documentId, 'document id should be returned').toBeTruthy()
      const linkResponse = await apiRequest(request, 'POST', `/api/documents/${documentId}/links`, {
        token,
        data: {
          entityType: 'deal',
          entityId: dealId,
          label: `QA Mobile Deal ${stamp}`,
          href: `/backend/customers/deals/${dealId}`,
          source: 'related-panel',
        },
      })
      expect(linkResponse.status(), 'document should be linked to the deal').toBe(201)

      await login(page, 'admin')
      await setUiLocale(page, 'en')
      await page.setViewportSize({ width: 390, height: 844 })
      await page.goto(`/backend/customers/deals/${dealId}`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByText(completedTitle).first()).toBeVisible({ timeout: 30_000 })
      await expect(page.getByText(canceledTitle).first()).toBeVisible()
      await expect(page.getByRole('button', { name: 'Mark done' }).first()).toBeVisible()

      await assertNoHorizontalOverflow(page, 'EN 390px Activities tab')
      await assertButtonsWithinCards(
        page,
        ['Save activity', 'Schedule', 'Mark done', 'Transcription', 'Action items'],
        'EN 390px Activities tab',
      )

      const enMobileTypes = await measureActivityTypeButtons(page, ['Call', 'Email', 'Meeting', 'Note', 'Task'])
      expect(enMobileTypes.missing, 'all EN activity-type buttons should render').toEqual([])
      expect(enMobileTypes.overflowing, 'EN activity-type buttons should fit without overflow at 390px').toEqual([])
      expect(enMobileTypes.overlaps, 'EN activity-type buttons must not overlap at 390px').toEqual([])

      await openWorkspaceTab(page, /^Related documents/)
      await expect(page.getByRole('heading', { name: 'Related documents' })).toBeVisible({ timeout: 30_000 })
      await expect(page.getByRole('button', { name: 'New from template' })).toBeVisible({ timeout: 20_000 })

      await assertNoHorizontalOverflow(page, 'EN 390px Related documents tab')
      await assertButtonsWithinCards(page, ['Link existing', 'New from template'], 'EN 390px Related documents tab')

      // Polish 390px check — pins #7690 QA row 5 / #9426 activity-type overlap and longer localized labels
      await setUiLocale(page, 'pl')
      await page.goto(`/backend/customers/deals/${dealId}`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByText(completedTitle).first()).toBeVisible({ timeout: 30_000 })
      await expect(page.getByRole('button', { name: 'Zapisz aktywność' })).toBeVisible()

      await assertNoHorizontalOverflow(page, 'PL 390px Activities tab')
      await assertButtonsWithinCards(
        page,
        ['Zapisz aktywność', 'Zaplanuj', 'Oznacz jako wykonane'],
        'PL 390px Activities tab',
      )

      const plMobileTypes = await measureActivityTypeButtons(page, [
        'Telefon',
        'E-mail',
        'Spotkanie',
        'Notatka',
        'Zadanie',
      ])
      expect(plMobileTypes.missing, 'all PL activity-type buttons should render').toEqual([])
      expect(plMobileTypes.overflowing, 'PL activity-type buttons should fit without overflow at 390px').toEqual([])
      expect(plMobileTypes.overlaps, 'PL activity-type buttons must not overlap at 390px').toEqual([])

      await openWorkspaceTab(page, /^Powiązane dokumenty/)
      await expect(page.getByRole('heading', { name: 'Powiązane dokumenty' })).toBeVisible({ timeout: 30_000 })
      await expect(page.getByRole('button', { name: 'Nowy z szablonu' })).toBeVisible({ timeout: 20_000 })

      await assertNoHorizontalOverflow(page, 'PL 390px Related documents tab')
      await assertButtonsWithinCards(
        page,
        ['Powiąż istniejący', 'Nowy z szablonu'],
        'PL 390px Related documents tab',
      )

      // Desktop 1440px alignment checks (EN)
      await setUiLocale(page, 'en')
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.goto(`/backend/customers/deals/${dealId}`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByRole('button', { name: 'Save activity' })).toBeVisible({ timeout: 30_000 })
      await assertNoHorizontalOverflow(page, 'EN 1440px Activities tab')

      const headingCenter = await verticalCenter(page, 'Add activity', 'heading')
      const saveCenter = await verticalCenter(page, 'Save activity', 'button')
      expect(Math.abs(headingCenter - saveCenter), 'composer header should stay on one row on desktop').toBeLessThan(6)

      const enDesktopTypes = await measureActivityTypeButtons(page, ['Call', 'Email', 'Meeting', 'Note', 'Task'])
      expect(enDesktopTypes.missing, 'all EN activity-type buttons should render on desktop').toEqual([])
      expect(enDesktopTypes.overflowing, 'EN activity-type buttons should fit without overflow on desktop').toEqual([])
      expect(enDesktopTypes.overlaps, 'EN activity-type buttons must not overlap on desktop').toEqual([])
      expect(enDesktopTypes.rowSpreadPx, 'all 5 activity-type buttons should stay on one row on desktop').toBeLessThanOrEqual(2)

      const plannedEntry = page.locator('div.py-2\\.5', { hasText: plannedTitle }).last()
      await expect(plannedEntry).toBeVisible()
      const plannedBox = await plannedEntry.getByText(plannedTitle).first().boundingBox()
      const markDoneBox = await plannedEntry.getByRole('button', { name: 'Mark done' }).first().boundingBox()
      expect(plannedBox && markDoneBox, 'timeline row should be rendered').toBeTruthy()
      if (plannedBox && markDoneBox) {
        const plannedCenter = plannedBox.y + plannedBox.height / 2
        const markDoneCenter = markDoneBox.y + markDoneBox.height / 2
        expect(Math.abs(plannedCenter - markDoneCenter), 'Mark done should stay on the title row on desktop').toBeLessThan(12)
      }
    } finally {
      if (documentId && token) {
        await apiRequest(request, 'DELETE', `/api/documents/${documentId}`, { token }).catch(() => undefined)
      }
      await deleteEntityIfExists(request, token, '/api/customers/deals', dealId)
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
    }
  })
})
