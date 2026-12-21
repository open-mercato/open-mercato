import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

export const integrationMeta = { dependsOnModules: ['customers'] }

test.describe('TC-CRM-12223: dark mode phone number field control background (#12223)', () => {
  test('PhoneNumberField matches sibling form input background in dark and light mode', async ({ page }) => {
    await login(page, 'admin')
    await page.addInitScript(() => {
      window.localStorage.setItem('om-theme', 'dark')
      window.localStorage.setItem('theme', 'dark')
    })

    await page.goto('/backend/customers/companies/create', { waitUntil: 'domcontentloaded' })

    const phoneWrapper = page.locator('[data-slot="phone-input-wrapper"]').first()
    const emailWrapper = page.locator('[data-crud-field-id="primaryEmail"] [data-slot="input-wrapper"]').first()
    await expect(phoneWrapper).toBeVisible({ timeout: 30_000 })
    await expect(emailWrapper).toBeVisible()

    // Ensure dark class is active on <html>
    await page.evaluate(() => {
      document.documentElement.classList.add('dark')
    })

    const darkMetrics = await page.evaluate(() => {
      const wrapper = document.querySelector('[data-slot="phone-input-wrapper"]')
      const email = document.querySelector('[data-crud-field-id="primaryEmail"] [data-slot="input-wrapper"]')
      const trigger = wrapper?.querySelector('[role="combobox"]')
      const telInput = wrapper?.querySelector('input[type="tel"]')
      if (!wrapper || !email || !trigger || !telInput) {
        return null
      }
      return {
        wrapperClasses: wrapper.className,
        wrapperBg: getComputedStyle(wrapper).backgroundColor,
        emailBg: getComputedStyle(email).backgroundColor,
        triggerBg: getComputedStyle(trigger).backgroundColor,
        telBg: getComputedStyle(telInput).backgroundColor,
      }
    })

    expect(darkMetrics, 'phone wrapper and sibling email input wrapper should be present').not.toBeNull()
    expect(darkMetrics!.wrapperClasses).toContain('bg-background')
    expect(darkMetrics!.wrapperClasses).not.toContain('bg-control')
    expect(
      darkMetrics!.wrapperBg,
      'dark-mode PhoneNumberField wrapper background should match sibling text input background',
    ).toBe(darkMetrics!.emailBg)
    expect(darkMetrics!.triggerBg).toBe('rgba(0, 0, 0, 0)')
    expect(darkMetrics!.telBg).toBe('rgba(0, 0, 0, 0)')

    // Verify light mode parity as well
    await page.evaluate(() => {
      document.documentElement.classList.remove('dark')
    })
    const lightMetrics = await page.evaluate(() => {
      const wrapper = document.querySelector('[data-slot="phone-input-wrapper"]')
      const email = document.querySelector('[data-crud-field-id="primaryEmail"] [data-slot="input-wrapper"]')
      if (!wrapper || !email) return null
      return {
        wrapperBg: getComputedStyle(wrapper).backgroundColor,
        emailBg: getComputedStyle(email).backgroundColor,
      }
    })
    expect(lightMetrics).not.toBeNull()
    expect(lightMetrics!.wrapperBg).toBe(lightMetrics!.emailBg)
  })
})
