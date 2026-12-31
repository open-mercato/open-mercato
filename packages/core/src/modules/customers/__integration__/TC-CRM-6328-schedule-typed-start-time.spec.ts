import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createCompanyFixture,
  deleteEntityIfExists,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/crmFixtures'

const interactionsPath = '/api/customers/interactions'

test.use({ timezoneId: 'UTC' })

test('TC-CRM-6328: a start time typed between two slots is saved and restored on reopen', async ({ page, request }) => {
  const token = await getAuthToken(request, 'admin')
  const title = `QA typed start time ${Date.now()}`
  const activityDate = new Date()
  activityDate.setUTCDate(activityDate.getUTCDate() - 3)
  activityDate.setUTCHours(8, 0, 0, 0)
  const scheduledAt = activityDate.toISOString()
  let companyId: string | null = null
  let interactionId: string | null = null

  try {
    companyId = await createCompanyFixture(request, token, `Company for ${title}`)
    const created = await apiRequest(request, 'POST', interactionsPath, {
      token,
      data: {
        entityId: companyId,
        interactionType: 'meeting',
        title,
        status: 'done',
        scheduledAt,
        occurredAt: scheduledAt,
      },
    })
    expect(created.status(), await created.text()).toBe(201)
    interactionId = (await readJsonSafe<{ id: string }>(created))?.id ?? null
    expect(interactionId).toBeTruthy()

    await login(page, 'admin')
    await page.goto(`/backend/customers/companies-v2/${companyId}`, { waitUntil: 'domcontentloaded' })
    await page.getByRole('tab', { name: /Activity log/i }).click()
    const activity = page.getByRole('button').filter({ hasText: title })
    await activity.click()

    const dialog = page.getByRole('dialog', { name: 'Edit activity', exact: true })
    const picker = page.locator('[data-slot="time-picker"]')
    const typedTime = picker.getByRole('textbox', { name: 'Type a time', exact: true })
    const savedTrigger = dialog.getByRole('button', { name: /^0?4:47\s+PM$/i })

    await dialog.getByRole('button', { name: /^0?8:00\s+AM$/i }).click()
    await typedTime.fill('16:47')
    await typedTime.press('Enter')
    await expect(typedTime).toHaveValue(/^0?4:47\s+PM$/i)
    await picker.getByRole('button', { name: 'Apply', exact: true }).click()
    await expect(picker).toBeHidden()

    await savedTrigger.click()
    await typedTime.fill('09:13')
    await typedTime.press('Escape')
    await expect(picker).toBeHidden()
    await expect(dialog).toBeVisible()
    await expect(savedTrigger).toBeVisible()

    const updated = page.waitForResponse((response) =>
      new URL(response.url()).pathname === interactionsPath && response.request().method() === 'PUT',
    )
    await dialog.getByRole('button', { name: 'Update activity', exact: true }).click()
    const updateResponse = await updated
    expect(updateResponse.status(), await updateResponse.text()).toBe(200)
    const { scheduledAt: savedTime } = updateResponse.request().postDataJSON() as { scheduledAt: string }
    activityDate.setUTCHours(16, 47)
    expect(new Date(savedTime).toISOString()).toBe(activityDate.toISOString())
    await expect(dialog).toBeHidden()

    await expect(activity).toContainText(/0?4:47\s+PM/i)
    await activity.click()
    await savedTrigger.click()
    await expect(typedTime).toHaveValue(/^0?4:47\s+PM$/i)
  } finally {
    await deleteEntityIfExists(request, token, interactionsPath, interactionId)
    await deleteEntityIfExists(request, token, '/api/customers/companies', companyId)
  }
})
