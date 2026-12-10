import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

const accessPath = '/api/audit_logs/audit-logs/access'

type AccessLogResponse = {
  items: unknown[]
  retention: {
    coreRetentionDays: number
    nonCoreRetentionHours: number
    coreResourceKinds: string[]
  }
}

test('displays the live retention policy on the Access Log tab even with no matches', async ({ page }) => {
  await login(page, 'admin')
  await page.context().addCookies([{ name: 'locale', value: 'en', url: new URL(page.url()).origin }])
  const initialAccessResponse = page.waitForResponse((response) =>
    new URL(response.url()).pathname === accessPath && response.request().method() === 'GET',
  )

  await page.goto('/backend/audit-logs')
  const response = await initialAccessResponse
  expect(response.ok()).toBe(true)
  const { retention } = (await response.json()) as AccessLogResponse
  expect(retention).toEqual({
    coreRetentionDays: expect.any(Number),
    nonCoreRetentionHours: expect.any(Number),
    coreResourceKinds: expect.arrayContaining(['auth.user', 'auth.role']),
  })

  const notice = page.getByRole('alert').filter({ hasText: 'Access-log cleanup is triggered by successful writes' })
  await expect(notice).toHaveCount(0)
  await page.getByRole('tab', { name: 'Access Log', exact: true }).click()
  await expect(notice).toContainText(`${retention.coreRetentionDays} days for core resources`)
  await expect(notice).toContainText(`${retention.nonCoreRetentionHours} hours for all other resources`)

  const missingKind = `qa.${randomUUID()}`
  await page.getByRole('button', { name: /^Filters/ }).click()
  await page.getByPlaceholder('e.g. ai_assistant.mcp_tool_call').fill(missingKind)
  const filteredAccessResponse = page.waitForResponse((filtered) => {
    const url = new URL(filtered.url())
    return url.pathname === accessPath && url.searchParams.get('resourceKind') === missingKind
  })
  await page.getByRole('button', { name: 'Apply', exact: true }).first().click()
  const filteredResponse = await filteredAccessResponse
  expect(filteredResponse.ok()).toBe(true)
  const filtered = (await filteredResponse.json()) as AccessLogResponse
  expect(filtered.items).toEqual([])
  expect(filtered.retention).toEqual(retention)
  await expect(notice).toBeVisible()
})
