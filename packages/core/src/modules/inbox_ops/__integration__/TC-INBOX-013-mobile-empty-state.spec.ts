import { expect } from '@playwright/test'
import pl from '../i18n/pl.json' with { type: 'json' }
import { expectTextInsideHorizontalViewport, test } from './helpers/mobileEmptyState'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'inbox_ops'],
}

test('TC-INBOX-013: Polish onboarding instructions and forwarding address fit a narrow viewport', async ({ page, inboxScope }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const proposalsResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/inbox_ops/proposals')
  const countsResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/inbox_ops/proposals/counts')
  await page.goto('/backend/inbox-ops')
  const proposals = await proposalsResponse
  expect(proposals.status()).toBe(200)
  expect(await proposals.json()).toMatchObject({ items: [], total: 0 })
  const counts = await countsResponse
  expect(counts.status()).toBe(200)
  expect(await counts.json()).toMatchObject({ pending: 0, partial: 0, accepted: 0, rejected: 0 })
  await expectTextInsideHorizontalViewport(page.getByRole('heading', { name: pl['inbox_ops.empty.title'], exact: true }))
  for (const [index, key] of ['inbox_ops.empty.step1', 'inbox_ops.empty.step2', 'inbox_ops.empty.step3'].entries()) {
    await expectTextInsideHorizontalViewport(page.getByText(`${index + 1}. ${pl[key as keyof typeof pl]}`, { exact: true }))
  }
  await expectTextInsideHorizontalViewport(page.getByText(inboxScope.inboxAddress, { exact: true }))
  await expectTextInsideHorizontalViewport(page.getByRole('button', { name: pl['inbox_ops.settings.copy'], exact: true }))
  await testInfo.attach('inbox-onboarding-pl-390px', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' })
})
