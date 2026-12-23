import { expect, test, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  composeInternalMessage,
  composeMessageWithToken,
  deleteMessageIfExists,
  getRoleTokens,
} from './helpers'

/**
 * TC-MSG-1976-list-clarity: Real-browser coverage for issue #1976.
 * Verifies:
 *  - The `All` folder shows a translated explanation of why bulk actions are unavailable
 *    and hides row selection checkboxes, while other folders keep bulk selection and hide the notice.
 *  - Draft rows display translated draft status (with matching title and accessible name that does
 *    not claim the draft was sent) instead of a dangling `—` placeholder in both Drafts and All.
 *  - Sent rows continue to display a timestamp and `messages.openMessageDetailedA11y`.
 *  - Both EN and PL locales render cleanly, including mobile (375px) viewport containment.
 */

type LocaleCopy = {
  folderSelector: string
  searchPlaceholder: string
  folders: { inbox: string; sent: string; drafts: string; archived: string; all: string }
  allNotice: string
  draftStatus: string
  draftAriaPrefix: string
  sentAriaWord: RegExp
}

const LOCALE_COPY: Record<'en' | 'pl', LocaleCopy> = {
  en: {
    folderSelector: 'Folder:',
    searchPlaceholder: 'Search messages',
    folders: {
      inbox: 'Inbox',
      sent: 'Sent',
      drafts: 'Drafts',
      archived: 'Archived',
      all: 'All',
    },
    allNotice:
      'Bulk actions are unavailable in All because it mixes sent, received, and draft messages. Switch to Inbox, Archived, Sent, or Drafts to select messages in bulk.',
    draftStatus: 'Draft',
    draftAriaPrefix: 'Open draft ',
    sentAriaWord: /,\s*sent(?:\s|$)/iu,
  },
  pl: {
    folderSelector: 'Folder:',
    searchPlaceholder: 'Szukaj wiadomości',
    folders: {
      inbox: 'Odebrane',
      sent: 'Wysłane',
      drafts: 'Szkice',
      archived: 'Archiwum',
      all: 'Wszystkie',
    },
    allNotice:
      'Akcje zbiorcze są niedostępne w folderze Wszystkie, ponieważ łączy on wiadomości wysłane, odebrane i szkice. Przejdź do folderu Odebrane, Archiwum, Wysłane lub Szkice, aby zaznaczać wiadomości zbiorczo.',
    draftStatus: 'Szkic',
    draftAriaPrefix: 'Otwórz szkic ',
    sentAriaWord: /,\s*wysłaną(?:\s|$)/iu,
  },
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function setLocale(page: Page, locale: 'en' | 'pl'): Promise<boolean> {
  const response = await page.request.post('/api/auth/locale', { data: { locale } })
  if (response.status() === 409) return false
  expect(response.ok(), `POST /api/auth/locale should accept "${locale}": ${response.status()}`).toBeTruthy()
  return true
}

async function searchMessagesLocalized(page: Page, placeholder: string, searchValue: string): Promise<void> {
  const input = page.getByPlaceholder(placeholder)
  const expectedSearch = searchValue.trim()
  const matchesSearch = (url: URL) => (url.searchParams.get('search') ?? '') === expectedSearch
  if ((await input.inputValue()).trim() !== expectedSearch) {
    await Promise.all([
      page.waitForResponse((response) => {
        if (response.request().method() !== 'GET' || !response.ok()) return false
        const url = new URL(response.url())
        return url.pathname === '/api/messages' && matchesSearch(url)
      }),
      input.fill(searchValue),
    ])
  }
  await page.waitForURL(matchesSearch)
}

async function switchFolder(page: Page, selectorPrefix: string, folderLabel: string): Promise<void> {
  const targetFolder = page.getByRole('menuitemradio', { name: new RegExp(`^${escapeRegex(folderLabel)}$`, 'i') })
  const listResponsePromise = page
    .waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        /\/api\/messages(?:\?|$)/.test(response.url()) &&
        response.ok(),
      { timeout: 10_000 },
    )
    .catch(() => null)
  await page.getByRole('button', { name: new RegExp(escapeRegex(selectorPrefix), 'i') }).click()
  await targetFolder.click()
  await expect(targetFolder).toBeHidden()
  await listResponsePromise
}

async function expectDraftRowClarity(
  row: ReturnType<Page['locator']>,
  copy: LocaleCopy,
): Promise<void> {
  await expect(row).toBeVisible()
  const statusEl = row.getByText(copy.draftStatus, { exact: true })
  await expect(statusEl).toHaveAttribute('title', copy.draftStatus)
  await expect(row.getByText('—', { exact: true })).toHaveCount(0)
  const draftAria = (await row.locator('[role="button"]').first().getAttribute('aria-label')) ?? ''
  expect(draftAria).toContain(copy.draftAriaPrefix)
  expect(draftAria).not.toMatch(copy.sentAriaWord)
  expect(draftAria).not.toContain('—')
  // Confirm the draft status label stays within the visible table viewport (not clipped off-screen).
  const isWithinViewport = await statusEl.evaluate((el) => {
    const rect = el.getBoundingClientRect()
    const scrollContainer = el.closest('.isolate')
    const maxRight = scrollContainer
      ? Math.min(scrollContainer.getBoundingClientRect().right, window.innerWidth)
      : window.innerWidth
    return rect.width > 0 && rect.right <= maxRight + 1
  })
  expect(isWithinViewport).toBe(true)
}

test.describe('TC-MSG-1976-list-clarity: Messages All-folder notice and draft status display', () => {
  for (const locale of ['en', 'pl'] as const) {
    test(`verifies All-folder explanation and draft metadata in ${locale}`, async ({ page, request }) => {
      const copy = LOCALE_COPY[locale]
      const prefix = `QA TC-MSG-1976 ${locale} ${Date.now()}`
      const draftSubject = `${prefix} note`
      const sentSubject = `${prefix} outbound`
      let adminToken: string | null = null
      let draftId: string | null = null
      let sentId: string | null = null
      let localeSwitched = false

      try {
        const tokens = await getRoleTokens(request)
        adminToken = tokens.adminToken

        draftId = await composeMessageWithToken(request, adminToken, {
          recipients: [],
          subject: draftSubject,
          body: 'Unpublished message body',
          isDraft: true,
        })

        const sent = await composeInternalMessage(request, {
          subject: sentSubject,
          body: 'Delivered message body',
          senderRole: 'admin',
          recipientRole: 'employee',
        })
        sentId = sent.messageId

        await login(page, 'admin')
        localeSwitched = await setLocale(page, locale)
        if (!localeSwitched) {
          test.skip(true, 'Locale is pinned via OM_FORCE_LOCALE in this environment')
          return
        }

        await Promise.all([
          page.waitForResponse((response) => {
            if (response.request().method() !== 'GET' || !response.ok()) return false
            const url = new URL(response.url())
            return url.pathname === '/api/messages' && url.searchParams.get('folder') === 'inbox'
          }),
          page.goto('/backend/messages', { waitUntil: 'load' }),
        ])
        await searchMessagesLocalized(page, copy.searchPlaceholder, prefix)

        // Inbox: notice hidden.
        const notice = page.getByRole('status').filter({ hasText: copy.allNotice })
        await expect(notice).toHaveCount(0)

        // All: notice visible, bulk selection checkboxes absent, draft row shows translated status instead of dash.
        await switchFolder(page, copy.folderSelector, copy.folders.all)
        await expect(notice).toBeVisible()
        await expect(page.locator('tbody input[type="checkbox"], tbody [role="checkbox"]')).toHaveCount(0)

        const draftRowAll = page.locator('tbody tr').filter({ hasText: draftSubject })
        await expectDraftRowClarity(draftRowAll, copy)

        // Sent row in All still keeps a sent timestamp and sent aria-label.
        const sentRowAll = page.locator('tbody tr').filter({ hasText: sentSubject })
        await expect(sentRowAll).toBeVisible()
        await expect(sentRowAll.getByText(copy.draftStatus, { exact: true })).toHaveCount(0)
        const sentAriaAll = (await sentRowAll.locator('[role="button"]').first().getAttribute('aria-label')) ?? ''
        expect(sentAriaAll).toMatch(copy.sentAriaWord)

        // Mobile viewport containment in All folder.
        await page.setViewportSize({ width: 375, height: 812 })
        await expect(notice).toBeVisible()
        await expect
          .poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
          .toBeLessThanOrEqual(1)
        await page.setViewportSize({ width: 1280, height: 800 })

        // Drafts: notice hidden, bulk selection checkbox present, draft status shown instead of dash.
        await switchFolder(page, copy.folderSelector, copy.folders.drafts)
        await expect(notice).toHaveCount(0)
        const draftRow = page.locator('tbody tr').filter({ hasText: draftSubject })
        await expectDraftRowClarity(draftRow, copy)
        await expect(draftRow.locator('input[type="checkbox"], [role="checkbox"]').first()).toBeVisible()

        // Sent: notice hidden, bulk selection checkbox present.
        await switchFolder(page, copy.folderSelector, copy.folders.sent)
        await expect(notice).toHaveCount(0)
        const sentRow = page.locator('tbody tr').filter({ hasText: sentSubject })
        await expect(sentRow).toBeVisible()
        await expect(sentRow.locator('input[type="checkbox"], [role="checkbox"]').first()).toBeVisible()

        // Archived: notice hidden.
        await switchFolder(page, copy.folderSelector, copy.folders.archived)
        await expect(notice).toHaveCount(0)
      } finally {
        await deleteMessageIfExists(request, adminToken, draftId)
        await deleteMessageIfExists(request, adminToken, sentId)
        if (localeSwitched) {
          const restoreResponse = await page.request.post('/api/auth/locale', { data: { locale: 'en' } })
          expect(restoreResponse.ok(), `Failed to restore admin locale: ${restoreResponse.status()}`).toBe(true)
        }
      }
    })
  }
})
