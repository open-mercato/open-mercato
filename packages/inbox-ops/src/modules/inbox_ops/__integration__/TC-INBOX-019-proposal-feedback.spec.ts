import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'

// Keep the response sequence deterministic. This exercises the real proposal UI
// without relying on an extraction model or delivering an email.
test('TC-INBOX-019: partial execution refreshes the proposal and a sent draft cannot be sent again', async ({ page }) => {
  const proposalId = randomUUID()
  const endpoint = `/api/inbox_ops/proposals/${proposalId}`
  const now = new Date().toISOString()
  const drafts = [0, 1, 2].map((sortOrder) => ({
    id: randomUUID(), proposalId, sortOrder, actionType: 'draft_reply', confidence: '0.95',
    description: `Draft ${sortOrder + 1}`, status: 'pending', updatedAt: now,
    payload: { to: 'buyer@example.test', subject: 'Order update', body: `Reviewed reply body ${sortOrder + 1}` },
  }))
  let attempted = false
  await login(page, 'admin')
  await page.route(`**${endpoint}`, (route) => route.fulfill({
    json: {
      proposal: { id: proposalId, summary: 'Order review', participants: [], confidence: '0.95', status: attempted ? 'partial' : 'pending' },
      email: { id: proposalId, subject: 'Order review', receivedAt: now, status: 'processed', cleanedText: 'Order details' },
      discrepancies: [],
      actions: attempted ? [
        { ...drafts[0], status: 'executed', metadata: { replySentAt: now } },
        { ...drafts[1], status: 'failed', executionError: 'Could not save draft' },
        drafts[2],
      ] : drafts,
    },
  }))
  await page.route(`**${endpoint}/accept-all`, (route) => {
    attempted = true
    return route.fulfill({ json: { ok: false, succeeded: 1, failed: 1, untouched: 1, stoppedOnFailure: true } })
  })

  await page.goto(`/backend/inbox-ops/proposals/${proposalId}`)
  await page.getByRole('button', { name: 'Accept All', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(page.getByText('1 executed, 1 failed, 1 untouched').first()).toBeVisible()
  await expect(page.getByText('Could not save draft')).toBeVisible()
  await expect(page.getByText('Reviewed reply body 1')).toBeVisible()
  await expect(page.getByText('Reply sent successfully')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Send Reply' })).toHaveCount(0)
  let reloaded = false
  await page.route(`**${endpoint}/actions/${drafts[1].id}/accept`, (route) => {
    drafts[1].description = 'Updated after retry'
    reloaded = true
    return route.fulfill({ status: 503, json: { error: 'Action committed. Retry to finish reconciliation.' } })
  })
  await page.getByRole('button', { name: 'Retry', exact: true }).click()
  await expect(page.getByText('Updated after retry')).toBeVisible()
  expect(reloaded).toBe(true)
})
