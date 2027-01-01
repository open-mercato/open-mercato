import { expect, test, type Page, type Request } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { acknowledgeGlobalNotices, login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { deleteMessageIfExists, expectFlashMessage } from './helpers'
import { useRaisedExternalEmailBudget } from './scheduledSendFixtures'

function isComposePost(request: Request) {
  return request.method() === 'POST' && new URL(request.url()).pathname === '/api/messages'
}

async function openPublicCompose(page: Page) {
  await Promise.all([
    page.waitForResponse((response) =>
      response.request().method() === 'GET'
      && new URL(response.url()).pathname === '/api/messages/types'
      && response.ok(),
    ),
    page.goto('/backend/messages/compose', { waitUntil: 'domcontentloaded' }),
  ])

  const publicRadio = page.getByRole('radio', { name: 'Public', exact: true })
  await publicRadio.click()
  await expect(publicRadio).toHaveAttribute('aria-checked', 'true')
}

test.describe('TC-MSG-15024: Invalid and over-limit external recipients in public compose', () => {
  useRaisedExternalEmailBudget()

  test('keeps invalid address visible, blocks Send and Ctrl+Enter until fixed, and sends to all valid recipients', async ({ page, request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const validFirst = `klient1-${stamp}@example.com`
    const invalidAddress = `jan.kowalski-${stamp}@firma`
    const fixedSecond = `jan.kowalski-${stamp}@firma.pl`
    const subjectText = `QA TC-MSG-15024 invalid recipient ${stamp}`
    const bodyText = 'Verify invalid external recipient is never silently dropped.'
    let createdMessageId: string | null = null

    try {
      await login(page, 'admin')
      await acknowledgeGlobalNotices(page)
      await openPublicCompose(page)

      const emailInput = page.getByPlaceholder('Type an email address and press Enter', { exact: true })
      const subjectInput = page.getByRole('textbox', { name: 'Subject', exact: true })
      const bodyInput = page.getByPlaceholder('Write your message...', { exact: true })
      const sendButton = page.getByRole('button', { name: 'Send', exact: true })

      await emailInput.fill(validFirst)
      await emailInput.press('Enter')
      await expect(page.getByText(validFirst, { exact: true })).toBeVisible()
      await expect(page.getByText('1 / 50', { exact: true })).toBeVisible()

      // Step 3-4: invalid address stays visible with inline error after Enter
      await emailInput.fill(invalidAddress)
      await emailInput.press('Enter')
      await expect(emailInput).toHaveValue(invalidAddress)
      await expect(emailInput).toHaveAttribute('aria-invalid', 'true')
      const expectedError = `Invalid email address: ${invalidAddress}`
      await expect(page.getByRole('alert').filter({ hasText: expectedError }).first()).toBeVisible()

      // Step 5: uncommitted invalid address blocks Ctrl+Enter and Send click without posting
      const sentRequests: Request[] = []
      page.on('request', (browserRequest) => {
        if (isComposePost(browserRequest)) sentRequests.push(browserRequest)
      })

      await subjectInput.fill(subjectText)
      await bodyInput.fill(bodyText)

      await emailInput.fill(invalidAddress)
      await emailInput.press('Control+Enter')
      await expectFlashMessage(page, expectedError)
      await expect(emailInput).toHaveValue(invalidAddress)
      expect(sentRequests).toHaveLength(0)

      await sendButton.click()
      await expectFlashMessage(page, expectedError)
      await expect(emailInput).toHaveValue(invalidAddress)
      expect(sentRequests).toHaveLength(0)

      // Fix the address and send
      await emailInput.fill(fixedSecond)
      await emailInput.press('Enter')
      await expect(page.getByText(fixedSecond, { exact: true })).toBeVisible()
      await expect(page.getByText('2 / 50', { exact: true })).toBeVisible()

      const [response] = await Promise.all([
        page.waitForResponse((candidate) => isComposePost(candidate.request())),
        sendButton.click(),
      ])
      expect(response.status()).toBe(201)
      const created = (await response.json()) as { id?: string }
      createdMessageId = created.id ?? null
      expect(createdMessageId).toBeTruthy()

      const detailRes = await apiRequest(request, 'GET', `/api/messages/${encodeURIComponent(createdMessageId!)}`, { token })
      expect(detailRes.ok()).toBe(true)
      const detail = (await detailRes.json()) as {
        externalParticipants?: Array<{ email: string }>
      }
      const participantEmails = (detail.externalParticipants ?? []).map((participant) => participant.email)
      expect(participantEmails).toEqual(expect.arrayContaining([validFirst, fixedSecond]))
    } finally {
      await deleteMessageIfExists(request, token, createdMessageId)
    }
  })

  test('reports rejected addresses above 50, blocks Send until cleared, and sends 50 once resolved', async ({ page, request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    let createdMessageId: string | null = null

    try {
      await login(page, 'admin')
      await acknowledgeGlobalNotices(page)
      await openPublicCompose(page)

      const emailInput = page.getByPlaceholder('Type an email address and press Enter', { exact: true })
      const subjectInput = page.getByRole('textbox', { name: 'Subject', exact: true })
      const bodyInput = page.getByPlaceholder('Write your message...', { exact: true })
      const sendButton = page.getByRole('button', { name: 'Send', exact: true })

      const fiftyTwo = Array.from({ length: 52 }, (_, index) => `limit-${stamp}-${index + 1}@example.com`).join(', ')
      await emailInput.fill(fiftyTwo)
      await emailInput.press('Enter')

      const addr51 = `limit-${stamp}-51@example.com`
      const addr52 = `limit-${stamp}-52@example.com`
      const expectedLimitError = `You can add up to 50 recipients. Not added: ${addr51}, ${addr52}`

      await expect(page.getByText('50 / 50', { exact: true })).toBeVisible()
      await expect(emailInput).toHaveValue(`${addr51}, ${addr52}`)
      await expect(emailInput).toHaveAttribute('aria-invalid', 'true')
      const alert = page.getByRole('alert').filter({ hasText: expectedLimitError }).first()
      await expect(alert).toBeVisible()

      const sentRequests: Request[] = []
      page.on('request', (browserRequest) => {
        if (isComposePost(browserRequest)) sentRequests.push(browserRequest)
      })

      await subjectInput.fill(`QA TC-MSG-15024 limit ${stamp}`)
      await bodyInput.fill('Should stay blocked while overflow addresses remain.')
      await sendButton.click()

      await expectFlashMessage(page, expectedLimitError)
      expect(sentRequests).toHaveLength(0)

      // Clear overflow addresses -> error clears and Send succeeds with the 50 valid addresses
      await emailInput.fill('')
      await expect(page.getByRole('alert').filter({ hasText: expectedLimitError })).toHaveCount(0)

      const [response] = await Promise.all([
        page.waitForResponse((candidate) => isComposePost(candidate.request())),
        sendButton.click(),
      ])
      expect(response.status()).toBe(201)
      const created = (await response.json()) as { id?: string }
      createdMessageId = created.id ?? null
      expect(createdMessageId).toBeTruthy()

      const detailRes = await apiRequest(request, 'GET', `/api/messages/${encodeURIComponent(createdMessageId!)}`, { token })
      expect(detailRes.ok()).toBe(true)
      const detail = (await detailRes.json()) as {
        externalParticipants?: Array<{ email: string }>
      }
      expect(detail.externalParticipants ?? []).toHaveLength(50)
    } finally {
      await deleteMessageIfExists(request, token, createdMessageId)
    }
  })
})
