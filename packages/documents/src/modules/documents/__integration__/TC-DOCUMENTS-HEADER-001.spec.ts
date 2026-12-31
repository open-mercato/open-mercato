import { expect, type APIRequestContext, type Page, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

export const integrationMeta = {
  dependsOnModules: ['documents'],
}

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number }

const VIEWPORTS = [
  { width: 1536, height: 900 },
  { width: 1280, height: 900 },
  { width: 1024, height: 768 },
  { width: 768, height: 900 },
  { width: 390, height: 844 },
] as const

const LOCALE_COPY = {
  en: {
    title: 'Document',
    backToList: 'Back to documents',
    unarchive: 'Unarchive',
  },
  pl: {
    title: 'Dokument',
    backToList: 'Wróć do dokumentów',
    unarchive: 'Przywróć z archiwum',
  },
} as const

function rectsOverlap(a: Rect, b: Rect): boolean {
  const tolerance = 1
  return !(
    a.right <= b.left + tolerance
    || a.left >= b.right - tolerance
    || a.bottom <= b.top + tolerance
    || a.top >= b.bottom - tolerance
  )
}

async function deleteDocumentIfExists(
  request: APIRequestContext,
  token: string | null,
  documentId: string | null,
): Promise<void> {
  if (!token || !documentId) return
  const detail = await apiRequest(request, 'GET', `/api/documents/${encodeURIComponent(documentId)}`, { token }).catch(() => null)
  const body = detail ? await readJsonSafe<{ updatedAt?: string }>(detail) : null
  await request.fetch(`/api/documents/${encodeURIComponent(documentId)}`, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body?.updatedAt ? { [OPTIMISTIC_LOCK_HEADER_NAME]: body.updatedAt } : {}),
    },
  }).catch(() => undefined)
}

async function assertNoHeaderOverlap(page: Page, expectedTitle: string, expectedBack: string, context: string): Promise<void> {
  const heading = page.getByRole('heading', { level: 1, name: expectedTitle, exact: true })
  const backLink = page.getByRole('link', { name: expectedBack, exact: true })
  await expect(heading, context).toBeVisible({ timeout: 30_000 })
  await expect(backLink, context).toBeVisible({ timeout: 30_000 })
  await expect(backLink, `${context}: back link href`).toHaveAttribute('href', '/backend/documents')
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))

  const geometry = await page.evaluate(({ title, back }) => {
    const h1 = [...document.querySelectorAll('h1')].find((node) => node.textContent?.trim() === title)
    const link = [...document.querySelectorAll('a')].find((node) => node.textContent?.trim() === back)
    const header = document.querySelector('[data-slot="page-header"]')
    const actionsContainer = document.querySelector('[data-slot="page-header-actions"]')
    if (!h1 || !link || !header || !actionsContainer) return null

    const range = document.createRange()
    range.selectNodeContents(h1)
    const h1Rect = range.getBoundingClientRect()
    const linkRect = link.getBoundingClientRect()
    const actionRects = [...actionsContainer.querySelectorAll('button, a')]
      .map((node) => {
        const rect = node.getBoundingClientRect()
        return {
          label: node.getAttribute('aria-label') || node.textContent?.trim() || node.tagName,
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height,
        }
      })
      .filter((rect) => rect.width > 0 && rect.height > 0)

    return {
      backInsideHeader: header.contains(link),
      backInsideActions: actionsContainer.contains(link),
      h1: { left: h1Rect.left, top: h1Rect.top, right: h1Rect.right, bottom: h1Rect.bottom, width: h1Rect.width, height: h1Rect.height },
      link: { left: linkRect.left, top: linkRect.top, right: linkRect.right, bottom: linkRect.bottom, width: linkRect.width, height: linkRect.height },
      actions: actionRects,
      headerScrollWidth: header.scrollWidth,
      headerClientWidth: header.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }
  }, { title: expectedTitle, back: expectedBack })

  expect(geometry, `${context}: header elements must exist`).not.toBeNull()
  expect(geometry!.backInsideHeader, `${context}: back link must stay outside page-header`).toBe(false)
  expect(geometry!.backInsideActions, `${context}: back link must stay outside page-header-actions`).toBe(false)
  expect(rectsOverlap(geometry!.h1, geometry!.link), `${context}: heading overlaps back link`).toBe(false)
  for (const action of geometry!.actions) {
    expect(rectsOverlap(geometry!.h1, action), `${context}: heading overlaps action "${action.label}"`).toBe(false)
  }
  expect(geometry!.headerScrollWidth, `${context}: horizontal header overflow`).toBeLessThanOrEqual(geometry!.headerClientWidth + 1)
  expect(geometry!.scrollWidth, `${context}: horizontal page overflow`).toBeLessThanOrEqual(geometry!.innerWidth + 1)
}

test.describe('TC-DOCUMENTS-HEADER-001: document detail header layout without overlap', () => {
  for (const locale of ['en', 'pl'] as const) {
    const copy = LOCALE_COPY[locale]

    test(`keeps back link, heading, and actions separated across viewports (${locale})`, async ({ page, request }) => {
      let token: string | null = null
      let documentId: string | null = null

      try {
        token = await getAuthToken(request, 'admin')
        const created = await apiRequest(request, 'POST', '/api/documents', {
          token,
          data: { title: `TC-DOCUMENTS-HEADER-001 ${locale} ${Date.now()}`, folderId: null },
        })
        expect(created.status()).toBe(201)
        const createdBody = await readJsonSafe<{ id?: string; updatedAt?: string }>(created)
        documentId = expectId(createdBody?.id, 'created document id')
        const updatedAt = expectId(createdBody?.updatedAt, 'created document updatedAt')

        await setAuthSessionCookies(page, token, { locale })
        await page.goto(`/backend/documents/${encodeURIComponent(documentId)}`, { waitUntil: 'domcontentloaded' })

        for (const viewport of VIEWPORTS) {
          await page.setViewportSize(viewport)
          await assertNoHeaderOverlap(page, copy.title, copy.backToList, `${locale} active ${viewport.width}x${viewport.height}`)
        }

        const archiveResponse = await request.fetch(`/api/documents/${encodeURIComponent(documentId)}/archive`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            [OPTIMISTIC_LOCK_HEADER_NAME]: updatedAt,
          },
        })
        expect(archiveResponse.status(), 'archive document for longer button label').toBe(200)

        await page.reload({ waitUntil: 'domcontentloaded' })
        await expect(
          page.locator('[data-slot="page-header-actions"]').getByRole('button', { name: copy.unarchive, exact: true }),
          `${locale} archived unarchive button must be rendered`,
        ).toBeVisible({ timeout: 30_000 })
        for (const viewport of VIEWPORTS) {
          await page.setViewportSize(viewport)
          await assertNoHeaderOverlap(page, copy.title, copy.backToList, `${locale} archived ${viewport.width}x${viewport.height}`)
        }

        await page.getByRole('link', { name: copy.backToList, exact: true }).click()
        await expect(page).toHaveURL(/\/backend\/documents(?:[/?#]|$)/)
      } finally {
        await deleteDocumentIfExists(request, token, documentId)
      }
    })
  }
})
