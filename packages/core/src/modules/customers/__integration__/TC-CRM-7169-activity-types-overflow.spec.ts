import { expect, test as base, type Locator, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'directory'] }

const DICTIONARY_PATH = '/api/customers/dictionaries/activity-types'
const SETTINGS_PATH = '/backend/config/customers#customer-dictionary-activity-types'
const SECTION_SELECTOR = '#customer-dictionary-activity-types'
const LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'

const CUSTOM_TYPES = [
  {
    value: 'qa_overflow_alpha',
    label: 'Extended Enterprise Discovery Workshop Session',
    order: 201,
  },
  {
    value: 'qa_overflow_beta',
    label: 'Quarterly Executive Architecture Alignment Review',
    order: 202,
  },
  {
    value: 'qa_overflow_gamma',
    label: 'Post-Implementation Customer Success Check-In',
    order: 203,
  },
] as const

type OrgFixture = {
  token: string
  tenantId: string
  organizationId: string
  headers: Record<string, string>
}

type CreatedDictionaryEntry = {
  id: string
  updatedAt: string | null
}

function scopeHeaders(tenantId: string, organizationId: string) {
  return { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}` }
}

const test = base.extend<{ org: OrgFixture }>({
  org: async ({ request }, runTest) => {
    const token = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(await getAuthToken(request, 'admin'))
    const organization = await apiRequest(request, 'POST', '/api/directory/organizations', {
      token,
      data: { tenantId, name: `QA ActivityTypes overflow ${randomUUID()}` },
    })
    expect(organization.status(), await organization.text()).toBe(201)
    const { id: organizationId } = await organization.json() as { id: string }
    const headers = scopeHeaders(tenantId, organizationId)

    try {
      await runTest({ token, tenantId, organizationId, headers })
    } finally {
      const deleted = await apiRequest(request, 'DELETE', `/api/directory/organizations?id=${organizationId}`, { token })
      expect(deleted.ok(), await deleted.text()).toBe(true)
    }
  },
})

async function openActivityTypesSettings(page: Page, org: OrgFixture, width: number, height: number) {
  await acknowledgeGlobalNotices(page)
  const url = process.env.BASE_URL || 'http://localhost:3000'
  await page.context().addCookies([
    { name: 'auth_token', value: org.token, url, httpOnly: true, sameSite: 'Lax' },
    { name: 'om_selected_tenant', value: org.tenantId, url, sameSite: 'Lax' },
    { name: 'om_selected_org', value: org.organizationId, url, sameSite: 'Lax' },
  ])
  await page.setViewportSize({ width, height })
  await page.goto(SETTINGS_PATH, { waitUntil: 'domcontentloaded' })
  const section = page.locator(SECTION_SELECTOR)
  await expect(section).toBeVisible({ timeout: 30_000 })
  await section.scrollIntoViewIfNeeded()
  const region = section.getByRole('region').first()
  await expect(region).toBeVisible({ timeout: 30_000 })
  await expect(region.getByRole('cell', { name: 'meeting', exact: true })).toBeVisible({ timeout: 30_000 })
  return { section, region }
}

async function assertNoPageOverflow(page: Page, sectionSelector: string) {
  const layout = await page.evaluate((selector) => {
    const section = document.querySelector(selector)
    const rect = section?.getBoundingClientRect()
    return {
      docScrollWidth: document.documentElement.scrollWidth,
      docClientWidth: document.documentElement.clientWidth,
      cardRight: rect ? rect.right : -1,
      cardWidth: rect ? rect.width : -1,
    }
  }, sectionSelector)
  expect(layout.docScrollWidth).toBeLessThanOrEqual(layout.docClientWidth)
  expect(layout.cardRight).toBeLessThanOrEqual(layout.docClientWidth + 1)
  expect(layout.cardWidth).toBeGreaterThan(0)

  const scrolledX = await page.evaluate(() => {
    window.scrollTo(9999, 0)
    return window.scrollX
  })
  expect(scrolledX, 'the customers settings page must not scroll horizontally').toBe(0)
}

async function assertKeyboardHorizontalScroll(page: Page, region: Locator) {
  const containerState = await region.evaluate((el) => {
    const style = window.getComputedStyle(el)
    const tableWrapper = el.querySelector('table')?.parentElement
    const tableWrapperOverflowX = tableWrapper ? window.getComputedStyle(tableWrapper).overflowX : null
    el.scrollLeft = 0
    return {
      overflowX: style.overflowX,
      tabIndex: el.getAttribute('tabindex'),
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      tableWrapperOverflowX,
    }
  })

  expect(['auto', 'scroll']).toContain(containerState.overflowX)
  expect(containerState.tabIndex).toBe('0')
  expect(containerState.tableWrapperOverflowX).toBe('visible')
  expect(
    containerState.scrollWidth,
    `expected focused region itself to own horizontal overflow (${containerState.scrollWidth} vs ${containerState.clientWidth})`,
  ).toBeGreaterThan(containerState.clientWidth)

  await region.focus()
  const isFocused = await region.evaluate((el) => document.activeElement === el)
  expect(isFocused, 'the named scroll region must accept keyboard focus').toBe(true)

  for (let step = 0; step < 5; step += 1) {
    await page.keyboard.press('ArrowRight')
  }
  await expect
    .poll(() => region.evaluate((el) => el.scrollLeft), {
      message: 'ArrowRight on the focused region must scroll the table horizontally',
    })
    .toBeGreaterThan(0)

  for (let step = 0; step < 8; step += 1) {
    await page.keyboard.press('ArrowLeft')
  }
  await expect
    .poll(() => region.evaluate((el) => el.scrollLeft), {
      message: 'ArrowLeft on the focused region must scroll back horizontally',
    })
    .toBe(0)
}

/**
 * #7169: ActivityTypeEditor renders <DataTable embedded /> whose inner wrapper
 * switches to `md:overflow-visible` at >= 768px while keeping `overflow-x-auto`
 * below `md`. Wrapping it in a dedicated `overflow-x-auto` region and forcing
 * the inner table wrapper to `overflow-visible` ensures the single named,
 * keyboard-focusable region owns horizontal scrolling at both phone (390px)
 * and desktop (1280px+) widths.
 */
test.describe('TC-CRM-7169: activity types table scrolls inside its card (#7169)', () => {
  test('at 390px, the default activity types table scrolls by keyboard inside its card without page overflow', async ({ page, org }) => {
    test.slow()
    const { region } = await openActivityTypesSettings(page, org, 390, 844)

    await assertNoPageOverflow(page, SECTION_SELECTOR)
    await assertKeyboardHorizontalScroll(page, region)
  })

  test('at 1280px, custom activity types with long labels scroll by keyboard inside the card region without page overflow', async ({ page, request, org }) => {
    test.slow()
    const createdEntries: CreatedDictionaryEntry[] = []

    try {
      for (const item of CUSTOM_TYPES) {
        const created = await apiRequest(request, 'POST', DICTIONARY_PATH, {
          token: org.token,
          headers: org.headers,
          data: {
            value: item.value,
            label: item.label,
            behavior: {
              schemaVersion: 1,
              baseKind: 'meeting',
              selectable: true,
              order: item.order,
              fields: {
                endTime: true,
                allDay: false,
                recurrence: false,
                location: 'location',
                people: 'attendees',
                priority: true,
                resources: false,
              },
              customFieldsetIds: [],
            },
          },
        })
        expect(created.status(), await created.text()).toBe(201)
        const entry = await created.json() as { id: string; updatedAt?: string | null }
        createdEntries.push({ id: entry.id, updatedAt: entry.updatedAt ?? null })
      }

      const { region } = await openActivityTypesSettings(page, org, 1280, 800)
      await expect(region.getByRole('cell', { name: CUSTOM_TYPES[0].value, exact: true })).toBeVisible({ timeout: 30_000 })

      await assertNoPageOverflow(page, SECTION_SELECTOR)
      await assertKeyboardHorizontalScroll(page, region)
    } finally {
      const teardownErrors: string[] = []
      for (const entry of createdEntries) {
        try {
          const deleteHeaders = entry.updatedAt ? { ...org.headers, [LOCK_HEADER]: entry.updatedAt } : org.headers
          const deleted = await apiRequest(request, 'DELETE', `${DICTIONARY_PATH}/${entry.id}`, {
            token: org.token,
            headers: deleteHeaders,
          })
          if (deleted.status() !== 200) {
            teardownErrors.push(`DELETE ${entry.id} failed with ${deleted.status()}: ${await deleted.text()}`)
          }
        } catch (err) {
          teardownErrors.push(`DELETE ${entry.id} threw: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      expect(teardownErrors, teardownErrors.join('\n')).toEqual([])
    }
  })
})
