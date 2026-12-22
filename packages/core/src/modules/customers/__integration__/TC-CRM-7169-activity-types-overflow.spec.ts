import { expect, test as base, type Page } from '@playwright/test'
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

/**
 * #7169: ActivityTypeEditor renders <DataTable embedded /> whose inner wrapper
 * switches to `md:overflow-visible` at >= 768px. Wrapping it in a dedicated
 * `overflow-x-auto` region keeps the table scrollable inside its card at both
 * phone (390px) and desktop (1280px+) widths.
 */
test.describe('TC-CRM-7169: activity types table scrolls inside its card (#7169)', () => {
  test('at 390px, the default activity types table scrolls inside its card without page overflow', async ({ page, org }) => {
    test.slow()
    const { region } = await openActivityTypesSettings(page, org, 390, 844)

    await assertNoPageOverflow(page, SECTION_SELECTOR)

    const regionScroll = await region.evaluate((el) => {
      const style = window.getComputedStyle(el)
      return {
        overflowX: style.overflowX,
        tabIndex: el.getAttribute('tabindex'),
      }
    })
    expect(['auto', 'scroll']).toContain(regionScroll.overflowX)
    expect(regionScroll.tabIndex).toBe('0')

    const scrollable = await region.evaluate((el) => {
      const candidates = [el, ...Array.from(el.querySelectorAll<HTMLElement>('*'))]
      const target = candidates.find((node) => {
        const overflowX = window.getComputedStyle(node).overflowX
        return (overflowX === 'auto' || overflowX === 'scroll') && node.scrollWidth > node.clientWidth
      })
      if (!target) return { found: false, scrollLeft: 0, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }
      target.scrollLeft = 200
      return {
        found: true,
        scrollLeft: target.scrollLeft,
        scrollWidth: target.scrollWidth,
        clientWidth: target.clientWidth,
      }
    })
    expect(scrollable.found, `expected an overflow-x scroll container inside the card (${scrollable.scrollWidth} vs ${scrollable.clientWidth})`).toBe(true)
    expect(scrollable.scrollLeft).toBeGreaterThan(0)
  })

  test('at 1280px, custom activity types with long labels scroll inside the card region without page overflow', async ({ page, request, org }) => {
    test.slow()
    const createdIds: string[] = []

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
        const entry = await created.json() as { id: string }
        createdIds.push(entry.id)
      }

      const { region } = await openActivityTypesSettings(page, org, 1280, 800)
      await expect(region.getByRole('cell', { name: CUSTOM_TYPES[0].value, exact: true })).toBeVisible({ timeout: 30_000 })

      await assertNoPageOverflow(page, SECTION_SELECTOR)

      const regionState = await region.evaluate((el) => {
        const style = window.getComputedStyle(el)
        const overflow = el.scrollWidth > el.clientWidth
        if (overflow) el.scrollLeft = 200
        return {
          overflowX: style.overflowX,
          tabIndex: el.getAttribute('tabindex'),
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          scrollLeft: el.scrollLeft,
        }
      })
      expect(['auto', 'scroll']).toContain(regionState.overflowX)
      expect(regionState.tabIndex).toBe('0')
      expect(regionState.scrollWidth).toBeGreaterThan(regionState.clientWidth)
      expect(regionState.scrollLeft).toBeGreaterThan(0)
    } finally {
      if (createdIds.length > 0) {
        const current = await apiRequest(request, 'GET', DICTIONARY_PATH, { token: org.token, headers: org.headers })
        if (current.ok()) {
          const { items } = await current.json() as { items: Array<{ id: string; updatedAt: string | null }> }
          for (const id of createdIds) {
            const owned = items.find((item) => item.id === id)
            const deleteHeaders = owned?.updatedAt ? { ...org.headers, [LOCK_HEADER]: owned.updatedAt } : org.headers
            const deleted = await apiRequest(request, 'DELETE', `${DICTIONARY_PATH}/${id}`, {
              token: org.token,
              headers: deleteHeaders,
            })
            expect(deleted.status(), await deleted.text()).toBe(200)
          }
        }
      }
    }
  })
})
