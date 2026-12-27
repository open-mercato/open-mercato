import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

const MASKED_SECRET_VALUE = '__om_secret_unchanged__'

const integrationDetail = {
  integration: {
    id: 'gateway_stripe',
    title: 'Stripe',
    description: 'Stripe integration',
    category: 'payment',
    credentials: {
      fields: [
        { key: 'publishableKey', label: 'Publishable Key', type: 'text', required: true },
        { key: 'secretKey', label: 'Secret Key', type: 'secret', required: true },
        { key: 'webhookSecret', label: 'Webhook Signing Secret', type: 'secret', required: true },
      ],
    },
  },
  state: {
    isEnabled: false,
    apiVersion: null,
    reauthRequired: false,
    lastHealthStatus: null,
    lastHealthCheckedAt: null,
    lastHealthLatencyMs: null,
    enabledAt: null,
    updatedAt: '2026-08-21T12:00:00.000Z',
  },
  hasCredentials: true,
  credentialsUpdatedAt: '2026-08-21T12:00:00.000Z',
  healthStatus: 'unconfigured',
  analytics: {
    lastActivityAt: null,
    totalCount: 0,
    errorCount: 0,
    errorRate: 0,
    dailyCounts: [0, 0, 0, 0, 0, 0, 0],
  },
}

test.describe('TC-INT-011: write-only integration secret editing', () => {
  test('keeps configured secrets out of editable values and submits explicit unchanged intent', async ({ page }) => {
    await login(page, 'admin')

    const submittedBodies: Array<Record<string, unknown>> = []
    const reloadStarted = Promise.withResolvers<void>()
    const releaseReload = Promise.withResolvers<void>()

    await page.route('**/api/integrations/gateway_stripe', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(integrationDetail),
      })
    })
    await page.route('**/api/integrations/gateway_stripe/credentials', async (route) => {
      if (route.request().method() === 'PUT') {
        submittedBodies.push(route.request().postDataJSON() as Record<string, unknown>)
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true }),
        })
        return
      }

      if (submittedBodies.length === 1) {
        reloadStarted.resolve()
        await releaseReload.promise
      }

      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          credentials: {
            publishableKey: 'pk_test_ui',
            secretKey: MASKED_SECRET_VALUE,
            webhookSecret: MASKED_SECRET_VALUE,
          },
          secretFieldsConfigured: { secretKey: true, webhookSecret: true },
          updatedAt: '2026-08-21T12:00:00.000Z',
        }),
      })
    })
    await page.route('**/api/integrations/logs?*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ items: [] }),
      })
    })

    await page.goto('/backend/integrations/gateway_stripe', { waitUntil: 'domcontentloaded' })

    const secretField = page.locator('[data-crud-field-id="secretKey"]')
    const secretInput = secretField.locator('input')
    await expect(secretInput).toBeVisible()
    await expect(secretInput).toHaveValue('')
    await expect(secretField).toContainText('Configured. Enter a new value to replace it.')
    await expect(page.getByText(MASKED_SECRET_VALUE, { exact: false })).toHaveCount(0)

    await secretField.getByRole('button', { name: 'Show password' }).click()
    await expect(secretInput).toHaveAttribute('type', 'text')
    await expect(secretInput).toHaveValue('')

    const originalSecretInput = await secretInput.elementHandle()
    await page.getByRole('button', { name: 'Save Credentials' }).click()
    await expect.poll(() => submittedBodies.length).toBe(1)
    expect(submittedBodies[0]).toEqual({
      credentials: { publishableKey: 'pk_test_ui' },
      unchangedSecretFields: ['secretKey', 'webhookSecret'],
    })

    try {
      await reloadStarted.promise
      await expect(page.getByRole('button', { name: /saving/i })).toBeDisabled()
      await expect(secretInput).toBeDisabled()
      await expect(page.getByRole('textbox', { name: 'Publishable Key' })).toBeDisabled()
    } finally {
      releaseReload.resolve()
    }

    await originalSecretInput?.waitForElementState('hidden')
    await expect(page.getByRole('button', { name: 'Save Credentials' })).toBeEnabled()
    const reloadedSecretInput = page.locator('[data-crud-field-id="secretKey"] input')
    await expect(reloadedSecretInput).toBeVisible()
    await expect(reloadedSecretInput).toBeEditable()
    await reloadedSecretInput.fill('rotated-secret')
    await page.getByRole('button', { name: 'Save Credentials' }).click()
    await expect.poll(() => submittedBodies.length).toBe(2)
    expect(submittedBodies[1]).toEqual({
      credentials: {
        publishableKey: 'pk_test_ui',
        secretKey: 'rotated-secret',
      },
      unchangedSecretFields: ['webhookSecret'],
    })
  })
})

test.describe('TC-INT-011: manual probes preserve pending credentials and refresh the edit version', () => {
  for (const action of ['state', 'version']) {
    test(`uses the post-probe version for a ${action} edit`, async ({ page }) => {
      await login(page, 'admin')
      const checkedAt = '2026-08-21T12:01:00.000Z'
      const base = '**/api/integrations/gateway_stripe'
      let checked = false
      let delayed = false
      const overlapping = Promise.withResolvers<void>()
      const releaseOverlap = Promise.withResolvers<void>()
      const refreshStarted = Promise.withResolvers<void>()
      const releaseRefresh = Promise.withResolvers<void>()
      await page.route(base, async (route) => {
        if (checked && !delayed) {
          delayed = true
          refreshStarted.resolve()
          await releaseRefresh.promise
          if (action === 'state') return route.fulfill({ status: 503, json: {} })
        } else if (checked && action === 'version') {
          overlapping.resolve()
          await releaseOverlap.promise
        }
        await route.fulfill({
          json: {
            ...integrationDetail,
            integration: {
              ...integrationDetail.integration,
              apiVersions: [{ id: 'v1', status: 'stable' }, { id: 'v2', status: 'stable' }],
            },
            state: { ...integrationDetail.state, updatedAt: checked ? checkedAt : integrationDetail.state.updatedAt },
          },
        })
      })
      await page.route(`${base}/credentials`, (route) => route.fulfill({
        json: { credentials: { publishableKey: 'original' }, updatedAt: integrationDetail.credentialsUpdatedAt },
      }))
      await page.route('**/api/integrations/logs?*', (route) => route.fulfill({ json: { items: [] } }))
      await page.route(`${base}/health`, (route) => {
        checked = true
        return route.fulfill({ json: { status: 'healthy', checkedAt, latencyMs: 20 } })
      })
      await page.route(`${base}/${action}`, (route) => route.fulfill({ json: { ok: true } }))
      await page.route('**/api/data_sync/runs/*', (route) => route.fulfill({ status: 404, json: {} }))
      await page.goto('/backend/integrations/gateway_stripe' + (action === 'version' ? '?runId=probe-refresh' : ''))
      const draft = page.locator('[data-crud-field-id="publishableKey"] input')
      await expect(draft).toHaveValue('original')
      await draft.fill('unsaved')
      const initialActivity = action === 'version' ? page.waitForResponse(base) : null
      await page.getByRole('tab', { name: 'Health', exact: true }).click()
      await initialActivity
      const check = page.getByRole('button', { name: 'Run Check', exact: true })
      const toggle = page.getByRole('switch').first()
      const version = page.getByText('v2', { exact: true })
      await check.click()
      try {
        await refreshStarted.promise
        await expect(toggle).toBeDisabled()
        if (action === 'version') {
          await page.getByRole('button', { name: 'Refresh', exact: true }).last().click()
          await overlapping.promise
          releaseRefresh.resolve()
          await expect(check).toBeEnabled()
          await expect(toggle).toBeDisabled()
          await page.getByRole('tab', { name: 'Version', exact: true }).click()
          await expect(page.locator('[aria-disabled="true"]').filter({ has: version })).toBeVisible()
        }
      } finally {
        releaseRefresh.resolve()
        releaseOverlap.resolve()
      }
      if (action === 'state') {
        await expect(page.getByText('Failed to load integration', { exact: true })).toBeVisible()
        await expect(toggle).toBeDisabled()
        await page.getByRole('button', { name: 'Refresh', exact: true }).first().click()
      }
      await expect(toggle).toBeEnabled()
      const write = page.waitForRequest((request) => request.method() === 'PUT' && request.url().endsWith(`/gateway_stripe/${action}`))
      if (action === 'state') await toggle.click()
      else await version.click()
      expect(await (await write).headerValue('x-om-ext-optimistic-lock-expected-updated-at')).toBe(checkedAt)
      await page.getByRole('tab', { name: 'Credentials', exact: true }).click()
      await expect(draft).toHaveValue('unsaved')
    })
  }
})
