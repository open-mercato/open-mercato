import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { readJsonSafe } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
import {
  createCustomAmountTemplateInput,
  createFixedTemplateInput,
  deleteCheckoutEntityIfExists,
} from './helpers/fixtures'

type ThemeLinkData = Record<string, unknown>

async function createThemedPayLink(
  request: APIRequestContext,
  token: string,
  data: ThemeLinkData,
): Promise<{ id: string; slug: string }> {
  const response = await apiRequest(request, 'POST', '/api/checkout/links', {
    token,
    data,
  })
  const body = await readJsonSafe<{ id?: string; slug?: string }>(response)
  expect(
    response.ok(),
    `Failed to create themed checkout link: ${response.status()} ${JSON.stringify(body)}`,
  ).toBeTruthy()
  expect(typeof body?.id === 'string' && body.id.length > 0).toBeTruthy()
  expect(typeof body?.slug === 'string' && body.slug.length > 0).toBeTruthy()
  return { id: body!.id!, slug: body!.slug! }
}

async function readPayPageComputedTheme(page: Page) {
  return page.evaluate(() => {
    const root = document.querySelector('[data-component-handle="page:checkout.pay-page"]') as HTMLElement | null
    const surface = root?.querySelector(':scope > div') as HTMLElement | null
    const headerSection = document.querySelector('[data-component-handle="section:checkout.pay-page.header"] section') as HTMLElement | null
    const paymentCard = document.querySelector('[data-component-handle="section:checkout.pay-page.payment"] > *') as HTMLElement | null
    const footer = document.querySelector('[data-component-handle="section:checkout.pay-page.footer"] footer') as HTMLElement | null
    const payButton = document.querySelector('[data-component-handle="section:checkout.pay-page.gateway-form"] button') as HTMLElement | null
    const styleTag = root?.querySelector('style[data-pay-theme-style]') as HTMLStyleElement | null

    return {
      hasAutoStyleTag: Boolean(styleTag),
      surfaceColor: surface ? getComputedStyle(surface).color : null,
      surfaceBackgroundImage: surface ? getComputedStyle(surface).backgroundImage : null,
      headerColor: headerSection ? getComputedStyle(headerSection).color : null,
      paymentCardBackgroundImage: paymentCard ? getComputedStyle(paymentCard).backgroundImage : null,
      footerBackgroundColor: footer ? getComputedStyle(footer).backgroundColor : null,
      payButtonBackgroundColor: payButton ? getComputedStyle(payButton).backgroundColor : null,
    }
  })
}

function parseRgbLuminance(color: string | null): number {
  if (!color) return -1
  const match = color.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/)
  if (!match) return -1
  const r = Number(match[1])
  const g = Number(match[2])
  const b = Number(match[3])
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255
}

test.describe('TC-CHKT-14769: Public pay page dark-mode first paint without FOUC', () => {
  test('renders dark theme immediately on SSR first paint (before JS hydration), after hydration, and on reload', async ({
    browser,
    request,
    baseURL,
  }) => {
    let token: string | null = null
    let linkId: string | null = null

    try {
      token = await getAuthToken(request, 'admin')
      const created = await createThemedPayLink(request, token, {
        ...createCustomAmountTemplateInput({
          customAmountCurrencyCode: 'PLN',
          gatewayProviderKey: 'mock',
          status: 'active',
        }),
        themeMode: 'auto',
      })
      linkId = created.id
      const payPath = `/pay/${encodeURIComponent(created.slug)}`

      // 1. Pre-hydration SSR first-paint check with JavaScript disabled in dark mode:
      // Proves dark theme paints from the initial HTML/CSS without waiting for client hydration.
      const noJsDarkContext = await browser.newContext({
        baseURL,
        colorScheme: 'dark',
        javaScriptEnabled: false,
      })
      try {
        const noJsPage = await noJsDarkContext.newPage()
        await noJsPage.goto(payPath, { waitUntil: 'domcontentloaded' })
        const ssrTheme = await readPayPageComputedTheme(noJsPage)

        expect(ssrTheme.hasAutoStyleTag).toBe(true)
        // Dark text token #F8FAFC => rgb(248, 250, 252), NOT light #111827 => rgb(17, 24, 39)
        expect(ssrTheme.surfaceColor).toBe('rgb(248, 250, 252)')
        expect(ssrTheme.headerColor).toBe('rgb(248, 250, 252)')
        // Dark page background #0B1020 => rgb(11, 16, 32), NOT light #F5EFE6 => rgb(245, 239, 230)
        expect(ssrTheme.surfaceBackgroundImage).toContain('rgb(11, 16, 32)')
        expect(ssrTheme.surfaceBackgroundImage).not.toContain('rgb(245, 239, 230)')
        expect(parseRgbLuminance(ssrTheme.footerBackgroundColor)).toBeGreaterThanOrEqual(0)
        expect(parseRgbLuminance(ssrTheme.footerBackgroundColor)).toBeLessThan(0.25)
      } finally {
        await noJsDarkContext.close()
      }

      // 2. Full hydrated load, reload, and live prefers-color-scheme toggle with zero hydration/CSP errors.
      const darkContext = await browser.newContext({
        baseURL,
        colorScheme: 'dark',
      })
      try {
        const page = await darkContext.newPage()
        const consoleErrors: string[] = []
        const pageErrors: string[] = []
        page.on('console', (msg) => {
          if (msg.type() === 'error') consoleErrors.push(msg.text())
        })
        page.on('pageerror', (error) => {
          pageErrors.push(error.message)
        })

        await page.goto(payPath, { waitUntil: 'networkidle' })
        await expect(page.getByRole('button', { name: /pay now/i })).toBeVisible()

        const hydratedDark = await readPayPageComputedTheme(page)
        expect(hydratedDark.surfaceColor).toBe('rgb(248, 250, 252)')
        expect(hydratedDark.surfaceBackgroundImage).toContain('rgb(11, 16, 32)')
        expect(parseRgbLuminance(hydratedDark.footerBackgroundColor)).toBeLessThan(0.25)

        // Reload and verify dark theme remains immediate with zero errors
        await page.reload({ waitUntil: 'networkidle' })
        await expect(page.getByRole('button', { name: /pay now/i })).toBeVisible()
        const reloadedDark = await readPayPageComputedTheme(page)
        expect(reloadedDark.surfaceColor).toBe('rgb(248, 250, 252)')
        expect(reloadedDark.surfaceBackgroundImage).toContain('rgb(11, 16, 32)')

        // Live OS color scheme switch to light and back to dark
        await page.emulateMedia({ colorScheme: 'light' })
        await expect.poll(async () => (await readPayPageComputedTheme(page)).surfaceColor).toBe('rgb(17, 24, 39)')
        const liveLight = await readPayPageComputedTheme(page)
        expect(liveLight.surfaceBackgroundImage).toContain('rgb(245, 239, 230)')
        expect(parseRgbLuminance(liveLight.footerBackgroundColor)).toBeGreaterThan(0.8)

        await page.emulateMedia({ colorScheme: 'dark' })
        await expect.poll(async () => (await readPayPageComputedTheme(page)).surfaceColor).toBe('rgb(248, 250, 252)')

        expect(pageErrors).toEqual([])
        expect(consoleErrors.filter((line) => /hydration|content security policy|csp/i.test(line))).toEqual([])
      } finally {
        await darkContext.close()
      }
    } finally {
      await deleteCheckoutEntityIfExists(request, token, 'links', linkId)
    }
  })

  test('preserves explicit light/dark themeMode and custom merchant brand colors', async ({
    browser,
    request,
    baseURL,
  }) => {
    let token: string | null = null
    const createdIds: string[] = []

    try {
      token = await getAuthToken(request, 'admin')

      const explicitLight = await createThemedPayLink(request, token, {
        ...createFixedTemplateInput({ status: 'active' }),
        themeMode: 'light',
      })
      createdIds.push(explicitLight.id)

      const explicitDark = await createThemedPayLink(request, token, {
        ...createFixedTemplateInput({ status: 'active' }),
        themeMode: 'dark',
      })
      createdIds.push(explicitDark.id)

      const customBrandAuto = await createThemedPayLink(request, token, {
        ...createFixedTemplateInput({ status: 'active' }),
        themeMode: 'auto',
        primaryColor: '#123456',
        secondaryColor: '#D97706',
        backgroundColor: '#1E293B',
      })
      createdIds.push(customBrandAuto.id)

      // Explicit light stays light even on a dark device (SSR without JS)
      const darkDeviceNoJs = await browser.newContext({
        baseURL,
        colorScheme: 'dark',
        javaScriptEnabled: false,
      })
      try {
        const page = await darkDeviceNoJs.newPage()
        await page.goto(`/pay/${encodeURIComponent(explicitLight.slug)}`, { waitUntil: 'domcontentloaded' })
        const lightTheme = await readPayPageComputedTheme(page)
        expect(lightTheme.hasAutoStyleTag).toBe(false)
        expect(lightTheme.surfaceColor).toBe('rgb(17, 24, 39)')
        expect(lightTheme.surfaceBackgroundImage).toContain('rgb(245, 239, 230)')

        // Custom brand colors in auto mode on dark device
        await page.goto(`/pay/${encodeURIComponent(customBrandAuto.slug)}`, { waitUntil: 'domcontentloaded' })
        const customTheme = await readPayPageComputedTheme(page)
        expect(customTheme.hasAutoStyleTag).toBe(true)
        expect(customTheme.surfaceColor).toBe('rgb(248, 250, 252)')
        expect(customTheme.surfaceBackgroundImage).toContain('rgb(30, 41, 59)')
        expect(customTheme.payButtonBackgroundColor).toBe('rgb(18, 52, 86)')
      } finally {
        await darkDeviceNoJs.close()
      }

      // Explicit dark stays dark even on a light device (SSR without JS)
      const lightDeviceNoJs = await browser.newContext({
        baseURL,
        colorScheme: 'light',
        javaScriptEnabled: false,
      })
      try {
        const page = await lightDeviceNoJs.newPage()
        await page.goto(`/pay/${encodeURIComponent(explicitDark.slug)}`, { waitUntil: 'domcontentloaded' })
        const darkTheme = await readPayPageComputedTheme(page)
        expect(darkTheme.hasAutoStyleTag).toBe(false)
        expect(darkTheme.surfaceColor).toBe('rgb(248, 250, 252)')
        expect(darkTheme.surfaceBackgroundImage).toContain('rgb(11, 16, 32)')
      } finally {
        await lightDeviceNoJs.close()
      }
    } finally {
      for (const id of createdIds) {
        await deleteCheckoutEntityIfExists(request, token, 'links', id)
      }
    }
  })
})
