import { expect } from '@playwright/test'
import { expectTextInsideHorizontalViewport, test } from './helpers/mobileEmptyState'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'inbox_ops'],
}

test('TC-INBOX-014: Polish processing-log empty state fits a narrow viewport', async ({ page, inboxScope }, testInfo) => {
  expect(inboxScope.inboxAddress).toBeTruthy()
  await page.setViewportSize({ width: 390, height: 844 })
  const emailsResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/inbox_ops/emails')
  await page.goto('/backend/inbox-ops/log')
  const emails = await emailsResponse
  expect(emails.status()).toBe(200)
  expect(await emails.json()).toMatchObject({ items: [], total: 0 })
  await expectTextInsideHorizontalViewport(page.getByText('Brak wyników.', { exact: true }))
  await expectTextInsideHorizontalViewport(page.getByText('Elementy pojawią się tutaj po dodaniu.', { exact: true }))
  await testInfo.attach('inbox-log-empty-pl-390px', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' })
})
