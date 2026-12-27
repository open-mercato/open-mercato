import { randomUUID } from 'node:crypto'
import { expect, test, type Page, type Request } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

/**
 * TC-CHANNEL-TEST-SEND-001 — Test send control on the channel detail page.
 * Source: https://github.com/open-mercato/open-mercato/issues/5649
 *
 * The control calls `POST /channels/{id}/test-send`, which would reach a real
 * provider, so the channel detail, health and test-send responses are stubbed in
 * the browser. Nothing is seeded and nothing is sent.
 *
 * - A provider-native channel may leave the recipient empty: the body omits `to`.
 * - A sent result and a HTTP 200 carrying `status: 'failed'` both surface.
 * - A long provider diagnostic wraps instead of widening a 390px mobile page.
 * - The control is hidden for a channel that is not connected.
 * - The control is hidden from a caller the route would refuse: the default
 *   `employee` role has `connect_user_channel` but not `manage`, so it sees the
 *   control on its own channel only, never on a shared one.
 */

type ChannelOverrides = Record<string, unknown>

const sendButton = 'Send test message'

async function stubChannel(page: Page, channelId: string, overrides: ChannelOverrides = {}) {
  const detailPath = `/api/communication_channels/channels/${channelId}`
  await page.route((url) => url.pathname === detailPath, (route) =>
    route.fulfill({
      status: 200,
      json: {
        id: channelId,
        providerKey: 'discord',
        channelType: 'chat',
        displayName: `TC-CHANNEL-TEST-SEND-001 ${channelId.slice(0, 8)}`,
        externalIdentifier: null,
        credentialsRef: null,
        capabilities: null,
        isActive: true,
        status: 'connected',
        recipientFormat: 'provider-native',
        isPersonal: false,
        organizationId: null,
        createdAt: null,
        updatedAt: null,
        ...overrides,
      },
    }),
  )
  await page.route((url) => url.pathname === `${detailPath}/health`, (route) =>
    route.fulfill({
      status: 200,
      json: {
        channelId,
        providerKey: 'discord',
        channelType: 'chat',
        windowHours: 24,
        totalsLast24h: 0,
        counts: {},
        recentFailures: [],
      },
    }),
  )
}

async function stubTestSend(page: Page, channelId: string, responses: Array<Record<string, unknown>>) {
  const requests: Request[] = []
  const testSendPath = `/api/communication_channels/channels/${channelId}/test-send`
  await page.route((url) => url.pathname === testSendPath, async (route) => {
    requests.push(route.request())
    const next = responses.shift() ?? { status: 'failed', providerError: 'Unexpected extra test send' }
    await route.fulfill({ status: 200, json: next })
  })
  return requests
}

async function openChannel(page: Page, channelId: string) {
  const grantedFeatures = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/auth/admin/nav' && response.request().method() === 'GET',
  )
  await page.goto(`/backend/communication_channels/channels/${channelId}`)
  expect((await grantedFeatures).ok(), 'the caller features load before the control is asserted').toBe(true)
  await expect(page.getByRole('heading', { name: `TC-CHANNEL-TEST-SEND-001 ${channelId.slice(0, 8)}` })).toBeVisible()
}

test.describe('TC-CHANNEL-TEST-SEND-001: Test send on the channel detail page', () => {
  test('sends with and without a recipient and surfaces a provider failure', async ({ page }) => {
    const channelId = randomUUID()
    await login(page, 'admin')
    await stubChannel(page, channelId)
    const requests = await stubTestSend(page, channelId, [
      { status: 'sent', externalMessageId: 'discord-msg-1' },
      { status: 'failed', providerError: 'Missing Access' },
    ])
    await openChannel(page, channelId)

    const control = page.getByTestId('channel-test-send')
    await expect(control.getByLabel('Recipient')).toHaveAttribute('placeholder', 'Optional')

    await control.getByRole('button', { name: sendButton }).click()
    await expect(control.getByRole('status')).toHaveText('Test message sent. (discord-msg-1)')
    expect(requests).toHaveLength(1)
    expect(requests[0].method()).toBe('POST')
    expect(requests[0].postDataJSON(), 'an empty recipient omits `to`').toEqual({})

    await control.getByLabel('Recipient').fill('123456789012345678')
    await control.getByRole('button', { name: sendButton }).click()
    await expect(control.getByRole('alert')).toHaveText('Test message failed: Missing Access')
    await expect(control.getByRole('status')).toHaveCount(0)
    expect(requests).toHaveLength(2)
    expect(requests[1].postDataJSON()).toEqual({ to: '123456789012345678' })
  })

  test('wraps a long provider diagnostic on a 390px mobile viewport', async ({ page }) => {
    const channelId = randomUUID()
    const longDiagnostic = `Request to https://discord.com/api/v10/channels/123456789012345678/messages failed: ${'x'.repeat(600)}`
    await page.setViewportSize({ width: 390, height: 844 })
    await login(page, 'admin')
    await stubChannel(page, channelId)
    await stubTestSend(page, channelId, [{ status: 'failed', providerError: longDiagnostic }])
    await openChannel(page, channelId)

    const control = page.getByTestId('channel-test-send')
    await control.getByRole('button', { name: sendButton }).click()
    await expect(control.getByRole('alert')).toHaveText(`Test message failed: ${longDiagnostic}`)

    const widths = await page.evaluate(() => ({
      viewport: window.innerWidth,
      document: document.documentElement.scrollWidth,
    }))
    expect(widths.document, 'the diagnostic wraps instead of scrolling the page sideways').toBeLessThanOrEqual(widths.viewport)
  })

  test('hides the control for a channel that is not connected', async ({ page }) => {
    const channelId = randomUUID()
    await login(page, 'admin')
    await stubChannel(page, channelId, { status: 'error' })
    await openChannel(page, channelId)
    await expect(page.getByTestId('channel-test-send')).toHaveCount(0)
  })

  test('shows an employee the control on their own channel only', async ({ page }) => {
    const sharedChannelId = randomUUID()
    const personalChannelId = randomUUID()
    await login(page, 'employee')
    await stubChannel(page, sharedChannelId, { isPersonal: false })
    await stubChannel(page, personalChannelId, { isPersonal: true })

    await openChannel(page, sharedChannelId)
    await expect(page.getByTestId('channel-test-send'), 'a shared channel needs `manage`').toHaveCount(0)

    await openChannel(page, personalChannelId)
    await expect(page.getByRole('button', { name: sendButton })).toBeVisible()
  })
})
