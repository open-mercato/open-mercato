import { test, expect, type APIRequestContext, type APIResponse } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { getAuthToken, apiRequest } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import {
  expectConflictBanner,
  expectConflictBody,
  expectNoConflictBanner,
  resolveApiUrl,
} from '@open-mercato/core/modules/core/__integration__/helpers/optimisticLockUi'
import {
  createFeatureToggleFixture,
  deleteFeatureToggleIfExists,
} from '@open-mercato/core/modules/core/__integration__/helpers/featureTogglesFixtures'
import { fillControlledInput } from '@open-mercato/core/modules/core/__integration__/helpers/ui'
import {
  OPTIMISTIC_LOCK_HEADER_NAME,
  OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

/**
 * TC-LOCK-OSS-051 — reserved version zero on the feature-toggle override (first opted-in site).
 *
 * Spec: .ai/specs/2026-12-05-optimistic-lock-not-yet-saved-version.md (Phase 1)
 *
 * While a tenant has no override for a toggle, the override card sends the reserved
 * not-yet-saved version. A stale first save (another admin created the override
 * meanwhile) must answer 409 and surface the conflict bar instead of overwriting.
 * Each test creates its own string toggle so no seeded override state is shared.
 */

const FT_OVERRIDES_API = '/api/feature_toggles/overrides'

type OverrideState = { updatedAt: string | null; value: unknown; id: string }

async function readOverride(request: APIRequestContext, token: string, toggleId: string): Promise<OverrideState> {
  const response = await apiRequest(request, 'GET', `/api/feature_toggles/global/${toggleId}/override`, { token })
  expect(response.status(), 'GET override should be 200').toBe(200)
  const body = (await response.json()) as { updatedAt?: string | null; value?: unknown; id?: string }
  return { updatedAt: body.updatedAt ?? null, value: body.value, id: body.id ?? '' }
}

async function putOverride(
  request: APIRequestContext,
  token: string,
  data: { toggleId: string; isOverride: boolean; overrideValue?: unknown },
  lockValue: string | null,
): Promise<APIResponse> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  }
  if (lockValue) headers[OPTIMISTIC_LOCK_HEADER_NAME] = lockValue
  return request.fetch(resolveApiUrl(FT_OVERRIDES_API), { method: 'PUT', headers, data })
}

async function createStringToggle(request: APIRequestContext, superadminToken: string, label: string): Promise<string> {
  const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  return createFeatureToggleFixture(request, superadminToken, {
    identifier: `qa_lock_051_${label}_${stamp}`,
    name: `QA Lock 051 ${label}`,
    type: 'string',
    category: 'qa',
    defaultValue: 'default',
  })
}

test.describe('TC-LOCK-OSS-051: reserved not-yet-saved version on feature toggle overrides', () => {
  test('API: a stale first save answers 409 and keeps the first admin\'s value', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    let toggleId: string | null = null
    try {
      toggleId = await createStringToggle(request, superadminToken, 'api')
      expect((await readOverride(request, adminToken, toggleId)).updatedAt).toBeNull()

      const first = await putOverride(
        request,
        adminToken,
        { toggleId, isOverride: true, overrideValue: 'admin B' },
        OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
      )
      expect(first.status(), 'first save with the reserved version should succeed').toBe(200)
      const firstBody = (await first.json()) as { updatedAt?: string | null }
      expect(typeof firstBody.updatedAt, 'PUT should return the saved version').toBe('string')

      const stale = await putOverride(
        request,
        adminToken,
        { toggleId, isOverride: true, overrideValue: 'admin A' },
        OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
      )
      const conflict = await expectConflictBody(stale)
      expect(conflict.currentUpdatedAt).toBe(firstBody.updatedAt)
      expect(conflict.expectedUpdatedAt).toBe(OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION)

      const after = await readOverride(request, adminToken, toggleId)
      expect(after.value).toBe('admin B')

      const followUp = await putOverride(
        request,
        adminToken,
        { toggleId, isOverride: true, overrideValue: 'admin B again' },
        firstBody.updatedAt ?? null,
      )
      expect(followUp.status(), 'a save with the returned version should succeed').toBe(200)

      const headerless = await putOverride(
        request,
        adminToken,
        { toggleId, isOverride: true, overrideValue: 'integrator' },
        null,
      )
      expect(headerless.status(), 'header-less saves keep last-write-wins').toBe(200)
      expect((await readOverride(request, adminToken, toggleId)).value).toBe('integrator')
    } finally {
      if (toggleId) await putOverride(request, adminToken, { toggleId, isOverride: false }, null).catch(() => undefined)
      await deleteFeatureToggleIfExists(request, superadminToken, toggleId)
    }
  })

  test('API: two overlapping first saves — one wins, the other gets 409', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    let toggleId: string | null = null
    try {
      toggleId = await createStringToggle(request, superadminToken, 'race')
      const id = toggleId
      const [left, right] = await Promise.all([
        putOverride(request, adminToken, { toggleId: id, isOverride: true, overrideValue: 'left' }, OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION),
        putOverride(request, adminToken, { toggleId: id, isOverride: true, overrideValue: 'right' }, OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION),
      ])
      const statuses = [left.status(), right.status()].sort()
      expect(statuses, 'exactly one overlapping first save should win; neither may be a 500').toEqual([200, 409])
      const loser = left.status() === 409 ? left : right
      const body = (await loser.json()) as { code?: string }
      expect(body.code).toBe('optimistic_lock_conflict')
      const winnerValue = left.status() === 200 ? 'left' : 'right'
      expect((await readOverride(request, adminToken, id)).value).toBe(winnerValue)
    } finally {
      if (toggleId) await putOverride(request, adminToken, { toggleId, isOverride: false }, null).catch(() => undefined)
      await deleteFeatureToggleIfExists(request, superadminToken, toggleId)
    }
  })

  test('API: a reserved-version "inherit" removes nothing when no override exists', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    let toggleId: string | null = null
    try {
      toggleId = await createStringToggle(request, superadminToken, 'inherit')
      const removal = await putOverride(
        request,
        adminToken,
        { toggleId, isOverride: false },
        OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
      )
      expect(removal.status()).toBe(200)
      expect(await removal.json()).toMatchObject({ ok: true, overrideToggleId: null, updatedAt: null })

      const created = await putOverride(request, adminToken, { toggleId, isOverride: true, overrideValue: 'kept' }, null)
      expect(created.status()).toBe(200)
      const staleRemoval = await putOverride(
        request,
        adminToken,
        { toggleId, isOverride: false },
        OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
      )
      await expectConflictBody(staleRemoval)
      expect((await readOverride(request, adminToken, toggleId)).value).toBe('kept')
    } finally {
      if (toggleId) await putOverride(request, adminToken, { toggleId, isOverride: false }, null).catch(() => undefined)
      await deleteFeatureToggleIfExists(request, superadminToken, toggleId)
    }
  })

  test('UI: a stale first save in the override card shows the conflict bar', async ({ page }) => {
    const superadminToken = await getAuthToken(page.request, 'superadmin')
    const adminToken = await getAuthToken(page.request, 'admin')
    let toggleId: string | null = null
    try {
      toggleId = await createStringToggle(page.request, superadminToken, 'ui_stale')

      await login(page, 'admin')
      await page.goto(`/backend/feature-toggles/global/${toggleId}`)
      const overrideCheckbox = page.locator('[data-crud-field-id="isOverride"]').getByRole('checkbox')
      await expect(overrideCheckbox).toBeVisible({ timeout: 10_000 })

      const otherAdmin = await putOverride(
        page.request,
        adminToken,
        { toggleId, isOverride: true, overrideValue: 'other admin' },
        null,
      )
      expect(otherAdmin.status(), 'the other admin\'s first save should succeed').toBe(200)

      await overrideCheckbox.check()
      const valueInput = page.locator('[data-crud-field-id="overrideValue"] input').first()
      await expect(valueInput).toBeVisible()
      await fillControlledInput(valueInput, 'stale page')
      const putPromise = page.waitForResponse(
        (response) => response.request().method() === 'PUT' && response.url().includes(FT_OVERRIDES_API),
        { timeout: 10_000 },
      )
      await page.getByRole('button', { name: /save override/i }).click()
      const settled = await putPromise
      expect(settled.request().headers()[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION)
      expect(settled.status()).toBe(409)
      await expectConflictBanner(page)
      expect((await readOverride(page.request, adminToken, toggleId)).value).toBe('other admin')
    } finally {
      if (toggleId) await putOverride(page.request, adminToken, { toggleId, isOverride: false }, null).catch(() => undefined)
      await deleteFeatureToggleIfExists(page.request, superadminToken, toggleId)
    }
  })

  test('UI: a first save followed by a second save on the same page raises no conflict', async ({ page }) => {
    const superadminToken = await getAuthToken(page.request, 'superadmin')
    const adminToken = await getAuthToken(page.request, 'admin')
    let toggleId: string | null = null
    try {
      toggleId = await createStringToggle(page.request, superadminToken, 'ui_clean')

      await login(page, 'admin')
      await page.goto(`/backend/feature-toggles/global/${toggleId}`)
      const overrideCheckbox = page.locator('[data-crud-field-id="isOverride"]').getByRole('checkbox')
      await expect(overrideCheckbox).toBeVisible({ timeout: 10_000 })
      await overrideCheckbox.check()
      const valueInput = page.locator('[data-crud-field-id="overrideValue"] input').first()
      await expect(valueInput).toBeVisible()

      for (const value of ['first save', 'second save']) {
        await fillControlledInput(valueInput, value)
        const putPromise = page.waitForResponse(
          (response) => response.request().method() === 'PUT' && response.url().includes(FT_OVERRIDES_API),
          { timeout: 10_000 },
        )
        await page.getByRole('button', { name: /save override/i }).click()
        const settled = await putPromise
        expect(settled.status(), `${value} should not 409`).toBe(200)
      }
      await expectNoConflictBanner(page)
      expect((await readOverride(page.request, adminToken, toggleId)).value).toBe('second save')
    } finally {
      if (toggleId) await putOverride(page.request, adminToken, { toggleId, isOverride: false }, null).catch(() => undefined)
      await deleteFeatureToggleIfExists(page.request, superadminToken, toggleId)
    }
  })
})
