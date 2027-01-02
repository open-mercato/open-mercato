import { expect, test, type Route } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteGeneralEntityIfExists,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

type HeldRoute = {
  route: Route
  release: (mode?: 'fulfill' | 'error') => Promise<void>
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

/**
 * TC-DIR-030: Create organization page prevents duplicate initial reads and stale tenant tree overwrites (#14828)
 */
test.describe('TC-DIR-030: Create organization tenant tree race protection (#14828)', () => {
  test('cancels stale tenant tree loads for superadmin and keeps regular admin tree scoped', async ({
    browser,
    request,
  }) => {
    test.setTimeout(90_000)

    const superToken = await getAuthToken(request, 'superadmin')
    const { tenantId: primaryTenantId } = getTokenContext(superToken)
    expect(primaryTenantId, 'Superadmin token should include a tenant context').toBeTruthy()

    const stamp = randomUUID().slice(0, 8)
    const secondaryTenantName = `QA Tenant 14828 ${stamp}`
    const primaryOrgName = `QA Primary Org 14828 ${stamp}`
    const secondaryOrgName = `QA Secondary Org 14828 ${stamp}`
    const cleanups: Array<() => Promise<unknown>> = []

    try {
      const createTenantRes = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superToken,
        data: { name: secondaryTenantName },
      })
      expect(createTenantRes.status(), 'POST /api/directory/tenants should return 201').toBe(201)
      const secondaryTenantId = (await readJsonSafe<{ id?: string }>(createTenantRes))?.id ?? ''
      expect(secondaryTenantId, 'Created tenant should return an id').toBeTruthy()
      cleanups.push(() =>
        deleteGeneralEntityIfExists(request, superToken, '/api/directory/tenants', secondaryTenantId),
      )

      const primaryOrgId = await createOrganizationFixture(request, superToken, {
        tenantId: primaryTenantId!,
        name: primaryOrgName,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, superToken, primaryOrgId))

      const secondaryOrgId = await createOrganizationFixture(request, superToken, {
        tenantId: secondaryTenantId,
        name: secondaryOrgName,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, superToken, secondaryOrgId))

      // 1. Superadmin: single initial read, abort superseded initial load, stale success/error cannot overwrite active tenant
      const superContext = await browser.newContext()
      try {
        const page = await superContext.newPage()
        await login(page, 'superadmin')

        const treeUrls: string[] = []
        const abortedTreeUrls: string[] = []
        let holdInitialTree = true
        let holdPrimaryTenantTree = false
        const initialTreeSeen = createDeferred<HeldRoute>()
        const primaryTenantSeen = createDeferred<HeldRoute>()

        page.on('requestfailed', (failedRequest) => {
          const url = failedRequest.url()
          if (
            url.includes('/api/directory/organizations') &&
            url.includes('view=tree') &&
            (failedRequest.failure()?.errorText ?? '').includes('ABORTED')
          ) {
            abortedTreeUrls.push(url)
          }
        })

        await page.route('**/api/directory/organizations?*', async (route) => {
          const url = new URL(route.request().url())
          if (route.request().method() !== 'GET' || url.searchParams.get('view') !== 'tree') {
            await route.continue()
            return
          }
          treeUrls.push(route.request().url())
          const requestedTenantId = url.searchParams.get('tenantId')

          if (!requestedTenantId && holdInitialTree) {
            holdInitialTree = false
            const gate = createDeferred<'fulfill' | 'error'>()
            const upstream = await route.fetch().catch(() => null)
            const body = upstream ? await upstream.body().catch(() => Buffer.from('{"items":[]}')) : Buffer.from('{"items":[]}')
            const status = upstream?.status() ?? 200
            initialTreeSeen.resolve({
              route,
              release: async (mode = 'fulfill') => {
                gate.resolve(mode)
              },
            })
            const mode = await gate.promise
            if (mode === 'error') {
              await route.fulfill({ status: 500, json: { error: 'Synthetic late failure' } }).catch(() => undefined)
            } else {
              await route
                .fulfill({ status, contentType: 'application/json', body })
                .catch(() => undefined)
            }
            return
          }

          if (requestedTenantId === primaryTenantId && holdPrimaryTenantTree) {
            holdPrimaryTenantTree = false
            const gate = createDeferred<'fulfill' | 'error'>()
            primaryTenantSeen.resolve({
              route,
              release: async (mode = 'error') => {
                gate.resolve(mode)
              },
            })
            const mode = await gate.promise
            if (mode === 'error') {
              await route.fulfill({ status: 500, json: { error: 'Synthetic superseded error' } }).catch(() => undefined)
            } else {
              await route.continue().catch(() => undefined)
            }
            return
          }

          await route.continue()
        })

        await page.goto('/backend/directory/organizations/create', { waitUntil: 'domcontentloaded' })
        const heldInitial = await initialTreeSeen.promise

        const tenantSelect = page.locator('#tenantId')
        await expect(tenantSelect).toBeVisible()
        await expect(tenantSelect.locator(`option[value="${secondaryTenantId}"]`)).toHaveCount(1)

        // Superadmin mount must trigger only ONE initial tree request (no duplicate after role check)
        const initialTreeRequests = treeUrls.filter((rawUrl) => !new URL(rawUrl).searchParams.get('tenantId'))
        expect(initialTreeRequests, 'Mount as superadmin must issue exactly one initial tree read').toHaveLength(1)

        // Switch to secondary tenant while initial request is still pending
        await tenantSelect.selectOption(secondaryTenantId)

        const secondaryChildLabel = page.locator('label', { hasText: secondaryOrgName })
        await expect(secondaryChildLabel).toBeVisible()
        await expect(page.locator('#parentId').locator('option', { hasText: secondaryOrgName })).toHaveCount(1)
        await expect(page.locator('label', { hasText: primaryOrgName })).toHaveCount(0)

        // Confirm the superseded initial request was aborted and releasing it late does not overwrite Tenant 2
        await expect.poll(() => abortedTreeUrls.length).toBeGreaterThanOrEqual(1)
        await heldInitial.release('fulfill')
        await page.waitForTimeout(200)
        await expect(secondaryChildLabel).toBeVisible()
        await expect(page.locator('label', { hasText: primaryOrgName })).toHaveCount(0)

        // Switch to primary tenant (held) and immediately back to secondary tenant; fail the superseded request
        holdPrimaryTenantTree = true
        await tenantSelect.selectOption(primaryTenantId!)
        const heldPrimary = await primaryTenantSeen.promise
        await tenantSelect.selectOption(secondaryTenantId)

        await expect(secondaryChildLabel).toBeVisible()
        await heldPrimary.release('error')
        await page.waitForTimeout(200)
        await expect(secondaryChildLabel).toBeVisible()
        await expect(page.locator('label', { hasText: primaryOrgName })).toHaveCount(0)

        // Switch back to empty tenant selection -> reloads default scope and clears Tenant 2 children
        await tenantSelect.selectOption('')
        await expect(page.locator('label', { hasText: primaryOrgName })).toBeVisible()
        await expect(secondaryChildLabel).toHaveCount(0)
      } finally {
        await superContext.close()
      }

      // 2. Regular administrator: single tree request, no Tenant select, only primary tenant org visible
      const adminContext = await browser.newContext()
      try {
        const page = await adminContext.newPage()
        await login(page, 'admin')

        const adminTreeUrls: string[] = []
        page.on('request', (req) => {
          if (req.method() === 'GET' && req.url().includes('/api/directory/organizations') && req.url().includes('view=tree')) {
            adminTreeUrls.push(req.url())
          }
        })

        await page.goto('/backend/directory/organizations/create', { waitUntil: 'domcontentloaded' })
        await expect(page.locator('label', { hasText: primaryOrgName })).toBeVisible()
        await expect(page.locator('label', { hasText: secondaryOrgName })).toHaveCount(0)
        await expect(page.locator('#tenantId')).toHaveCount(0)
        expect(adminTreeUrls, 'Regular admin mount should issue a single tree request').toHaveLength(1)
        expect(new URL(adminTreeUrls[0]).searchParams.get('tenantId')).toBeNull()
      } finally {
        await adminContext.close()
      }
    } finally {
      for (const cleanup of cleanups.reverse()) {
        await cleanup().catch(() => undefined)
      }
    }
  })
})
