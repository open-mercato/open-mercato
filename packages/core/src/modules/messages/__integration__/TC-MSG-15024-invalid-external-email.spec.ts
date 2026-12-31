import { expect, test, type Request } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { acknowledgeGlobalNotices, login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { deleteMessageIfExists } from './helpers'

function isComposePost(request: Request) {
  return request.method() === 'POST' && new URL(request.url()).pathname === '/api/messages'
}

test.describe('TC-MSG-15024: Invalid and over-limit external recipients in public compose', () => {
  test('keeps invalid address visible, blocks Send until fixed, and sends to all valid recipients', async ({ page, request }) => {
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
      await page.goto('/backend/messages/compose', { waitUntil: 'domcontentloaded' })

      await page.getByRole('radio', { name: 'Public', exact: true }).click()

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
      await expect(page.getByRole('alert').filter({ hasText: invalidAddress }).first()).toBeVisible()

      // Step 5: uncommitted invalid address blocks Send without posting
      const sentRequests: Request[] = []
      page.on('request', (browserRequest) => {
        if (isComposePost(browserRequest)) sentRequests.push(browserRequest)
      })

      await subjectInput.fill(subjectText)
      await bodyInput.fill(bodyText)
      await emailInput.fill(invalidAddress)
      await sendButton.click()

      await expect(emailInput).toHaveValue(invalidAddress)
      await expect(page.getByRole('alert').filter({ hasText: invalidAddress }).first()).toBeVisible()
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
        externalEmail?: string
        externalParticipants?: Array<{ email: string }>
      }
      const participantEmails = (detail.externalParticipants ?? []).map((participant) => participant.email)
      expect(participantEmails).toEqual(expect.arrayContaining([validFirst, fixedSecond]))
    } finally {
      await deleteMessageIfExists(request, token, createdMessageId)
    }
  })

  test('reports rejected addresses above 50 and blocks Send until resolved', async ({ page }) => {
    await login(page, 'admin')
    await acknowledgeGlobalNotices(page)
    await page.goto('/backend/messages/compose', { waitUntil: 'domcontentloaded' })

    await page.getByRole('radio', { name: 'Public', exact: true }).click()

    const emailInput = page.getByPlaceholder('Type an email address and press Enter', { exact: true })
    const subjectInput = page.getByRole('textbox', { name: 'Subject', exact: true })
    const bodyInput = page.getByPlaceholder('Write your message...', { exact: true })
    const sendButton = page.getByRole('button', { name: 'Send', exact: true })

    const fiftyTwo = Array.from({ length: 52 }, (_, index) => `limit-test-${index + 1}@example.com`).join(', ')
    await emailInput.fill(fiftyTwo)
    await emailInput.press('Enter')

    await expect(page.getByText('50 / 50', { exact: true })).toBeVisible()
    await expect(emailInput).toHaveValue('limit-test-51@example.com, limit-test-52@example.com')
    await expect(emailInput).toHaveAttribute('aria-invalid', 'true')
    const alert = page.getByRole('alert').filter({ hasText: 'limit-test-51@example.com' }).first()
    await expect(alert).toBeVisible()
    await expect(alert).toContainText('limit-test-52@example.com')

    const sentRequests: Request[] = []
    page.on('request', (browserRequest) => {
      if (isComposePost(browserRequest)) sentRequests.push(browserRequest)
    })

    await subjectInput.fill('Limit check')
    await bodyInput.fill('Should stay blocked while overflow addresses remain.')
    await sendButton.click()

    await expect(alert).toBeVisible()
    expect(sentRequests).toHaveLength(0)
  })
})
