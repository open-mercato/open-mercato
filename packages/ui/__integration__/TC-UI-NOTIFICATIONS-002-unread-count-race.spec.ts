import { fileURLToPath } from 'node:url'
import { expect, test, type Page } from '@playwright/test'
import esbuild from 'esbuild'
import type { NotificationDto } from '@open-mercato/shared/modules/notifications/types'
import { APP_EVENT_DOM_NAME, BRIDGE_RECONNECTED_EVENT_ID } from '../src/backend/injection/useAppEvent'

const origin = 'http://notification-bell.test'

function makeNotification(id: string, title: string): NotificationDto {
  return {
    id,
    title,
    type: 'example.countRace',
    severity: 'info',
    status: 'unread',
    actions: [],
    createdAt: '2026-01-01T00:00:00.000Z',
  }
}

function pauseResponse() {
  let release!: () => void
  const released = new Promise<void>((resolve) => { release = resolve })
  return { release, released }
}

async function dispatchBridgeEvent(page: Page, id: string, payload?: object) {
  await page.evaluate(({ name, detail }) => {
    window.dispatchEvent(new CustomEvent(name, { detail }))
  }, { name: APP_EVENT_DOM_NAME, detail: { id, payload } })
}

test.describe('TC-UI-NOTIFICATIONS-002: unread badge across an overlapping SSE delivery', () => {
  let script: string

  test.beforeAll(async () => {
    const bundle = await esbuild.build({
      entryPoints: [fileURLToPath(new URL('./support/notificationBellHarnessEntry.tsx', import.meta.url))],
      alias: {
        '@open-mercato/shared': fileURLToPath(new URL('../../shared/src', import.meta.url)),
        '@open-mercato/ui': fileURLToPath(new URL('../src', import.meta.url)),
        '@open-mercato/telemetry/browser': fileURLToPath(new URL('../../telemetry/src/browser/index.ts', import.meta.url)),
      },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      jsx: 'automatic',
      define: { 'process.env': '{}', 'process.env.NODE_ENV': '"production"' },
    })
    script = bundle.outputFiles[0].text
  })

  for (const listStatus of [200, 503]) {
    test(`shows one unread increment with a list response of ${listStatus} and a fresh count`, async ({ page }) => {
      const original = makeNotification('initial', 'Original notification')
      const live = makeNotification('live', 'Delivered over SSE')
      const initialCount = pauseResponse()
      const confirmation = pauseResponse()
      const pageErrors: string[] = []
      let listRequests = 0
      let countRequests = 0
      page.on('pageerror', (error) => { pageErrors.push(error.message) })

      await page.route(`${origin}/**`, async (route) => {
        const { pathname } = new URL(route.request().url())
        if (pathname === '/') {
          await route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="en"><title>Notification bell QA</title><div id="app"></div></html>' })
          return
        }
        if (pathname === '/api/notifications') {
          listRequests += 1
          const status = listRequests === 2 ? listStatus : 200
          const items = listRequests <= 2 ? [original] : [{ ...live, status: 'read' }, original]
          await route.fulfill({ status, json: status === 200 ? { items } : { error: 'List unavailable' } })
          return
        }
        if (pathname === '/api/notifications/unread-count') {
          const requestNumber = ++countRequests
          if (requestNumber === 2) await initialCount.released
          if (requestNumber === 3) await confirmation.released
          await route.fulfill({ json: { unreadCount: requestNumber === 2 || requestNumber === 3 ? 2 : 1 } })
          return
        }
        await route.fulfill({ status: 404 })
      })

      try {
        await page.goto(origin)
        await page.addScriptTag({ content: script })
        expect(pageErrors).toEqual([])
        await expect(page.getByRole('button', { name: '1 unread notifications', exact: true })).toBeVisible()

        const listResponse = page.waitForResponse((response) =>
          new URL(response.url()).pathname === '/api/notifications',
        )
        await dispatchBridgeEvent(page, BRIDGE_RECONNECTED_EVENT_ID)
        expect((await listResponse).status()).toBe(listStatus)
        await expect.poll(() => countRequests).toBe(2)
        await dispatchBridgeEvent(page, 'notifications.notification.created', { notification: live })

        const bell = page.getByRole('button', { name: '2 unread notifications', exact: true })
        await expect(bell).toBeVisible()
        initialCount.release()
        await expect.poll(() => countRequests).toBe(3)
        await expect(bell).toBeVisible()
        expect(listRequests).toBe(2)
        confirmation.release()

        await bell.click()
        const panel = page.getByRole('dialog', { name: 'Notifications' })
        await expect(panel.getByText(live.title, { exact: true })).toHaveCount(1)
        await expect(panel.getByText(original.title, { exact: true })).toHaveCount(1)
        await test.info().attach('notification-panel', { body: await page.screenshot(), contentType: 'image/png' })

        await dispatchBridgeEvent(page, BRIDGE_RECONNECTED_EVENT_ID)
        await expect(page.locator('#app')).toHaveAttribute('data-count-history', '1,2,1')
        expect(listRequests).toBe(3)
        expect(countRequests).toBe(4)
        expect(pageErrors).toEqual([])
      } finally {
        initialCount.release()
        confirmation.release()
      }
    })
  }
})
