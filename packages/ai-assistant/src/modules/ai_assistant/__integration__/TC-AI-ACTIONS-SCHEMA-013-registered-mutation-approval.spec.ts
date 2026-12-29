import { expect, test as base, type Page } from '@playwright/test'
import {
  createRegisteredMutationFixture,
  loadRegisteredMutationRuntime,
} from './helpers/registeredMutationFixtures'
import { openPlaygroundApproval } from './helpers/playgroundApproval'

export const integrationMeta = { dependsOnModules: ['catalog'] }

type Runtime = Awaited<ReturnType<typeof loadRegisteredMutationRuntime>>
type Fixture = Awaited<ReturnType<typeof createRegisteredMutationFixture>>

const test = base.extend<object, { runtime: Runtime }>({
  runtime: [async ({}, use) => {
    await use(await loadRegisteredMutationRuntime())
  }, { scope: 'worker', timeout: 60_000 }],
})

function actionPath(id: string, operation: 'confirm' | 'cancel') {
  return `/api/ai_assistant/ai/actions/${id}/${operation}`
}

async function openPreview(page: Page, fixture: Fixture, id: string, runtime: Runtime, baseURL: string, locale: 'en' | 'pl') {
  const confirmPath = actionPath(id, 'confirm')
  await page.context().addCookies([
    { name: 'auth_token', value: fixture.token, url: baseURL, sameSite: 'Lax' },
    { name: 'om_selected_tenant', value: fixture.scope.tenantId, url: baseURL, sameSite: 'Lax' },
    { name: 'om_selected_org', value: fixture.scope.organizationId, url: baseURL, sameSite: 'Lax' },
    { name: 'locale', value: locale, url: baseURL },
    { name: 'om_demo_notice_ack', value: 'ack', url: baseURL },
    { name: 'om_cookie_notice_ack', value: 'ack', url: baseURL },
    { name: 'om_feedback_suppress', value: '1', url: baseURL },
  ])
  await page.route('**/api/ai_assistant/ai/agents', (route) =>
    route.fulfill({ json: { agents: [fixture.agent], total: 1 } }))

  await page.route(`**${confirmPath}`, async (route) => {
    const browserRequest = route.request()
    const headers = await browserRequest.allHeaders()
    const request = new runtime.NextRequest(browserRequest.url(), {
      method: browserRequest.method(),
      headers,
      body: browserRequest.postData(),
    })
    const response = await runtime.confirm(request, { params: Promise.resolve({ id }) })
    await route.fulfill({
      status: response.status,
      contentType: response.headers.get('content-type') ?? 'application/json',
      body: await response.text(),
    })
  })

  await openPlaygroundApproval(page, { id, agentId: fixture.agent.id, toolName: fixture.agent.id })
  const card = page.locator('[data-ai-mutation-preview]')
  await expect(card.getByText(fixture.expected.title, { exact: true })).toBeVisible()
  return card
}

function waitForAction(page: Page, id: string, operation: 'confirm' | 'cancel') {
  return page.waitForResponse((response) =>
    response.request().method() === 'POST' && new URL(response.url()).pathname === actionPath(id, operation))
}

test('TC-AI-ACTIONS-SCHEMA-013: a registered schema produces the approved preview and exactly one write', async ({ page, request, runtime, baseURL }) => {
  if (!baseURL) throw new Error('[internal] Browser integration needs a base URL')
  const fixture = await createRegisteredMutationFixture(request, runtime)
  try {
    const original = await fixture.product()
    const id = await fixture.propose()
    const pending = await fixture.readAction(id)
    expect(fixture.previews).toEqual([fixture.expected])
    expect(pending).toMatchObject({
      status: 'pending',
      normalizedInput: fixture.submitted,
      attachmentIds: fixture.expected.attachmentIds,
      fieldDiff: [expect.objectContaining({ field: 'title', before: original.title, after: fixture.expected.title })],
    })
    expect(pending.idempotencyKey).toBeTruthy()

    const card = await openPreview(page, fixture, id, runtime, baseURL, 'en')
    const confirmation = waitForAction(page, id, 'confirm')
    await card.getByRole('button', { name: 'Confirm', exact: true }).click()
    const response = await confirmation
    expect(response.status()).toBe(200)
    const result = await response.json()
    expect(result).toMatchObject({ ok: true, mutationResult: { recordId: original.id } })
    expect(fixture.writes).toEqual([fixture.expected])
    await expect(page.locator('[data-ai-mutation-result="success"]')).toBeVisible()

    const applied = await fixture.product()
    expect(applied.title).toBe(fixture.expected.title)
    expect(applied.version).not.toBe(original.version)
    expect(applied.unaffected).toEqual(original.unaffected)
    const replay = await page.evaluate(async (path) => {
      const results = await Promise.all([fetch(path, { method: 'POST' }), fetch(path, { method: 'POST' })])
      return Promise.all(results.map(async (response) => ({ status: response.status, body: await response.json() })))
    }, actionPath(id, 'confirm'))
    expect(replay).toEqual([
      { status: 200, body: result },
      { status: 200, body: result },
    ])
    expect(fixture.writes).toEqual([fixture.expected])
    expect(await fixture.product()).toEqual(applied)
    expect(await fixture.readAction(id)).toEqual({ ...pending, status: 'confirmed' })
  } finally {
    await fixture.dispose()
  }
})

const refusals = [
  { scenario: 'schema drift', code: 'schema_drift', status: 412, locale: 'pl' },
  { scenario: 'an independent edit', code: 'stale_version', status: 412, locale: 'en' },
  { scenario: 'an out-of-scope attachment', code: 'attachment_cross_tenant', status: 403, locale: 'en' },
] as const

for (const { scenario, code, status, locale } of refusals) {
  test(`TC-AI-ACTIONS-SCHEMA-013: ${scenario} refuses to write`, async ({ page, request, runtime, baseURL }, testInfo) => {
    if (!baseURL) throw new Error('[internal] Browser integration needs a base URL')
    const fixture = await createRegisteredMutationFixture(request, runtime)
    try {
      const id = await fixture.propose()
      const pending = await fixture.readAction(id)
      if (code === 'schema_drift') {
        fixture.changeSchema()
        await page.setViewportSize({ width: 390, height: 844 })
      }
      if (code === 'stale_version') {
        const version = (await fixture.product()).version
        await fixture.editProductAsAnotherActor()
        expect((await fixture.product()).version).not.toBe(version)
      }
      if (code === 'attachment_cross_tenant') fixture.changeAttachmentScope()
      const before = await fixture.product()
      const card = await openPreview(page, fixture, id, runtime, baseURL, locale)
      const confirmation = waitForAction(page, id, 'confirm')
      await card.getByRole('button', { name: locale === 'pl' ? 'Potwierdź' : 'Confirm', exact: true }).click()
      const response = await confirmation
      expect(response.status()).toBe(status)
      expect(await response.json()).toMatchObject({ code })
      expect(fixture.writes).toEqual([])
      expect(await fixture.product()).toEqual(before)
      expect(await fixture.readAction(id)).toEqual(pending)

      const alert = card.locator(`[data-ai-confirmation-error="${code}"]`)
      await expect(alert).toBeVisible()
      if (locale === 'pl') {
        await expect(alert).toContainText('Zmienił się schemat')
        await expect(alert).toContainText('Anuluj tę propozycję')
        const cancel = card.getByRole('button', { name: 'Anuluj', exact: true })
        await cancel.scrollIntoViewIfNeeded()
        await expect(cancel).toBeInViewport()
        const screenshot = testInfo.outputPath('polish-narrow-screen-recovery.png')
        await card.screenshot({ path: screenshot })
        await testInfo.attach('Polish narrow-screen recovery', { path: screenshot, contentType: 'image/png' })
        const cancellation = waitForAction(page, id, 'cancel')
        await cancel.click()
        expect((await cancellation).status()).toBe(200)
        await expect(page.locator('[data-ai-mutation-result="cancelled"]')).toBeVisible()
        expect(await fixture.readAction(id)).toEqual({ ...pending, status: 'cancelled' })
        expect(await fixture.product()).toEqual(before)
        expect(fixture.writes).toEqual([])
      }
    } finally {
      await fixture.dispose()
    }
  })
}
