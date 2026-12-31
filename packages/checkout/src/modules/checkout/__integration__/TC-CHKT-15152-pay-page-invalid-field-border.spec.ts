import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { readJsonSafe } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
import {
  createCustomAmountTemplateInput,
  deleteCheckoutEntityIfExists,
} from './helpers/fixtures'

type FieldBorderGeometry = {
  wrapperBorderTopWidth: string
  wrapperBorderTopStyle: string
  wrapperBorderTopColor: string
  wrapperBorderRgb: [number, number, number]
  wrapperBoxShadow: string
  inputBorderTopWidth: string
  inputBorderRightWidth: string
  inputBorderBottomWidth: string
  inputBorderLeftWidth: string
  inputBoxShadow: string
  inputBackgroundColor: string
  ariaInvalid: string | null
  ariaDescribedBy: string | null
  errorVisible: boolean
}

async function createPayLink(
  request: APIRequestContext,
  token: string,
  themeMode: 'light' | 'dark',
): Promise<{ id: string; slug: string }> {
  const response = await apiRequest(request, 'POST', '/api/checkout/links', {
    token,
    data: {
      ...createCustomAmountTemplateInput({
        customAmountCurrencyCode: 'USD',
        gatewayProviderKey: 'mock',
        status: 'active',
        collectCustomerDetails: true,
      }),
      customerFieldsSchema: [
        { key: 'firstName', label: 'First name', kind: 'text', required: true, fixed: false, sortOrder: 0 },
        { key: 'lastName', label: 'Last name', kind: 'text', required: true, fixed: false, sortOrder: 1 },
        { key: 'email', label: 'Email', kind: 'text', required: true, fixed: false, sortOrder: 2 },
        { key: 'address', label: 'Address', kind: 'multiline', required: true, fixed: false, sortOrder: 3 },
      ],
      themeMode,
    },
  })
  const body = await readJsonSafe<{ id?: string; slug?: string }>(response)
  expect(
    response.ok(),
    `Failed to create checkout link (${themeMode}): ${response.status()} ${JSON.stringify(body)}`,
  ).toBeTruthy()
  expect(typeof body?.id === 'string' && body.id.length > 0).toBeTruthy()
  expect(typeof body?.slug === 'string' && body.slug.length > 0).toBeTruthy()
  return { id: body!.id!, slug: body!.slug! }
}

function isRedDominantRgb([r, g, b]: [number, number, number]): boolean {
  return r >= 160 && r > g + 50 && r > b + 50
}

async function inspectInputBorderGeometry(page: Page, inputId: string): Promise<FieldBorderGeometry> {
  return page.evaluate((id) => {
    const input = document.getElementById(id) as HTMLInputElement | null
    if (!input) throw new Error(`Input #${id} not found`)
    const wrapper = input.closest('[data-slot="input-wrapper"]') as HTMLElement | null
    if (!wrapper) throw new Error(`Wrapper for #${id} not found`)
    const wrapperStyle = getComputedStyle(wrapper)
    const inputStyle = getComputedStyle(input)
    const describedBy = input.getAttribute('aria-describedby')
    const errorEl = describedBy ? document.getElementById(describedBy) : null

    const canvas = document.createElement('canvas')
    canvas.width = 1
    canvas.height = 1
    const ctx = canvas.getContext('2d')
    let wrapperBorderRgb: [number, number, number] = [0, 0, 0]
    if (ctx) {
      ctx.fillStyle = wrapperStyle.borderTopColor
      ctx.fillRect(0, 0, 1, 1)
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data
      wrapperBorderRgb = [r, g, b]
    }

    return {
      wrapperBorderTopWidth: wrapperStyle.borderTopWidth,
      wrapperBorderTopStyle: wrapperStyle.borderTopStyle,
      wrapperBorderTopColor: wrapperStyle.borderTopColor,
      wrapperBorderRgb,
      wrapperBoxShadow: wrapperStyle.boxShadow,
      inputBorderTopWidth: inputStyle.borderTopWidth,
      inputBorderRightWidth: inputStyle.borderRightWidth,
      inputBorderBottomWidth: inputStyle.borderBottomWidth,
      inputBorderLeftWidth: inputStyle.borderLeftWidth,
      inputBoxShadow: inputStyle.boxShadow,
      inputBackgroundColor: inputStyle.backgroundColor,
      ariaInvalid: input.getAttribute('aria-invalid'),
      ariaDescribedBy: describedBy,
      errorVisible: Boolean(errorEl && errorEl.textContent?.trim()),
    }
  }, inputId)
}

test.describe('TC-CHKT-15152: Public pay page invalid fields render one clean red border', () => {
  test('shows a single outer red border without an inner red shadow in both light and dark themes while preserving focus and a11y', async ({
    browser,
    request,
    baseURL,
  }) => {
    let token: string | null = null
    const createdIds: string[] = []

    try {
      token = await getAuthToken(request, 'admin')
      const lightLink = await createPayLink(request, token, 'light')
      createdIds.push(lightLink.id)
      const darkLink = await createPayLink(request, token, 'dark')
      createdIds.push(darkLink.id)

      const scenarios: Array<{ mode: 'light' | 'dark'; slug: string }> = [
        { mode: 'light', slug: lightLink.slug },
        { mode: 'dark', slug: darkLink.slug },
      ]

      for (const scenario of scenarios) {
        const context = await browser.newContext({
          baseURL,
          colorScheme: scenario.mode,
        })
        try {
          const page = await context.newPage()
          await page.goto(`/pay/${encodeURIComponent(scenario.slug)}`, { waitUntil: 'networkidle' })
          await expect(page.getByRole('button', { name: /pay now/i })).toBeVisible()

          // Submit empty form to trigger validation on First name, Last name, Email, and Amount
          await page.getByRole('button', { name: /pay now/i }).click()

          const invalidFieldIds = [
            'checkout-customer-firstName',
            'checkout-customer-lastName',
            'checkout-customer-email',
            'checkout-custom-amount',
          ]

          for (const fieldId of invalidFieldIds) {
            await expect(page.locator(`#${fieldId}`)).toHaveAttribute('aria-invalid', 'true')
            await expect.poll(
              async () => isRedDominantRgb((await inspectInputBorderGeometry(page, fieldId)).wrapperBorderRgb),
              { message: `${scenario.mode} ${fieldId} wrapper border transitions to red` },
            ).toBe(true)
            const geometry = await inspectInputBorderGeometry(page, fieldId)

            // Outer wrapper renders exactly one 1px solid red border
            expect(geometry.wrapperBorderTopWidth, `${scenario.mode} ${fieldId} wrapper width`).toBe('1px')
            expect(geometry.wrapperBorderTopStyle, `${scenario.mode} ${fieldId} wrapper style`).toBe('solid')
            expect(
              isRedDominantRgb(geometry.wrapperBorderRgb),
              `${scenario.mode} ${fieldId} wrapper color=${geometry.wrapperBorderTopColor} rgb=${JSON.stringify(geometry.wrapperBorderRgb)}`,
            ).toBe(true)

            // Inner <input> must NOT paint a second border or box-shadow inside the wrapper
            expect(geometry.inputBorderTopWidth, `${scenario.mode} ${fieldId} inner border top width`).toBe('0px')
            expect(geometry.inputBorderRightWidth, `${scenario.mode} ${fieldId} inner border right width`).toBe('0px')
            expect(geometry.inputBorderBottomWidth, `${scenario.mode} ${fieldId} inner border bottom width`).toBe('0px')
            expect(geometry.inputBorderLeftWidth, `${scenario.mode} ${fieldId} inner border left width`).toBe('0px')
            expect(geometry.inputBoxShadow, `${scenario.mode} ${fieldId} inner boxShadow`).toBe('none')
            expect(geometry.inputBackgroundColor, `${scenario.mode} ${fieldId} inner background`).toBe('rgba(0, 0, 0, 0)')

            // Accessibility wiring remains intact
            expect(geometry.ariaInvalid).toBe('true')
            expect(geometry.ariaDescribedBy).toBe(`${fieldId}-error`)
            expect(geometry.errorVisible).toBe(true)
          }

          // Hovering an invalid field keeps its red border
          await page.locator('#checkout-customer-email').hover()
          const hovered = await inspectInputBorderGeometry(page, 'checkout-customer-email')
          expect(isRedDominantRgb(hovered.wrapperBorderRgb)).toBe(true)
          expect(hovered.inputBoxShadow).toBe('none')

          // Invalid multiline Textarea also renders one clean red border and no box-shadow halo
          const textareaState = await page.evaluate(() => {
            const el = document.getElementById('checkout-customer-address') as HTMLTextAreaElement | null
            if (!el) throw new Error('Textarea #checkout-customer-address not found')
            const style = getComputedStyle(el)
            const canvas = document.createElement('canvas')
            canvas.width = 1
            canvas.height = 1
            const ctx = canvas.getContext('2d')
            let rgb: [number, number, number] = [0, 0, 0]
            if (ctx) {
              ctx.fillStyle = style.borderTopColor
              ctx.fillRect(0, 0, 1, 1)
              const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data
              rgb = [r, g, b]
            }
            return {
              borderTopWidth: style.borderTopWidth,
              borderTopStyle: style.borderTopStyle,
              borderRgb: rgb,
              ariaInvalid: el.getAttribute('aria-invalid'),
            }
          })
          expect(textareaState.borderTopWidth).toBe('1px')
          expect(textareaState.borderTopStyle).toBe('solid')
          expect(isRedDominantRgb(textareaState.borderRgb)).toBe(true)
          expect(textareaState.ariaInvalid).toBe('true')

          // Focus invalid field: focus ring appears on wrapper while inner input keeps no shadow/border
          await page.locator('#checkout-customer-firstName').focus()
          const focused = await inspectInputBorderGeometry(page, 'checkout-customer-firstName')
          expect(isRedDominantRgb(focused.wrapperBorderRgb)).toBe(true)
          expect(focused.wrapperBoxShadow).not.toBe('none')
          expect(focused.inputBoxShadow).toBe('none')
          expect(focused.inputBorderTopWidth).toBe('0px')

          // Filling the field clears aria-invalid and removes the red error border
          await page.locator('#checkout-customer-firstName').fill('Ada')
          await expect(page.locator('#checkout-customer-firstName')).not.toHaveAttribute('aria-invalid', 'true')
          await expect.poll(
            async () => isRedDominantRgb((await inspectInputBorderGeometry(page, 'checkout-customer-firstName')).wrapperBorderRgb),
            { message: `${scenario.mode} firstName wrapper border clears red after edit` },
          ).toBe(false)
          const cleared = await inspectInputBorderGeometry(page, 'checkout-customer-firstName')
          expect(cleared.inputBoxShadow).toBe('none')
        } finally {
          await context.close()
        }
      }
    } finally {
      for (const id of createdIds) {
        await deleteCheckoutEntityIfExists(request, token, 'links', id)
      }
    }
  })
})
