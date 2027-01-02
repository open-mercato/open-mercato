import { expect, test } from '@playwright/test'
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

type HeldRequest = {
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
  test('cancels stale tenant tree loads and resets prior selections when superadmin switches tenants', async ({
    page,
    request,
  }) => {
    const superToken = await getAuthToken(request, 'superadmin')
    const { tenantId: primaryTenantId } = getTokenContext(superToken)
    expect(primaryTenantId, 'Superadmin token should include a tenant context').toBeTruthy()

    const stamp = randomUUID().slice(0, 8)
    const secondaryTenantName = `QA Tenant 14828 ${stamp}`
    const primaryOrgName = `QA Primary Org 14828 ${stamp}`
    const secondaryOrgName = `QA Secondary Org 14828 ${stamp}`
    const cleanups: Array<() => Promise<unknown>> = []
    const releaseAllHeld: Array<() => void> = []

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

      await login(page, 'superadmin')

      const treeUrls: string[] = []
      const abortedTreeUrls: string[] = []
      let holdInitialTree = true
      let holdPrimaryTenantTree = false
      const heldInitialRequests: HeldRequest[] = []
      const primaryTenantSeen = createDeferred<HeldRequest>()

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
          await route.continue().catch(() => undefined)
          return
        }
        treeUrls.push(route.request().url())
        const requestedTenantId = url.searchParams.get('tenantId')

        if (!requestedTenantId && holdInitialTree) {
          const gate = createDeferred<'fulfill' | 'error'>()
          const settled = createDeferred<void>()
          releaseAllHeld.push(() => gate.resolve('fulfill'))
          const upstream = await route.fetch().catch(() => null)
          const body = upstream
            ? await upstream.body().catch(() => Buffer.from('{"items":[]}'))
            : Buffer.from('{"items":[]}')
          const status = upstream?.status() ?? 200
          heldInitialRequests.push({
            release: async (mode = 'fulfill') => {
              gate.resolve(mode)
              await settled.promise
            },
          })
          try {
            const mode = await gate.promise
            if (mode === 'error') {
              await route
                .fulfill({ status: 500, json: { error: 'Synthetic late failure' } })
                .catch(() => undefined)
            } else {
              await route
                .fulfill({ status, contentType: 'application/json', body })
                .catch(() => undefined)
            }
          } finally {
            settled.resolve()
          }
          return
        }

        if (requestedTenantId === primaryTenantId && holdPrimaryTenantTree) {
          holdPrimaryTenantTree = false
          const gate = createDeferred<'fulfill' | 'error'>()
          const settled = createDeferred<void>()
          releaseAllHeld.push(() => gate.resolve('error'))
          primaryTenantSeen.resolve({
            release: async (mode = 'error') => {
              gate.resolve(mode)
              await settled.promise
            },
          })
          try {
            const mode = await gate.promise
            if (mode === 'error') {
              await route
                .fulfill({ status: 500, json: { error: 'Synthetic superseded error' } })
                .catch(() => undefined)
            } else {
              await route.continue().catch(() => undefined)
            }
          } finally {
            settled.resolve()
          }
          return
        }

        await route.continue().catch(() => undefined)
      })

      await page.goto('/backend/directory/organizations/create', { waitUntil: 'domcontentloaded' })

      const tenantSelect = page.locator('#tenantId')
      await expect(tenantSelect).toBeVisible()
      await expect(tenantSelect.locator(`option[value="${secondaryTenantId}"]`)).toHaveCount(1)

      await expect
        .poll(
          () => {
            const initialTotal = treeUrls.filter((rawUrl) => !new URL(rawUrl).searchParams.get('tenantId')).length
            const initialAborted = abortedTreeUrls.filter((rawUrl) => !new URL(rawUrl).searchParams.get('tenantId')).length
            return heldInitialRequests.length > 0 ? initialTotal - initialAborted : 0
          },
          { message: 'Mount as superadmin must leave exactly one active initial tree read' },
        )
        .toBe(1)

      const abortedBeforeSwitch = abortedTreeUrls.length
      await tenantSelect.selectOption(secondaryTenantId)

      const secondaryChildLabel = page.locator('label', { hasText: secondaryOrgName })
      const parentSelect = page.locator('#parentId')
      await expect(secondaryChildLabel).toBeVisible()
      await expect(parentSelect).toBeEnabled()
      await expect(parentSelect.locator('option', { hasText: secondaryOrgName })).toHaveCount(1)
      await expect(page.locator('label', { hasText: primaryOrgName })).toHaveCount(0)

      await expect.poll(() => abortedTreeUrls.length).toBeGreaterThan(abortedBeforeSwitch)
      for (const held of heldInitialRequests) {
        await held.release('fulfill')
      }
      await expect(secondaryChildLabel).toBeVisible()
      await expect(page.locator('label', { hasText: primaryOrgName })).toHaveCount(0)

      // Pick both Parent and Child under secondary tenant, then switch to primary (held) and back to secondary; fail superseded primary
      const acknowledgeBanner = page.getByRole('button', { name: 'Acknowledge' })
      if (await acknowledgeBanner.isVisible().catch(() => false)) {
        await acknowledgeBanner.click()
      }
      await parentSelect.selectOption(secondaryOrgId)
      await expect(parentSelect).toHaveValue(secondaryOrgId)
      await secondaryChildLabel.locator('input[type="checkbox"]').check()
      await expect(secondaryChildLabel.locator('input[type="checkbox"]')).toBeChecked()

      holdPrimaryTenantTree = true
      await tenantSelect.selectOption(primaryTenantId!)
      const heldPrimary = await primaryTenantSeen.promise
      await tenantSelect.selectOption(secondaryTenantId)

      await expect(secondaryChildLabel).toBeVisible()
      await expect(parentSelect).toHaveValue('')
      await expect(secondaryChildLabel.locator('input[type="checkbox"]')).not.toBeChecked()
      await heldPrimary.release('error')
      await expect(secondaryChildLabel).toBeVisible()
      await expect(page.locator('label', { hasText: primaryOrgName })).toHaveCount(0)

      // Switch back to empty tenant selection -> reloads default scope and clears Tenant 2 children
      holdInitialTree = false
      await tenantSelect.selectOption('')
      await expect(page.locator('label', { hasText: primaryOrgName })).toBeVisible()
      await expect(parentSelect).toHaveValue('')
      await expect(secondaryChildLabel).toHaveCount(0)
    } finally {
      for (const release of releaseAllHeld) {
        release()
      }
      await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => undefined)
      for (const cleanup of cleanups.reverse()) {
        await cleanup().catch(() => undefined)
      }
    }
  })

  test('loads a single scoped organization tree for a regular administrator', async ({
    page,
    request,
  }) => {
    const superToken = await getAuthToken(request, 'superadmin')
    const { tenantId: primaryTenantId } = getTokenContext(superToken)
    expect(primaryTenantId, 'Superadmin token should include a tenant context').toBeTruthy()

    const stamp = randomUUID().slice(0, 8)
    const secondaryTenantName = `QA Admin Tenant 14828 ${stamp}`
    const primaryOrgName = `QA Admin Primary Org ${stamp}`
    const secondaryOrgName = `QA Admin Secondary Org ${stamp}`
    const cleanups: Array<() => Promise<unknown>> = []

    try {
      const createTenantRes = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superToken,
        data: { name: secondaryTenantName },
      })
      expect(createTenantRes.status(), 'POST /api/directory/tenants should return 201').toBe(201)
      const secondaryTenantId = (await readJsonSafe<{ id?: string }>(createTenantRes))?.id ?? ''
      expect(secondaryTenantId).toBeTruthy()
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

      await login(page, 'admin')

      const adminTreeUrls: string[] = []
      const adminAbortedTreeUrls: string[] = []
      page.on('request', (req) => {
        if (
          req.method() === 'GET' &&
          req.url().includes('/api/directory/organizations') &&
          req.url().includes('view=tree')
        ) {
          adminTreeUrls.push(req.url())
        }
      })
      page.on('requestfailed', (failedRequest) => {
        const url = failedRequest.url()
        if (
          url.includes('/api/directory/organizations') &&
          url.includes('view=tree') &&
          (failedRequest.failure()?.errorText ?? '').includes('ABORTED')
        ) {
          adminAbortedTreeUrls.push(url)
        }
      })

      await page.goto('/backend/directory/organizations/create', { waitUntil: 'domcontentloaded' })
      await expect(page.locator('label', { hasText: primaryOrgName })).toBeVisible()
      await expect(page.locator('#parentId')).toBeEnabled()
      await expect(page.locator('label', { hasText: secondaryOrgName })).toHaveCount(0)
      await expect(page.locator('#tenantId')).toHaveCount(0)
      await expect
        .poll(() => adminTreeUrls.length - adminAbortedTreeUrls.length, {
          message: 'Regular admin mount should issue a single active tree request',
        })
        .toBe(1)
      expect(new URL(adminTreeUrls[adminTreeUrls.length - 1]).searchParams.get('tenantId')).toBeNull()
    } finally {
      for (const cleanup of cleanups.reverse()) {
        await cleanup().catch(() => undefined)
      }
    }
  })
})
