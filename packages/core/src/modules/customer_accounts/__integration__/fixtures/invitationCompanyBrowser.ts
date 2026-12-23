import { expect, test as base, type Page } from '@playwright/test'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import {
  acceptanceEndpoint,
  capturedInvitationLink,
  createInvitationCompanyFixture,
  invitationEndpoint,
  type InvitationActorMode,
  type InvitationCompanyFixture,
} from './invitationCompany'

export const test = base.extend<{
  invitationActorModes: ReadonlyArray<InvitationActorMode>
  invitationCompany: InvitationCompanyFixture
}>({
  invitationActorModes: [['manager', 'second-manager', 'viewer'], { option: true }],
  invitationCompany: async ({ request, invitationActorModes }, provideFixture) => {
    const fixture = await createInvitationCompanyFixture(request, { actorModes: invitationActorModes })
    try {
      await provideFixture(fixture)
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
  await acknowledgeGlobalNotices(page, origin)
}

export async function openPortalAccountTab(page: Page) {
  const portalTab = page.getByRole('tab', { name: 'Portal account', exact: true })
  const menuItem = page.getByRole('menuitem', { name: 'Portal account', exact: true })
  await expect(page.getByTestId('detail-tabs-row')).toHaveAttribute('aria-busy', 'false', { timeout: 10_000 })
  await expect(async () => {
    if (await portalTab.isVisible()) {
      await portalTab.click({ timeout: 2_000 })
    } else {
      if (!(await menuItem.isVisible())) await page.getByTestId('detail-tabs-more').click({ timeout: 2_000 })
      await menuItem.click({ timeout: 2_000 })
    }
    await expect(portalTab).toHaveAttribute('aria-selected', 'true', { timeout: 2_000 })
  }).toPass({ timeout: 10_000 })
}

export async function inviteThroughPersonCard(page: Page, fixture: InvitationCompanyFixture) {
  await signInStaff(page, fixture)
  await page.goto(`/backend/customers/people-v2/${fixture.personId}`, { waitUntil: 'domcontentloaded' })
  await openPortalAccountTab(page)
  const inviteButton = page.getByRole('button', { name: 'Invite to Portal', exact: true })
  await expect(inviteButton).toBeVisible({ timeout: 10_000 })
  await inviteButton.click()
  await expect(page.getByRole('textbox', { name: 'Email', exact: true })).toHaveValue(fixture.email, { timeout: 10_000 })
  const roleButton = page.getByRole('button', { name: fixture.role.name, exact: true })
  await expect(roleButton).toBeVisible({ timeout: 10_000 })
  await roleButton.click()
  const sendButton = page.getByRole('button', { name: 'Send Invitation', exact: true })
  await expect(sendButton).toBeEnabled({ timeout: 5_000 })
  const responsePromise = page.waitForResponse(
    (response) => response.url().includes(invitationEndpoint) && response.request().method() === 'POST',
    { timeout: 10_000 },
  )
  await sendButton.click()
  const response = await responsePromise
  expect(response.status()).toBe(201)
  const body = await response.json() as { invitation: { id: string } }
  return fixture.recordInvitation(body?.invitation.id)
}

export async function openInvitation(page: Page, fixture: InvitationCompanyFixture, locale: 'en' | 'pl' = 'en') {
  const link = new URL(await capturedInvitationLink(fixture.email))
  await page.context().addCookies([{ name: 'locale', value: locale, url: test.info().project.use.baseURL as string }])
  await page.goto(`${link.pathname}${link.search}`, { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { name: locale === 'pl' ? 'Przyjmij zaproszenie' : 'Accept Invitation', exact: true })).toBeVisible({ timeout: 10_000 })
  await expect(page.getByRole('button', { name: locale === 'pl' ? 'Przyjmij zaproszenie' : 'Accept Invitation', exact: true })).toBeEnabled({ timeout: 10_000 })
}

export async function fillInvitation(page: Page, fixture: InvitationCompanyFixture, locale: 'en' | 'pl' = 'en', displayName = fixture.personName) {
  await page.getByRole('textbox', { name: locale === 'pl' ? 'Nazwa wyświetlana' : 'Display Name', exact: true }).fill(displayName)
  await page.getByLabel(locale === 'pl' ? 'Hasło' : 'Password', { exact: true }).fill(fixture.password)
  await page.getByLabel(locale === 'pl' ? 'Potwierdź hasło' : 'Confirm Password', { exact: true }).fill(fixture.password)
}

export async function submitInvitation(page: Page, locale: 'en' | 'pl' = 'en', keyboard = false) {
  const submitButton = page.getByRole('button', { name: locale === 'pl' ? 'Przyjmij zaproszenie' : 'Accept Invitation', exact: true })
  await expect(submitButton).toBeEnabled({ timeout: 5_000 })
  const responsePromise = page.waitForResponse(
    (response) => response.url().includes(acceptanceEndpoint) && response.request().method() === 'POST',
    { timeout: 10_000 },
  )
  if (keyboard) await page.getByLabel(locale === 'pl' ? 'Potwierdź hasło' : 'Confirm Password', { exact: true }).press('Enter')
  else await submitButton.click()
  return responsePromise
}

export async function waitForPortalDashboard(page: Page) {
  await page.waitForURL(/\/portal\/dashboard(?:[?#]|$)/, { waitUntil: 'domcontentloaded', timeout: 15_000 })
}

export async function expectGenericRefusal(page: Page, locale: 'en' | 'pl' = 'en') {
  await expect(page.getByText(locale === 'pl' ? 'Nieprawidłowe lub wygasłe zaproszenie.' : 'Invalid or expired invitation.', { exact: true })).toBeVisible()
  await expect(page.getByLabel(locale === 'pl' ? 'Hasło' : 'Password', { exact: true })).toBeEnabled()
  await expect(page.getByRole('button', { name: locale === 'pl' ? 'Przyjmij zaproszenie' : 'Accept Invitation', exact: true })).toBeEnabled()
  await expect(page.getByText(/portal\.invite\./)).toHaveCount(0)
}
