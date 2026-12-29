import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { expect, test, type Browser, type Page } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  isolatedAppInstanceUnavailableReason,
  startIsolatedAppInstance,
  type IsolatedAppInstance,
} from '@open-mercato/core/helpers/integration/appInstance'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { outboundMessageSchema } from '@open-mercato/guided-tours/protocol'
import { instanceApiRequest } from './helpers/standaloneToggle'

/**
 * TC-GUIDED-TOURS-EMBED-001: embedded guided tour mode driven from a cross-origin host page.
 * Source spec: .ai/specs/2026-12-10-guided-tours-module.md (Integration test coverage, acceptance 1-7 and 9).
 *
 * Environment: starts a dedicated isolated app instance in the ephemeral integration runtime
 * (skipped only outside ephemeral) with:
 *   GUIDED_TOUR_ENABLED=true
 *   GUIDED_TOUR_EMBEDDED_ENABLED=true
 *   GUIDED_TOUR_ALLOWED_ORIGINS=<origin of the allowlisted host server>
 *   GUIDED_TOUR_ANCHOR_TIMEOUT_MS=1000
 * fixtures/host.html is served by two real HTTP servers on 127.0.0.1 with free ports: one allowlisted
 * host and one foreign host. A page fulfilled through page.route has no network address, so Chromium's
 * Local Network Access checks treat it as public and refuse to let it frame the loopback app.
 */

const HOST_PATH = '/guided-tour-host'
const HOST_HTML = fs.readFileSync(fileURLToPath(new URL('./fixtures/host.html', import.meta.url)), 'utf8')
const HANDSHAKE_TIMEOUT_MS = 20_000
const REPLY_TIMEOUT_MS = 10_000
const PEOPLE_PATH = '/backend/customers/people'
const ROW_ANCHOR = 'customers.people.row'
const CREATE_ANCHOR = 'customers.people.create-button'
const ZERO_UUID = '00000000-0000-4000-8000-000000000000'
const unavailableReason = isolatedAppInstanceUnavailableReason()

type HostMessage = { origin: string; data: Record<string, unknown> }
type ReplyData = { type?: string; replyTo?: string; payload?: Record<string, unknown> } | null

type TourHostWindow = Window & {
  __tourHost: {
    appOrigin: string
    send: (type: string, payload?: Record<string, unknown>, id?: string) => string
    count: () => number
    all: () => HostMessage[]
    reload: () => void
    waitFor: (type: string, fromIndex: number, timeoutMs: number, replyTo?: string) => Promise<ReplyData>
    handshake: (fromIndex: number, timeoutMs: number) => Promise<ReplyData>
  }
}

type EmbeddedConfig = {
  enabled: boolean
  embedded: { enabled: boolean; allowedOrigins: string[]; navAllowlist: string[] }
  anchorTimeoutMs: number
}

function renderHostHtml(appUrl: string): string {
  const parsed = new URL(appUrl)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('[internal] The embedded host fixture only frames http(s) app URLs')
  }
  return HOST_HTML.replace('"__APP_URL__"', () => JSON.stringify(parsed.toString()))
}

type HostServer = { origin: string; close: () => Promise<void> }

async function startHostServer(appOrigin: () => string): Promise<HostServer> {
  const resolveTarget = (rawUrl: string | undefined): string | null => {
    try {
      const requestUrl = new URL(rawUrl ?? '/', 'http://127.0.0.1')
      const target = requestUrl.searchParams.get('app')
      if (requestUrl.pathname !== HOST_PATH || !target) return null
      return new URL(target).origin === appOrigin() ? target : null
    } catch {
      return null
    }
  }
  const server = http.createServer((req, res) => {
    const target = req.method === 'GET' ? resolveTarget(req.url) : null
    if (!target) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('not found')
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(renderHostHtml(target))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const { port } = server.address() as AddressInfo
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    }),
  }
}

async function openHost(page: Page, hostOrigin: string, appUrl: string): Promise<void> {
  await page.goto(`${hostOrigin}${HOST_PATH}?app=${encodeURIComponent(appUrl)}`)
}

function count(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as TourHostWindow).__tourHost.count())
}

function handshake(page: Page, fromIndex = 0): Promise<ReplyData> {
  return page.evaluate(
    ([from, timeout]) => (window as unknown as TourHostWindow).__tourHost.handshake(from, timeout),
    [fromIndex, HANDSHAKE_TIMEOUT_MS] as const,
  )
}

function send(page: Page, type: string, payload: Record<string, unknown> = {}): Promise<string> {
  return page.evaluate(
    ([messageType, messagePayload]) =>
      (window as unknown as TourHostWindow).__tourHost.send(messageType as string, messagePayload as Record<string, unknown>),
    [type, payload] as const,
  )
}

function waitFor(page: Page, type: string, fromIndex: number, replyTo?: string, timeoutMs = REPLY_TIMEOUT_MS): Promise<ReplyData> {
  return page.evaluate(
    ([messageType, from, timeout, reply]) =>
      (window as unknown as TourHostWindow).__tourHost.waitFor(
        messageType as string,
        from as number,
        timeout as number,
        (reply as string | null) ?? undefined,
      ),
    [type, fromIndex, timeoutMs, replyTo ?? null] as const,
  )
}

function allMessages(page: Page): Promise<HostMessage[]> {
  return page.evaluate(() => (window as unknown as TourHostWindow).__tourHost.all())
}

async function withIsolatedPage<T>(
  browser: Browser,
  baseUrl: string,
  run: (page: Page) => Promise<T>,
): Promise<T> {
  const context = await browser.newContext({ baseURL: baseUrl })
  try {
    const page = await context.newPage()
    await login(page, 'admin')
    return await run(page)
  } finally {
    await context.close()
  }
}

test.describe('TC-GUIDED-TOURS-EMBED-001: embedded guided tour host protocol', () => {
  test.skip(unavailableReason !== null, `Dedicated app instance ${unavailableReason}`)

  let instance: IsolatedAppInstance | null = null
  let allowedHost: HostServer | null = null
  let foreignHost: HostServer | null = null
  let appUrl = ''
  let hostOrigin = ''
  let foreignOrigin = ''
  let config: EmbeddedConfig | null = null

  test.beforeAll(async ({ request }) => {
    test.setTimeout(240_000)
    const appOrigin = () => new URL(appUrl).origin
    allowedHost = await startHostServer(appOrigin)
    foreignHost = await startHostServer(appOrigin)
    hostOrigin = allowedHost.origin
    foreignOrigin = foreignHost.origin
    const startedAt = Date.now()
    instance = await startIsolatedAppInstance({
      env: {
        GUIDED_TOUR_ENABLED: 'true',
        GUIDED_TOUR_EMBEDDED_ENABLED: 'true',
        GUIDED_TOUR_ALLOWED_ORIGINS: hostOrigin,
        GUIDED_TOUR_ANCHOR_TIMEOUT_MS: '1000',
      },
    })
    console.log(`[TC-GUIDED-TOURS-EMBED-001] isolated instance ready in ${Date.now() - startedAt}ms at ${instance.baseUrl}`)
    appUrl = instance.baseUrl
    const token = await getAuthToken(request, 'admin')
    const response = await instanceApiRequest(request, 'GET', '/api/guided_tours/config', {
      token,
      baseUrl: instance.baseUrl,
    })
    expect(response.ok(), 'GET /api/guided_tours/config should succeed on isolated instance').toBe(true)
    config = await readJsonSafe<EmbeddedConfig>(response)
    expect(config?.embedded.enabled, 'Isolated instance should have embedded guided tours enabled').toBe(true)
    expect(config?.embedded.allowedOrigins, 'Isolated instance should allowlist the host server origin').toEqual([hostOrigin])
  })

  test.afterAll(async () => {
    try {
      await instance?.stop()
    } finally {
      await Promise.all([allowedHost?.close(), foreignHost?.close()])
    }
  })

  test.beforeEach(({}, testInfo) => {
    testInfo.setTimeout(90_000)
  })

  test('handshake yields a valid tour.ready and every outbound message matches the strict schema', async ({ browser }) => {
    await withIsolatedPage(browser, appUrl, async (page) => {
      await openHost(page, hostOrigin, `${appUrl}${PEOPLE_PATH}`)
      const ready = await handshake(page)
      expect(ready?.type).toBe('tour.ready')
      const payload = ready?.payload as { route: string; anchors: string[]; moduleVersion: string }
      expect(payload.route).toBe(PEOPLE_PATH)
      expect(payload.anchors).toEqual(expect.arrayContaining([ROW_ANCHOR, CREATE_ANCHOR]))

      const pingId = await send(page, 'tour.ping')
      expect((await waitFor(page, 'tour.pong', 0, pingId))?.type).toBe('tour.pong')

      const messages = await allMessages(page)
      expect(messages.length).toBeGreaterThan(0)
      for (const message of messages) {
        expect(message.origin).toBe(new URL(appUrl).origin)
        const parsed = outboundMessageSchema.safeParse(message.data)
        expect(parsed.success, JSON.stringify(message.data)).toBe(true)
        expect(JSON.stringify(message.data)).not.toMatch(/@|\?|#/)
      }
    })
  })

  test('a non-allowlisted origin cannot frame the app', async ({ browser }) => {
    await withIsolatedPage(browser, appUrl, async (page) => {
      const pageResponse = await page.request.get(PEOPLE_PATH, { maxRedirects: 0 })
      const frameAncestors = (pageResponse.headers()['content-security-policy'] ?? '')
        .split(';')
        .map((directive) => directive.trim())
        .find((directive) => directive.startsWith('frame-ancestors'))
      expect(frameAncestors?.split(/\s+/)).toEqual(['frame-ancestors', "'self'", hostOrigin])

      await openHost(page, foreignOrigin, `${appUrl}${PEOPLE_PATH}`)
      const childFrameUrl = () => page.frames().find((frame) => frame !== page.mainFrame())?.url() ?? ''
      await expect.poll(childFrameUrl, { timeout: 15_000 }).not.toMatch(/^(about:blank)?$/)
      expect(new URL(childFrameUrl()).origin, 'The app must refuse to be framed by a non-allowlisted origin').not.toBe(
        new URL(appUrl).origin,
      )
      await expect(page.frameLocator('iframe').locator(`[data-tour="${CREATE_ANCHOR}"]`)).toHaveCount(0)
    })
  })

  test('highlight with params selects the matching row and reports tour.highlighted', async ({ browser, request }) => {
    await withIsolatedPage(browser, appUrl, async (page) => {
      const stamp = `${Date.now()}`
      const lastName = `GtEmbed${stamp}`
      let token: string | null = null
      const personIds: string[] = []
      try {
        token = await getAuthToken(request, 'admin')
        personIds.push(
          await createPersonFixture(request, token, { firstName: 'Alpha', lastName, displayName: `Alpha ${lastName}` }),
          await createPersonFixture(request, token, { firstName: 'Beta', lastName, displayName: `Beta ${lastName}` }),
        )
        await openHost(page, hostOrigin, `${appUrl}${PEOPLE_PATH}?search=${encodeURIComponent(lastName)}`)
        expect((await handshake(page))?.type).toBe('tour.ready')
        const from = await count(page)
        const target = personIds[1]
        const id = await send(page, 'tour.highlight', {
          anchor: ROW_ANCHOR,
          params: { id: target },
          title: 'Open this person',
          body: 'Second fixture person',
          block: 'none',
        })
        const highlighted = await waitFor(page, 'tour.highlighted', from, id)
        expect(highlighted?.payload).toEqual({ anchor: ROW_ANCHOR, params: { id: target } })

        const frame = page.frameLocator('iframe')
        const host = frame.locator('[data-slot="guided-tour-host"]')
        await expect(host).toHaveAttribute('data-anchor', ROW_ANCHOR)
        const rowBox = await frame.locator(`[data-tour="${ROW_ANCHOR}"]`).filter({ hasText: `Beta ${lastName}` }).boundingBox()
        const ringBox = await frame.locator('[data-slot="guided-tour-ring"]').boundingBox()
        expect(rowBox).not.toBeNull()
        expect(ringBox).not.toBeNull()
        expect(Math.abs((ringBox?.y ?? 0) - (rowBox?.y ?? 0))).toBeLessThan(24)
      } finally {
        for (const personId of personIds) await deleteEntityIfExists(request, token, '/api/customers/people', personId)
      }
    })
  })

  test('clicking the highlighted row with advanceOn click reports tour.anchorClicked', async ({ browser, request }) => {
    await withIsolatedPage(browser, appUrl, async (page) => {
      const lastName = `GtClick${Date.now()}`
      let token: string | null = null
      let personId: string | null = null
      try {
        token = await getAuthToken(request, 'admin')
        personId = await createPersonFixture(request, token, { firstName: 'Click', lastName, displayName: `Click ${lastName}` })
        await openHost(page, hostOrigin, `${appUrl}${PEOPLE_PATH}?search=${encodeURIComponent(lastName)}`)
        expect((await handshake(page))?.type).toBe('tour.ready')
        const from = await count(page)
        const id = await send(page, 'tour.highlight', { anchor: ROW_ANCHOR, params: { id: personId }, advanceOn: 'click' })
        expect((await waitFor(page, 'tour.highlighted', from, id))?.type).toBe('tour.highlighted')
        await page.frameLocator('iframe').locator(`[data-tour="${ROW_ANCHOR}"]`).first().click()
        const clicked = await waitFor(page, 'tour.anchorClicked', from)
        expect(clicked?.payload).toEqual({ anchor: ROW_ANCHOR, params: { id: personId } })
      } finally {
        await deleteEntityIfExists(request, token, '/api/customers/people', personId)
      }
    })
  })

  test('navigation outside the allowlist is rejected with route_not_allowed', async ({ browser }) => {
    await withIsolatedPage(browser, appUrl, async (page) => {
      await openHost(page, hostOrigin, `${appUrl}${PEOPLE_PATH}`)
      expect((await handshake(page))?.type).toBe('tour.ready')
      const from = await count(page)
      const id = await send(page, 'tour.navigate', { route: '/backend/guided-tours-not-allowlisted' })
      const error = await waitFor(page, 'tour.error', from, id)
      expect(error?.payload).toMatchObject({ code: 'route_not_allowed' })
      const frameUrl = page.frames().find((frame) => frame !== page.mainFrame())?.url() ?? ''
      expect(new URL(frameUrl).pathname).toBe(PEOPLE_PATH)
    })
  })

  test('unregistered anchors yield unknown_anchor and absent elements yield tour.anchorMissing', async ({ browser }) => {
    await withIsolatedPage(browser, appUrl, async (page) => {
      await openHost(page, hostOrigin, `${appUrl}${PEOPLE_PATH}`)
      expect((await handshake(page))?.type).toBe('tour.ready')
      const from = await count(page)

      const unknownId = await send(page, 'tour.highlight', { anchor: 'customers.people.not-registered' })
      const unknown = await waitFor(page, 'tour.error', from, unknownId)
      expect(unknown?.payload).toMatchObject({ code: 'unknown_anchor' })

      const missingId = await send(page, 'tour.highlight', { anchor: ROW_ANCHOR, params: { id: ZERO_UUID } })
      const timeoutMs = (config?.anchorTimeoutMs ?? 5000) + REPLY_TIMEOUT_MS
      const missing = await waitFor(page, 'tour.anchorMissing', from, missingId, timeoutMs)
      expect(missing?.payload).toMatchObject({ anchor: ROW_ANCHOR, route: PEOPLE_PATH })
    })
  })

  test('reloading the iframe lets the host handshake again', async ({ browser }) => {
    await withIsolatedPage(browser, appUrl, async (page) => {
      await openHost(page, hostOrigin, `${appUrl}${PEOPLE_PATH}`)
      expect((await handshake(page))?.type).toBe('tour.ready')
      const from = await count(page)
      await page.evaluate(() => (window as unknown as TourHostWindow).__tourHost.reload())
      const again = await handshake(page, from)
      expect(again?.type).toBe('tour.ready')
    })
  })

  test('dark mode and reduced motion still highlight, and Escape dismisses with tour.dismissed', async ({ browser }) => {
    await withIsolatedPage(browser, appUrl, async (page) => {
      await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
      await openHost(page, hostOrigin, `${appUrl}${PEOPLE_PATH}`)
      expect((await handshake(page))?.type).toBe('tour.ready')
      const from = await count(page)
      const id = await send(page, 'tour.highlight', {
        anchor: CREATE_ANCHOR,
        title: 'Create a person',
        body: 'Use this button to add a person.',
      })
      expect((await waitFor(page, 'tour.highlighted', from, id))?.payload).toMatchObject({ anchor: CREATE_ANCHOR })
      const frame = page.frameLocator('iframe')
      await expect(frame.locator('[data-slot="guided-tour-host"]')).toHaveAttribute('data-anchor', CREATE_ANCHOR)
      await expect(frame.getByRole('dialog')).toBeVisible()
      await frame.getByRole('dialog').press('Escape')
      const dismissed = await waitFor(page, 'tour.dismissed', from)
      expect(dismissed?.payload).toEqual({ anchor: CREATE_ANCHOR })
      await expect(frame.locator('[data-slot="guided-tour-host"]')).toHaveCount(0)
    })
  })

  test('tour.clear removes the highlight and reports tour.cleared', async ({ browser }) => {
    await withIsolatedPage(browser, appUrl, async (page) => {
      await openHost(page, hostOrigin, `${appUrl}${PEOPLE_PATH}`)
      expect((await handshake(page))?.type).toBe('tour.ready')
      const from = await count(page)
      const highlightId = await send(page, 'tour.highlight', { anchor: CREATE_ANCHOR })
      expect((await waitFor(page, 'tour.highlighted', from, highlightId))?.type).toBe('tour.highlighted')
      const clearId = await send(page, 'tour.clear')
      expect((await waitFor(page, 'tour.cleared', from, clearId))?.type).toBe('tour.cleared')
      await expect(page.frameLocator('iframe').locator('[data-slot="guided-tour-host"]')).toHaveCount(0)
    })
  })
})

