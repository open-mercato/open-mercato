import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'

export const integrationMeta = { dependsOnModules: ['search'] }

type VectorStoreResponse = {
  currentDriver?: string
  configured?: boolean
  drivers?: Array<{ id: string; name: string; implemented: boolean; envVars: Array<{ name: string; set: boolean }> }>
  activeStore?: {
    id: string
    label: string
    status: 'checking' | 'ready' | 'unavailable'
    reasonCode: string | null
    capabilities: {
      indexDocFilter: boolean
      accessTerms: boolean
      list: boolean
      count: boolean
      purge: boolean
      removeOrphans: boolean
      tableDimension: boolean
      deleteForPrivacy: boolean
    }
  }
  registeredStores?: Array<{
    id: string
    label: string
    driverId: string
    qualified: boolean
    status: string
  }>
}

type SearchSettingsResponse = {
  settings?: {
    vectorConfigured?: boolean
    vectorAvailable?: boolean
    vectorStoreStatus?: {
      id: string
      label: string
      status: string
      reasonCode: string | null
    } | null
  }
}

test.describe('TC-SEARCH-vector-store-provider: vector store provider diagnostics, auth, and Settings UI', () => {
  test('exposes sanitized activeStore and registeredStores diagnostics on vector-store and aggregate settings APIs', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')

    const storeRes = await apiRequest(request, 'GET', '/api/search/settings/vector-store', { token })
    expect(storeRes.status()).toBe(200)
    const storeBody = (await readJsonSafe<VectorStoreResponse>(storeRes)) ?? {}
    expect(['pgvector', 'qdrant', 'chromadb']).toContain(storeBody.currentDriver)
    expect(storeBody.activeStore).toBeDefined()
    expect(storeBody.activeStore?.id).toMatch(/^[a-z0-9._-]+\/[a-z0-9._-]+$/)
    expect(['checking', 'ready', 'unavailable']).toContain(storeBody.activeStore?.status)
    expect(typeof storeBody.activeStore?.capabilities?.list).toBe('boolean')
    expect(typeof storeBody.activeStore?.capabilities?.purge).toBe('boolean')
    expect(Array.isArray(storeBody.registeredStores)).toBe(true)

    const serialized = JSON.stringify(storeBody)
    expect(serialized).not.toContain('postgres://')
    expect(serialized).not.toContain('postgresql://')
    expect(serialized).not.toContain('sk-')

    const settingsRes = await apiRequest(request, 'GET', '/api/search/settings', { token })
    expect(settingsRes.status()).toBe(200)
    const settingsBody = (await readJsonSafe<SearchSettingsResponse>(settingsRes)) ?? {}
    expect(typeof settingsBody.settings?.vectorConfigured).toBe('boolean')
    expect(typeof settingsBody.settings?.vectorAvailable).toBe('boolean')
    expect(settingsBody.settings?.vectorStoreStatus?.id).toBe(storeBody.activeStore?.id)

    const embeddingsRes = await apiRequest(request, 'GET', '/api/search/embeddings', { token })
    expect(embeddingsRes.status()).toBe(200)

    const searchRes = await apiRequest(request, 'GET', '/api/search/search?q=test&limit=5', { token })
    expect(searchRes.status()).toBe(200)

    const globalRes = await apiRequest(request, 'GET', '/api/search/search/global?q=test&limit=5', { token })
    expect(globalRes.status()).toBe(200)
  })

  test('enforces authentication and search.view / search.embeddings.manage authorization boundaries', async ({ request }) => {
    const anonRes = await apiRequest(request, 'GET', '/api/search/settings/vector-store')
    expect(anonRes.status()).toBe(401)

    const operator = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(operator)
    const roleName = `qa-vs-reader-${randomUUID().slice(0, 8)}`
    const email = `${roleName}@example.test`
    const password = `QaVsReader!${randomUUID().slice(0, 8)}`
    let roleId: string | null = null
    let userId: string | null = null

    try {
      roleId = await createRoleFixture(request, operator, { name: roleName, tenantId })
      await setRoleAclFeatures(request, operator, {
        roleId,
        features: ['search.view'],
        organizations: [organizationId],
      })
      userId = await createUserFixture(request, operator, {
        email,
        password,
        name: roleName,
        roles: [roleName],
        organizationId,
      })

      const readerToken = await getAuthToken(request, email, password)
      const viewRes = await apiRequest(request, 'GET', '/api/search/settings/vector-store', { token: readerToken })
      expect(viewRes.status()).toBe(200)

      const manageRes = await apiRequest(request, 'POST', '/api/search/embeddings/reindex', {
        token: readerToken,
        data: { purgeFirst: false },
      })
      expect(manageRes.status()).toBe(403)

      const purgeRes = await apiRequest(request, 'DELETE', '/api/search/index?confirmAll=true', {
        token: readerToken,
      })
      expect(purgeRes.status()).toBe(403)
    } finally {
      await deleteUserIfExists(request, operator, userId)
      await deleteRoleIfExists(request, operator, roleId)
    }
  })

  test('renders active vector store diagnostics and Index Management destination cleanly on desktop and mobile', async ({ page }) => {
    const consoleErrors: string[] = []
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })

    await login(page, 'superadmin')
    await page.goto('/backend/config/search')
    await page.waitForLoadState('domcontentloaded')
    await expect(page.getByRole('heading', { name: 'Search Settings' })).toBeVisible()

    const activeCard = page.getByTestId('active-vector-store-card')
    await expect(activeCard).toBeVisible()
    await expect(activeCard).toContainText(/open-mercato\/(pgvector|qdrant)/)

    const indexTab = page.getByRole('tab', { name: 'Index Management' }).last()
    await indexTab.click()
    await expect(page.getByTestId('vector-reindex-destination')).toBeVisible()

    const activityTab = page.getByRole('tab', { name: 'Activity' }).last()
    await activityTab.click()
    await expect(activityTab).toHaveAttribute('aria-selected', 'true')

    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole('tab', { name: 'Configuration' }).last().click()
    await expect(activeCard).toBeVisible()

    const hasHorizontalOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 2,
    )
    expect(hasHorizontalOverflow).toBe(false)
    expect(consoleErrors.filter((line) => line.toLowerCase().includes('hydration'))).toEqual([])
  })
})
