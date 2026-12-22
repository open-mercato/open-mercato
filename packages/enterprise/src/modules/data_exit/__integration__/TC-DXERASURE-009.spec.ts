import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { createExportOrganization, removeFixtures } from './helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'customers'],
}

test('TC-DXERASURE-009: UI workspace resolves subject, previews impact, confirms via modal, and renders Erasure Certificate', async ({
  page,
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim()).toBeTruthy()
  const token = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const org = await createExportOrganization(request, token)
    cleanup.unshift(org.remove)
    const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
    const email = `ui.erase.${suffix}@example.com`

    const personRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
      token,
      selectedOrgId: org.id,
      data: { firstName: 'UI', lastName: 'Erase', displayName: `UI Erase ${suffix}`, primaryEmail: email },
    })
    expect(personRes.status()).toBe(201)
    const personId = (await readJsonSafe<{ id?: string }>(personRes))?.id!
    expect(personId).toBeTruthy()

    await login(page, 'superadmin')
    await page.goto('/backend/config/data-exit/subject')
    await expect(page.getByTestId('subject-mode-anonymize')).toBeVisible()
    await page.getByTestId('subject-mode-anonymize').click()

    await page.getByTestId('subject-organization-select').click()
    await page.getByRole('option', { name: org.name, exact: true }).click()

    await page.getByTestId('subject-identifier-value').fill(email)
    await page.getByTestId('subject-dry-run-button').click()

    await expect(page.getByTestId('subject-erasure-preview')).toBeVisible()
    await expect(page.getByTestId('erasure-post-erase-strip')).toBeVisible()

    await page.getByTestId('subject-erasure-confirm-trigger').click()
    await expect(page.getByTestId('erasure-confirm-dialog')).toBeVisible()
    await expect(page.getByTestId('erasure-confirm-submit')).toBeDisabled()

    await page.getByTestId('erasure-confirm-input').fill('ANONYMIZE 1 SUBJECT')
    await expect(page.getByTestId('erasure-confirm-submit')).toBeEnabled()
    await page.getByTestId('erasure-confirm-submit').click()

    await page.waitForURL(/\/backend\/config\/data-exit\/[0-9a-f-]+/i)
    const runId = page.url().split('/').pop()!
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from data_exit_run_items where run_id = $1', [runId])
        await c.query('delete from data_exit_runs where id = $1', [runId])
      }),
    )

    await drainIntegrationQueue('data-exit-run')
    await page.reload()
    await expect(page.getByTestId('erasure-certificate-section')).toBeVisible()
    await expect(page.getByTestId('erasure-download-certificate')).toBeVisible()
  } finally {
    await removeFixtures(cleanup)
  }
})
