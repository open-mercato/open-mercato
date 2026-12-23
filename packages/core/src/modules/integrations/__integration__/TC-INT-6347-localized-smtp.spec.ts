import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

test('SMTP credentials use Polish copy while keeping transport values and secrets unchanged', async ({ page }, testInfo) => {
  await login(page, 'admin')
  await page.context().addCookies([{ name: 'locale', value: 'pl', url: new URL(page.url()).origin }])
  await page.route('**/api/integrations/channel_smtp/credentials', (route) =>
    route.fulfill({ json: { credentials: { tls: 'starttls' }, secretFieldsConfigured: { password: true } } }),
  )
  await page.goto('/backend/integrations/channel_smtp')
  const field = (name: string) => page.locator(`[data-crud-field-id="${name}"]`)
  await expect(field('host')).toContainText('Host SMTP')
  await expect(field('host')).toContainText('Nazwa hosta przekaźnika SMTP.')
  await expect(field('host').locator('input')).toHaveAttribute('placeholder', 'smtp.example.com')
  const transport = field('tls').getByRole('combobox', { name: /Zabezpieczenia transportu/ })
  await expect(transport).toHaveText('STARTTLS (zwykle port 587)')
  await expect(field('tls').locator('select')).toHaveValue('starttls')
  await transport.click()
  await page.getByRole('option', { name: 'Niejawny TLS (zwykle port 465)' }).click()
  await expect(field('tls').locator('select')).toHaveValue('tls')
  await expect(field('password')).toContainText('Hasło SMTP AUTH lub hasło aplikacji.')
  await expect(field('password').locator('input')).toHaveValue('')
  await testInfo.attach('polish-smtp-credentials', {
    body: await page.locator('form').filter({ has: transport }).screenshot(),
    contentType: 'image/png',
  })
})
