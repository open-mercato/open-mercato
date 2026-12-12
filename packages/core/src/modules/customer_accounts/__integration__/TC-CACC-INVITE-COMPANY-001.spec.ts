import { expect } from '@playwright/test'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { accountSnapshot, expectRecordPreserved, invitationSnapshot } from './fixtures/invitationCompany'
import { expectGenericRefusal, fillInvitation, inviteThroughPersonCard, openInvitation, submitInvitation, test } from './fixtures/invitationCompanyBrowser'

export const integrationMeta = { dependsOnModules: ['customers', 'portal', 'customer_accounts'] }

test.use({ invitationActorModes: ['manager'] })

test('a genuine person-card invitation preserves every field after its company is unlinked and deleted', async ({ page, invitationCompany: fixture }, testInfo) => {
  const invitationId = await inviteThroughPersonCard(page, fixture)
  await page.getByRole('tab', { name: /^Companies/ }).click()
  const unlinkButton = page.getByRole('button', { name: 'Unlink', exact: true })
  await expect(unlinkButton).toBeVisible({ timeout: 10_000 })
  await unlinkButton.click()
  const unlinkDialog = page.getByRole('alertdialog', { name: 'Unlink company' })
  await expect(unlinkDialog).toBeVisible({ timeout: 5_000 })
  const unlinkResponse = page.waitForResponse(
    (response) => response.request().method() === 'DELETE' && new URL(response.url()).pathname.includes('/companies'),
    { timeout: 10_000 },
  )
  await unlinkDialog.getByRole('button', { name: 'Unlink', exact: true }).click()
  expect((await unlinkResponse).ok()).toBe(true)
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  await expect(unlinkButton).toHaveCount(0)

  await page.goto(`/backend/customers/companies-v2/${fixture.companyId}`, { waitUntil: 'domcontentloaded' })
  const deleteCompanyButton = page.getByRole('button', { name: 'Delete company', exact: true })
  await expect(deleteCompanyButton).toBeVisible({ timeout: 10_000 })
  await deleteCompanyButton.click()
  const deleteDialog = page.getByRole('alertdialog', { name: 'Delete company?' })
  await expect(deleteDialog).toBeVisible({ timeout: 5_000 })
  const deleteResponse = page.waitForResponse(
    (response) => response.request().method() === 'DELETE' && new URL(response.url()).pathname === '/api/customers/companies',
    { timeout: 10_000 },
  )
  await deleteDialog.getByRole('button', { name: 'Delete company', exact: true }).click()
  expect((await deleteResponse).ok()).toBe(true)
  await expect(page).toHaveURL(/\/backend\/customers\/companies$/, { timeout: 10_000 })

  const [company, before, accountsBefore] = await Promise.all([
    withClient(async (client) => client.query<{ id: string }>('select id from customer_entities where id = $1 and deleted_at is null', [fixture.companyId])),
    invitationSnapshot(invitationId),
    accountSnapshot(fixture),
  ])
  expect(company.rows).toHaveLength(0)
  expect(accountsBefore.users).toHaveLength(0)
  expect(accountsBefore.sessions).toHaveLength(0)
  await page.context().clearCookies()

  for (const locale of ['en', 'pl'] as const) {
    await page.setViewportSize(locale === 'pl' ? { width: 390, height: 844 } : { width: 1440, height: 1000 })
    await openInvitation(page, fixture, locale)
    await fillInvitation(page, fixture, locale, 'Zażółć gęślą jaźń '.repeat(10))
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect((await submitInvitation(page, locale, true)).status()).toBe(400)
      await expectGenericRefusal(page, locale)
      const [invNow, accNow] = await Promise.all([invitationSnapshot(invitationId), accountSnapshot(fixture)])
      expectRecordPreserved(invNow, before)
      expectRecordPreserved(accNow, accountsBefore)
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    const displayNameField = page.getByLabel(locale === 'pl' ? 'Nazwa wyświetlana' : 'Display Name', { exact: true })
    await displayNameField.focus()
    await expect(displayNameField).toBeFocused()
    await page.screenshot({ path: testInfo.outputPath(`deleted-company-refusal-${locale}.png`), fullPage: true })
  }
})

for (const mode of ['organization', 'tenant', 'kind'] as const) {
  test(`a stored company with stale ${mode} scope refuses acceptance without side effects and recovers after repair`, async ({ page, invitationCompany: fixture }) => {
    const invitationId = await fixture.invite({ customerEntityId: fixture.companyId, personEntityId: fixture.personId })
    await fixture.staleCompany(mode)
    const [before, accountsBefore] = await Promise.all([invitationSnapshot(invitationId), accountSnapshot(fixture)])
    await openInvitation(page, fixture)
    await fillInvitation(page, fixture)
    expect((await submitInvitation(page)).status()).toBe(400)
    await expectGenericRefusal(page)
    const [invAfterRefusal, accAfterRefusal] = await Promise.all([invitationSnapshot(invitationId), accountSnapshot(fixture)])
    expectRecordPreserved(invAfterRefusal, before)
    expectRecordPreserved(accAfterRefusal, accountsBefore)
    expect(accountsBefore.users).toHaveLength(0)
    await fixture.restoreCompany()
    expect((await submitInvitation(page)).status()).toBe(201)
    const accepted = await accountSnapshot(fixture)
    expect(accepted.users).toHaveLength(1)
    expect(accepted.users[0]).toMatchObject({ customer_entity_id: fixture.companyId, person_entity_id: fixture.personId, tenant_id: fixture.tenantId, organization_id: fixture.organizationId })
  })
}
