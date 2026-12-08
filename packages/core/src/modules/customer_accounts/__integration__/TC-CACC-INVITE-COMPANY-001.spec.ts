import { expect } from '@playwright/test'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { accountSnapshot, expectRecordPreserved, invitationSnapshot } from './fixtures/invitationCompany'
import { expectGenericRefusal, fillInvitation, inviteThroughPersonCard, openInvitation, submitInvitation, test } from './fixtures/invitationCompanyBrowser'

export const integrationMeta = { dependsOnModules: ['customers', 'portal', 'customer_accounts'] }

test('a genuine person-card invitation preserves every field after its company is unlinked and deleted', async ({ page, invitationCompany: fixture }, testInfo) => {
  const invitationId = await inviteThroughPersonCard(page, fixture)
  await page.getByRole('tab', { name: /^Companies/ }).click()
  await page.getByRole('button', { name: 'Unlink', exact: true }).click()
  await page.getByRole('alertdialog', { name: 'Unlink company' }).getByRole('button', { name: 'Unlink', exact: true }).click()
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Unlink', exact: true })).toHaveCount(0)
  await page.goto(`/backend/customers/companies-v2/${fixture.companyId}`)
  await page.getByRole('button', { name: 'Delete company', exact: true }).click()
  await page.getByRole('alertdialog', { name: 'Delete company?' }).getByRole('button', { name: 'Delete company', exact: true }).click()
  await expect(page).toHaveURL(/\/backend\/customers\/companies$/)
  const company = await withClient(async (client) => client.query<{ deleted_at: Date | null }>('select deleted_at from customer_entities where id = $1', [fixture.companyId]))
  expect(company.rows[0].deleted_at).not.toBeNull()
  const before = await invitationSnapshot(invitationId)
  const accountsBefore = await accountSnapshot(fixture)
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
      expectRecordPreserved(await invitationSnapshot(invitationId), before)
      expectRecordPreserved(await accountSnapshot(fixture), accountsBefore)
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await page.getByLabel(locale === 'pl' ? 'Nazwa wyświetlana' : 'Display Name', { exact: true }).focus()
    await expect(page.getByLabel(locale === 'pl' ? 'Nazwa wyświetlana' : 'Display Name', { exact: true })).toBeFocused()
    await page.screenshot({ path: testInfo.outputPath(`deleted-company-refusal-${locale}.png`), fullPage: true })
  }
})

for (const mode of ['organization', 'tenant', 'kind'] as const) {
  test(`a stored company with stale ${mode} scope refuses acceptance without side effects and recovers after repair`, async ({ page, invitationCompany: fixture }) => {
    const invitationId = await fixture.invite({ customerEntityId: fixture.companyId, personEntityId: fixture.personId })
    await fixture.staleCompany(mode)
    const before = await invitationSnapshot(invitationId)
    const accountsBefore = await accountSnapshot(fixture)
    await openInvitation(page, fixture)
    await fillInvitation(page, fixture)
    expect((await submitInvitation(page)).status()).toBe(400)
    await expectGenericRefusal(page)
    expectRecordPreserved(await invitationSnapshot(invitationId), before)
    expectRecordPreserved(await accountSnapshot(fixture), accountsBefore)
    expect(accountsBefore.users).toHaveLength(0)
    await fixture.restoreCompany()
    expect((await submitInvitation(page)).status()).toBe(201)
    const accepted = await accountSnapshot(fixture)
    expect(accepted.users).toHaveLength(1)
    expect(accepted.users[0]).toMatchObject({ customer_entity_id: fixture.companyId, person_entity_id: fixture.personId, tenant_id: fixture.tenantId, organization_id: fixture.organizationId })
  })
}
