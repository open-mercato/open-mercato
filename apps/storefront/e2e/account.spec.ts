import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import { FIXTURE_BUYER, FIXTURE_TOKENS } from './fixture-api/account.mjs'

const WCAG = ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']
const NEW_PASSWORD = 'fixture-new-pass'

async function expectAccessible(page: Page, title: string) {
  await expect(page).toHaveTitle(`${title} | Ziarno`)
  const results = await new AxeBuilder({ page }).withTags(WCAG).analyze()
  expect(results.violations.map((violation) => violation.id)).toEqual([])
}

async function signIn(page: Page) {
  await page.goto('/login')
  await page.getByLabel('Email').fill(FIXTURE_BUYER.email)
  await page.getByLabel('Password', { exact: true }).fill(FIXTURE_BUYER.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page).toHaveURL(/\/account$/)
}

test.describe('sign-up', () => {
  test('creates an account from the sign-in page and asks to check the inbox', async ({ page }) => {
    await page.goto('/login')
    await page.getByRole('link', { name: 'Create account' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Create account' })).toBeVisible()
    await expectAccessible(page, 'Create account')
    await page.getByLabel('Name').fill('Jan Kowalski')
    await expect(page.getByLabel('Name')).toHaveValue('Jan Kowalski')
    await page.getByLabel('Email').fill('jan@palarnia.test')
    await expect(page.getByLabel('Email')).toHaveValue('jan@palarnia.test')
    await page.getByLabel('Password', { exact: true }).fill(NEW_PASSWORD)
    await page.getByRole('button', { name: 'Create account' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Check your inbox' })).toBeFocused()
    await expect(page.getByRole('main').getByRole('status')).toHaveText('We sent an activation link to jan@palarnia.test.')
    await expectAccessible(page, 'Create account')
  })

  test('shows and hides the password on request', async ({ page }) => {
    await page.goto('/signup')
    const password = page.getByLabel('Password', { exact: true })
    await password.fill(NEW_PASSWORD)
    await expect(password).toHaveAttribute('type', 'password')
    await page.getByRole('button', { name: 'Show password' }).click()
    await expect(password).toHaveAttribute('type', 'text')
    await expect(page.getByRole('button', { name: 'Show password' })).toHaveAttribute('aria-pressed', 'true')
  })

  test('keeps the entered details when the address is refused', async ({ page }) => {
    await page.goto('/signup')
    await page.getByLabel('Name').fill('Jan Kowalski')
    await expect(page.getByLabel('Name')).toHaveValue('Jan Kowalski')
    await page.getByLabel('Email').fill('jan@palarnia')
    await page.getByLabel('Password', { exact: true }).fill(NEW_PASSWORD)
    await page.getByRole('button', { name: 'Create account' }).click()
    await expect(page.getByRole('main').getByRole('alert')).toHaveText('Check the email address and try again.')
    await expect(page.getByLabel('Name')).toHaveValue('Jan Kowalski')
    await expect(page.getByLabel('Email')).toHaveValue('jan@palarnia')
  })
})

test.describe('email confirmation', () => {
  test('confirms the address with one press and returns to sign-in', async ({ page }) => {
    await page.goto(`/verify?token=${FIXTURE_TOKENS.verify}`)
    await expect(page.getByRole('heading', { level: 1, name: 'Confirm your email' })).toBeVisible()
    await expectAccessible(page, 'Confirm your email')
    await page.getByRole('button', { name: 'Confirm' }).click()
    await expect(page).toHaveURL(/\/login\?notice=verified$/)
    await expect(page.getByRole('main').getByRole('status')).toHaveText('Email confirmed. You can sign in.')
  })

  test('says when the link is no longer valid', async ({ page }) => {
    await page.goto('/verify?token=used-up')
    await page.getByRole('button', { name: 'Confirm' }).click()
    await expect(page.getByRole('main').getByRole('alert')).toHaveText('This link is no longer valid.')
    await expect(page.getByRole('button', { name: 'Confirm' })).toHaveCount(0)
    await page.goto('/verify')
    await expect(page.getByRole('main').getByRole('alert')).toHaveText('This link is no longer valid.')
  })
})

test.describe('password reset', () => {
  test('sends a link without telling whether the address has an account', async ({ page }) => {
    await page.goto('/login')
    await page.getByRole('link', { name: 'Forgot password?' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Reset password' })).toBeVisible()
    await expectAccessible(page, 'Reset password')
    await page.getByLabel('Email').fill('nobody@palarnia.test')
    await page.getByRole('button', { name: 'Send reset link' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Check your inbox' })).toBeFocused()
    await expect(page.getByRole('main').getByRole('status')).toHaveText('If nobody@palarnia.test has an account, a link is on its way.')
  })

  test('saves a new password from the mailed link', async ({ page }) => {
    await page.goto(`/reset-password?token=${FIXTURE_TOKENS.reset}`)
    await expect(page.getByRole('heading', { level: 1, name: 'Set a new password' })).toBeVisible()
    await expect(page.getByText('At least 8 characters')).toBeVisible()
    await expectAccessible(page, 'Set a new password')
    await page.getByLabel('New password').fill(NEW_PASSWORD)
    await page.getByRole('button', { name: 'Save password' }).click()
    await expect(page).toHaveURL(/\/login\?notice=passwordReset$/)
    await expect(page.getByRole('main').getByRole('status')).toHaveText('Password saved. Sign in with the new one.')
  })

  test('offers a new link when the old one has expired', async ({ page }) => {
    await page.goto('/reset-password?token=used-up')
    await page.getByLabel('New password').fill(NEW_PASSWORD)
    await page.getByRole('button', { name: 'Save password' }).click()
    await expect(page.getByRole('main').getByRole('alert')).toHaveText('This link is no longer valid.')
    await expect(page.getByRole('link', { name: 'Request a new link' })).toHaveAttribute('href', '/forgot-password')
  })
})

test.describe('account settings', () => {
  test('saves a new name', async ({ page }) => {
    await signIn(page)
    await expectAccessible(page, 'Account')
    const name = page.getByLabel('Name')
    await expect(name).toHaveValue(FIXTURE_BUYER.displayName)
    await name.fill('Ola Nowak-Zielna')
    await expect(name).toHaveValue('Ola Nowak-Zielna')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByRole('main').getByRole('status')).toHaveText('Saved')
    await page.reload()
    await expect(page.getByLabel('Name')).toHaveValue('Ola Nowak-Zielna')
  })

  test('changes the password only with the current one and asks to sign in again', async ({ page }) => {
    await signIn(page)
    await page.getByLabel('Current password').fill('not-the-password')
    await page.getByLabel('New password').fill(NEW_PASSWORD)
    await page.getByRole('button', { name: 'Change password' }).click()
    await expect(page.getByRole('main').getByRole('alert')).toHaveText('The current password is not correct.')
    await page.getByLabel('Current password').fill(FIXTURE_BUYER.password)
    await page.getByLabel('New password').fill(NEW_PASSWORD)
    await page.getByRole('button', { name: 'Change password' }).click()
    await expect(page).toHaveURL(/\/login\?notice=passwordChanged$/)
    await expect(page.getByRole('main').getByRole('status')).toHaveText('Password changed. Sign in again.')
  })
})

test.describe('session', () => {
  test('stays signed in after the short-lived cookie has expired', async ({ page, context }) => {
    await signIn(page)
    await context.clearCookies({ name: 'customer_auth_token' })
    await page.goto('/account')
    await expect(page.getByRole('heading', { level: 1, name: 'Account' })).toBeVisible()
    await expect(page.getByText(FIXTURE_BUYER.email)).toBeVisible()
    const names = (await context.cookies()).map((cookie) => cookie.name)
    expect(names).toContain('customer_auth_token')
  })

  test('signs out for good once the session itself has ended', async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: 'customer_session_token', value: 'fixture-refresh-ended', url: baseURL }])
    await page.goto('/account')
    await expect(page).toHaveURL(/\/login/)
    const names = (await context.cookies()).map((cookie) => cookie.name)
    expect(names).not.toContain('customer_session_token')
  })
})

test('keeps authenticated sign-in return addresses on the storefront origin', async ({ page }) => {
  await signIn(page)
  const origin = new URL(page.url()).origin
  const bypasses = [
    '/\t/elsewhere.example',
    '/\r/elsewhere.example',
    '/\n/elsewhere.example',
    '/..//elsewhere.example',
    '/..//elsewhere.example/%',
    '/%2e%2e//elsewhere.example',
    '/%2e%2e//elsewhere.example/%',
    '/%2e%2e%2f%2felsewhere.example',
    '/products/%',
  ]
  for (const candidate of bypasses) {
    const response = await page.request.get(`/login?next=${encodeURIComponent(candidate)}`, { maxRedirects: 0 })
    expect(response.status()).toBe(307)
    const target = new URL(response.headers().location, origin)
    expect(target.origin).toBe(origin)
    expect(target.pathname).toBe('/account')
  }
})

test('redirects unauthenticated sign-in with dot-segment open-redirect next to /account', async ({ page }) => {
  await page.goto('/login?next=%2F..%2F%2Felsewhere.example%2F%25')
  const origin = new URL(page.url()).origin
  await expect(page.locator('input[name="next"]')).toHaveValue('/account')
  await page.locator('input[name="next"]').evaluate((el: HTMLInputElement) => {
    el.value = '/..//elsewhere.example/%'
  })
  await page.getByLabel('Email').fill(FIXTURE_BUYER.email)
  await page.getByLabel('Password', { exact: true }).fill(FIXTURE_BUYER.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page).toHaveURL(new RegExp(`^${origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/account$`))
})
