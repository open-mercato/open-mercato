import { expect, test as base, type Page } from '@playwright/test'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import { acceptanceEndpoint, capturedInvitationLink, createInvitationCompanyFixture, invitationEndpoint, type InvitationCompanyFixture } from './invitationCompany'

export const test = base.extend<{ invitationCompany: InvitationCompanyFixture }>({
  invitationCompany: async ({ request }, use) => {
    const fixture = await createInvitationCompanyFixture(request)
    try {
      await use(fixture)
    } finally {
      await fixture.cleanup()
    }
  },
})

export async function signInStaff(page: Page, fixture: InvitationCompanyFixture, actorIndex = 0) {
  const origin = new URL(test.info().project.use.baseURL as string).origin
  await page.context().addCookies([
    { name: 'auth_token', value: fixture.actors[actorIndex].token, url: origin },
    { name: 'om_selected_org', value: fixture.organizationId, url: origin },
    { name: 'om_selected_tenant', value: fixture.tenantId, url: origin },
    { name: 'locale', value: 'en', url: origin },
  ])
  await acknowledgeGlobalNotices(page)
}

export async function inviteThroughPersonCard(page: Page, fixture: InvitationCompanyFixture) {
  await signInStaff(page, fixture)
  await page.goto(`/backend/customers/people-v2/${fixture.personId}`)
  await page.getByRole('main').getByRole('button', { name: 'More', exact: true }).first().click()
  await page.getByRole('menuitem', { name: 'Portal account', exact: true }).click()
  await page.getByRole('button', { name: 'Invite to Portal', exact: true }).click()
  await expect(page.getByRole('textbox', { name: 'Email', exact: true })).toHaveValue(fixture.email)
  await page.getByRole('button', { name: fixture.role.name, exact: true }).click()
  const responsePromise = page.waitForResponse((response) => response.url().includes(invitationEndpoint) && response.request().method() === 'POST')
  await page.getByRole('button', { name: 'Send Invitation', exact: true }).click()
  const response = await responsePromise
  expect(response.status()).toBe(201)
  const body = await response.json() as { invitation: { id: string } }
  return fixture.recordInvitation(body?.invitation.id)
}

export async function openInvitation(page: Page, fixture: InvitationCompanyFixture, locale: 'en' | 'pl' = 'en') {
  const link = new URL(await capturedInvitationLink(fixture.email))
  await page.context().addCookies([{ name: 'locale', value: locale, url: test.info().project.use.baseURL as string }])
  await page.goto(`${link.pathname}${link.search}`)
  await expect(page.getByRole('heading', { name: locale === 'pl' ? 'Przyjmij zaproszenie' : 'Accept Invitation', exact: true })).toBeVisible()
}

export async function fillInvitation(page: Page, fixture: InvitationCompanyFixture, locale: 'en' | 'pl' = 'en', displayName = fixture.personName) {
  await page.getByRole('textbox', { name: locale === 'pl' ? 'Nazwa wyświetlana' : 'Display Name', exact: true }).fill(displayName)
  await page.getByLabel(locale === 'pl' ? 'Hasło' : 'Password', { exact: true }).fill(fixture.password)
  await page.getByLabel(locale === 'pl' ? 'Potwierdź hasło' : 'Confirm Password', { exact: true }).fill(fixture.password)
}

export async function submitInvitation(page: Page, locale: 'en' | 'pl' = 'en', keyboard = false) {
  const responsePromise = page.waitForResponse((response) => response.url().includes(acceptanceEndpoint) && response.request().method() === 'POST')
  if (keyboard) await page.getByLabel(locale === 'pl' ? 'Potwierdź hasło' : 'Confirm Password', { exact: true }).press('Enter')
  else await page.getByRole('button', { name: locale === 'pl' ? 'Przyjmij zaproszenie' : 'Accept Invitation', exact: true }).click()
  return responsePromise
}

export async function expectGenericRefusal(page: Page, locale: 'en' | 'pl' = 'en') {
  await expect(page.getByText(locale === 'pl' ? 'Nieprawidłowe lub wygasłe zaproszenie.' : 'Invalid or expired invitation.', { exact: true })).toBeVisible()
  await expect(page.getByLabel(locale === 'pl' ? 'Hasło' : 'Password', { exact: true })).toBeEnabled()
  await expect(page.getByRole('button', { name: locale === 'pl' ? 'Przyjmij zaproszenie' : 'Accept Invitation', exact: true })).toBeEnabled()
  await expect(page.getByText(/portal\.invite\./)).toHaveCount(0)
}
