import { expect, test, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { readJsonSafe } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
import {
  QUEUE_STATUS_TEST_QUEUE,
  cleanupTestJobs,
  openTestQueue,
  uniqueMarker,
} from './helpers/queueStatusFixtures'

const pendingJobDelayMs = 600_000

type Snapshot = {
  generatedAt: string
  canInspectPayloads: boolean
  queues: Array<{
    queue: string
    strategy: 'local' | 'async'
    counts: Record<string, number>
    error?: string
    failedJobs?: Array<Record<string, unknown>>
    inFlight?: Array<Record<string, unknown>>
    agedWaiting?: Array<{ id: string; type?: string; state: string }>
    agedDelayed?: Array<{ id: string; type?: string; state: string }>
  }>
}

/**
 * TC-CONF-010: Queue status snapshot (Tier 1) — GET /api/configs/queues-status
 * Source: issue #3105
 *
 * Covers the dispatcher feature gate, payload-freeness of the broadly granted response, the
 * payload-free job-type filter and the unknown-queue / invalid-query contracts. The job is created
 * through the real enqueue path of whichever strategy the harness runs (local or BullMQ).
 */
test.describe('TC-CONF-010: Queue status snapshot (Tier 1)', () => {
  test('requires configs.queues_status.view and never exposes a job payload', async ({ request }) => {
    const queue = openTestQueue()
    const secret = uniqueMarker('payload-secret')
    const jobType = uniqueMarker('qs-type')
    const tenantId = '00000000-0000-4000-8000-0000000000a1'
    try {
      await queue.enqueue({ tenantId, jobType, note: secret }, { delayMs: pendingJobDelayMs })

      const anonymous = await request.fetch('/api/configs/queues-status', { method: 'GET' })
      expect([401, 403], 'anonymous callers must be rejected').toContain(anonymous.status())

      const employeeToken = await getAuthToken(request, 'employee')
      const denied = await apiRequest(request, 'GET', '/api/configs/queues-status', { token: employeeToken })
      expect(denied.status(), 'a role without configs.queues_status.view is denied').toBe(403)

      const adminToken = await getAuthToken(request, 'admin')
      const response = await apiRequest(request, 'GET', `/api/configs/queues-status?queue=${QUEUE_STATUS_TEST_QUEUE}`, {
        token: adminToken,
      })
      expect(response.status()).toBe(200)
      const body = (await readJsonSafe<Snapshot>(response)) as Snapshot
      expect(body.canInspectPayloads, 'admin does not hold the Tier 2 feature').toBe(false)

      const entry = body.queues.find((candidate) => candidate.queue === QUEUE_STATUS_TEST_QUEUE)
      expect(entry, 'the registered queue is listed').toBeDefined()
      expect(entry?.error).toBeUndefined()
      expect(entry!.counts.waiting + (entry!.counts.delayed ?? 0)).toBeGreaterThanOrEqual(1)

      const serialized = JSON.stringify(body)
      expect(serialized, 'the payload must never be part of the Tier 1 response').not.toContain(secret)
      expect(serialized).not.toContain('"payload"')
      expect(serialized).not.toContain('"failedReason"')
    } finally {
      await cleanupTestJobs(queue, [tenantId])
    }
  })

  test('filters the bounded summaries by the payload-free job type', async ({ request }) => {
    const queue = openTestQueue()
    const matchingType = uniqueMarker('qs-match')
    const otherType = uniqueMarker('qs-other')
    const tenantId = '00000000-0000-4000-8000-0000000000a2'
    try {
      const matchingId = await queue.enqueue({ tenantId, jobType: matchingType }, { delayMs: pendingJobDelayMs })
      await queue.enqueue({ tenantId, jobType: otherType }, { delayMs: pendingJobDelayMs })

      const adminToken = await getAuthToken(request, 'admin')
      const response = await apiRequest(
        request,
        'GET',
        `/api/configs/queues-status?queue=${QUEUE_STATUS_TEST_QUEUE}&type=${encodeURIComponent(matchingType)}`,
        { token: adminToken },
      )
      expect(response.status()).toBe(200)
      const body = (await readJsonSafe<Snapshot>(response)) as Snapshot
      const entry = body.queues.find((candidate) => candidate.queue === QUEUE_STATUS_TEST_QUEUE)

      const waiting = entry?.agedWaiting ?? []
      const delayed = entry?.agedDelayed ?? []
      const queued = [...waiting, ...delayed]
      expect(queued.map((job) => job.id)).toContain(matchingId)
      expect(queued.every((job) => job.type === matchingType), 'only the requested type is listed').toBe(true)
      expect(waiting.every((job) => job.state === 'waiting'), 'agedWaiting contains only waiting jobs').toBe(true)
      expect(delayed.every((job) => job.state === 'delayed'), 'agedDelayed contains only delayed jobs').toBe(true)
      // A pending job is listed once across waiting and delayed, even on a strategy that cannot tell them apart.
      expect(new Set(queued.map((job) => job.id)).size).toBe(queued.length)
    } finally {
      await cleanupTestJobs(queue, [tenantId])
    }
  })

  test('reports intentionally delayed jobs in agedDelayed instead of agedWaiting', async ({ request }) => {
    const queue = openTestQueue()
    const delayedType = uniqueMarker('qs-delayed')
    const tenantId = '00000000-0000-4000-8000-0000000000a3'
    try {
      const delayedId = await queue.enqueue({ tenantId, jobType: delayedType }, { delayMs: pendingJobDelayMs })

      const adminToken = await getAuthToken(request, 'admin')
      const response = await apiRequest(
        request,
        'GET',
        `/api/configs/queues-status?queue=${QUEUE_STATUS_TEST_QUEUE}&type=${encodeURIComponent(delayedType)}`,
        { token: adminToken },
      )
      expect(response.status()).toBe(200)
      const body = (await readJsonSafe<Snapshot>(response)) as Snapshot
      const entry = body.queues.find((candidate) => candidate.queue === QUEUE_STATUS_TEST_QUEUE)

      const waitingIds = (entry?.agedWaiting ?? []).map((job) => job.id)
      const delayedJobs = entry?.agedDelayed ?? []
      expect(waitingIds, 'delayed jobs must not appear in agedWaiting').not.toContain(delayedId)
      expect(delayedJobs.map((job) => job.id)).toContain(delayedId)
      expect(delayedJobs.every((job) => job.state === 'delayed' && job.type === delayedType)).toBe(true)
    } finally {
      await cleanupTestJobs(queue, [tenantId])
    }
  })

  test('answers an unknown queue with an empty snapshot and rejects malformed queries with 400', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')

    const unknown = await apiRequest(request, 'GET', '/api/configs/queues-status?queue=does-not-exist-qs', { token: adminToken })
    expect(unknown.status()).toBe(200)
    expect(((await readJsonSafe<Snapshot>(unknown)) as Snapshot).queues).toEqual([])

    const tooLong = await apiRequest(request, 'GET', `/api/configs/queues-status?type=${'x'.repeat(500)}`, { token: adminToken })
    expect(tooLong.status(), 'validation errors are a 400, never a 500').toBe(400)
  })
})

async function assertCountBadgesStayUnclipped(page: Page, expectedLabels: string[], sectionHeading: string): Promise<void> {
  const report = await page.evaluate(({ labels, heading }) => {
    const sections = Array.from(document.querySelectorAll('section'))
    const panel = sections.find((section) => section.querySelector('h2')?.textContent?.trim() === heading)
    const issues: string[] = []
    if (!panel) {
      issues.push(`queue status panel "${heading}" not found`)
      return issues
    }
    const articles = Array.from(panel.querySelectorAll('article'))
    if (document.documentElement.scrollWidth > window.innerWidth + 1) {
      issues.push(`page horizontal overflow: ${document.documentElement.scrollWidth} > ${window.innerWidth}`)
    }
    if (articles.length === 0) {
      issues.push('no queue cards rendered')
      return issues
    }
    for (const article of articles) {
      const cardRect = article.getBoundingClientRect()
      const queueName = article.querySelector('h3')?.textContent?.trim() ?? 'unknown'
      if (article.scrollWidth > article.clientWidth + 1) {
        issues.push(`${queueName}: card overflow ${article.scrollWidth} > ${article.clientWidth}`)
      }
      const badges = Array.from(article.querySelectorAll('[data-slot="badge"]'))
      for (const label of labels) {
        const badge = badges.find((el) => el.textContent?.trim() === label)
        if (!badge) {
          issues.push(`${queueName}: missing badge "${label}"`)
          continue
        }
        const badgeRect = badge.getBoundingClientRect()
        const tileRect = badge.parentElement?.getBoundingClientRect() ?? cardRect
        if (badge.scrollWidth > badge.clientWidth + 1) {
          issues.push(`${queueName}/${label}: badge text clipped (${badge.scrollWidth} > ${badge.clientWidth})`)
        }
        if (badgeRect.left < tileRect.left - 1 || badgeRect.right > tileRect.right + 1) {
          issues.push(`${queueName}/${label}: badge outside tile`)
        }
        if (tileRect.right > cardRect.right + 1) {
          issues.push(`${queueName}/${label}: tile outside card`)
        }
      }
    }
    return issues
  }, { labels: expectedLabels, heading: sectionHeading })

  expect(report, report.join('; ')).toEqual([])
}

/**
 * UI polish regression coverage for issue #9733 (originally cited pre-renumber TC-CONF-007.spec.ts).
 */
test.describe('TC-CONF-010: Queue status dashboard UI polish (#9733)', () => {
  const countsLabels: Record<'en' | 'pl', string[]> = {
    en: ['waiting', 'active', 'completed', 'failed', 'delayed'],
    pl: ['czekające', 'aktywne', 'zakończone', 'nieudane', 'opóźnione'],
  }

  for (const locale of ['en', 'pl'] as const) {
    test(`renders ${locale} count labels without clipping at desktop and narrow viewports`, async ({ page, request, baseURL }) => {
      const adminToken = await getAuthToken(request, 'admin')
      await page.route((url) => url.pathname === '/api/configs/queues-status', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          json: {
            generatedAt: '2026-12-19T12:00:00.000Z',
            filter: { queue: null, type: null },
            canInspectPayloads: false,
            queues: [
              {
                queue: 'alpha-processing-queue',
                workerIds: ['alpha:worker'],
                concurrency: 4,
                strategy: 'async',
                fidelity: 'exact',
                counts: { waiting: 12, active: 3, completed: 148, failed: 2, delayed: 7 },
                failedJobs: [],
                failedJobsUnavailable: false,
                processingStats: { sampleSize: 10, lastProcessingMs: 120, avgProcessingMs: 210, p95ProcessingMs: 420, avgWaitMs: 55 },
                inFlight: [],
                agedWaiting: [],
                agedDelayed: [],
                inFlightUnavailable: false,
              },
              {
                queue: 'beta-notification-queue',
                workerIds: ['beta:worker'],
                concurrency: 2,
                strategy: 'async',
                fidelity: 'exact',
                counts: { waiting: 4, active: 1, completed: 25, failed: 0, delayed: 2 },
                failedJobs: [],
                failedJobsUnavailable: false,
                processingStats: { sampleSize: 5, lastProcessingMs: 80, avgProcessingMs: 95, p95ProcessingMs: 150, avgWaitMs: 20 },
                inFlight: [],
                agedWaiting: [],
                agedDelayed: [],
                inFlightUnavailable: false,
              },
            ],
          },
        })
      })

      const sectionHeading = locale === 'pl' ? 'Status kolejek' : 'Queue status'
      await setAuthSessionCookies(page, adminToken, { baseUrl: baseURL, locale })
      await page.setViewportSize({ width: 1280, height: 800 })
      await page.goto('/backend/config/queues-status')
      await expect(page.getByRole('heading', { name: 'alpha-processing-queue', exact: true })).toBeVisible()
      await assertCountBadgesStayUnclipped(page, countsLabels[locale], sectionHeading)

      await page.setViewportSize({ width: 390, height: 844 })
      await assertCountBadgesStayUnclipped(page, countsLabels[locale], sectionHeading)
    })
  }

  test('keeps the failed-jobs table inside its card horizontally with long failure reasons', async ({ page, request, baseURL }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const longReason = `queue.long_failure_${'unbroken_segment_'.repeat(12)}`
    await page.route((url) => url.pathname === '/api/configs/queues-status', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        json: {
          generatedAt: '2026-12-19T12:00:00.000Z',
          filter: { queue: null, type: null },
          canInspectPayloads: false,
          queues: [
            {
              queue: 'failed-overflow-check',
              workerIds: ['overflow:long-worker-identifier'],
              concurrency: 2,
              strategy: 'async',
              fidelity: 'exact',
              counts: { waiting: 0, active: 0, completed: 5, failed: 1, delayed: 0 },
              failedJobs: [
                {
                  id: 'failed-job-00000000-0000-4000-8000-000000000999',
                  queue: 'failed-overflow-check',
                  type: 'customers.bulk_import_records',
                  workerId: 'customers:bulk-import-worker',
                  errorCode: longReason,
                  attemptsMade: 5,
                  failedAt: Date.UTC(2026, 11, 19, 11, 30, 0),
                },
              ],
              failedJobsUnavailable: false,
              inFlight: [],
              agedWaiting: [],
              agedDelayed: [],
              inFlightUnavailable: false,
            },
            {
              queue: 'sibling-healthy-queue',
              workerIds: ['sibling:worker'],
              concurrency: 1,
              strategy: 'async',
              fidelity: 'exact',
              counts: { waiting: 0, active: 0, completed: 2, failed: 0, delayed: 0 },
              failedJobs: [],
              failedJobsUnavailable: false,
              inFlight: [],
              agedWaiting: [],
              agedDelayed: [],
              inFlightUnavailable: false,
            },
          ],
        },
      })
    })

    await setAuthSessionCookies(page, adminToken, { baseUrl: baseURL, locale: 'en' })
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto('/backend/config/queues-status')

    const panel = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Queue status', exact: true }) })
    const card = panel.getByRole('article').filter({ has: page.getByRole('heading', { name: 'failed-overflow-check', exact: true }) })
    await expect(card.locator(`[title="${longReason}"]`)).toBeVisible()

    for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport)
      const geometry = await card.evaluate((article) => {
        const wrapper = article.querySelector('table')?.parentElement
        const cardRect = article.getBoundingClientRect()
        const wrapperRect = wrapper?.getBoundingClientRect()
        return {
          cardOverflow: article.scrollWidth > article.clientWidth + 1,
          pageOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
          hasScrollWrapper: Boolean(wrapper && getComputedStyle(wrapper).overflowX === 'auto'),
          wrapperInsideCard: Boolean(
            wrapperRect && wrapperRect.left >= cardRect.left - 1 && wrapperRect.right <= cardRect.right + 1,
          ),
        }
      })
      expect(geometry, `viewport ${viewport.width}x${viewport.height}`).toEqual({
        cardOverflow: false,
        pageOverflow: false,
        hasScrollWrapper: true,
        wrapperInsideCard: true,
      })
    }
  })

  for (const locale of ['en', 'pl'] as const) {
    test(`explains local-strategy n/a metrics and shows a refresh indicator (${locale})`, async ({ page, request, baseURL }) => {
      const adminToken = await getAuthToken(request, 'admin')
      let holdNextRefresh = false
      let releaseRefresh: (() => void) | null = null
      await page.route((url) => url.pathname === '/api/configs/queues-status', async (route) => {
        if (holdNextRefresh) {
          holdNextRefresh = false
          await new Promise<void>((resolve) => {
            releaseRefresh = resolve
          })
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          json: {
            generatedAt: '2026-12-19T12:00:00.000Z',
            filter: { queue: null, type: null },
            canInspectPayloads: false,
            queues: [
              {
                queue: 'local-queue-one',
                workerIds: ['one:worker'],
                concurrency: 1,
                strategy: 'local',
                fidelity: 'partial',
                counts: { waiting: 0, active: 0, completed: 0, failed: 0 },
                failedJobsUnavailable: true,
                processingStats: { sampleSize: 0, fidelity: 'partial' },
                inFlightUnavailable: true,
              },
              {
                queue: 'local-queue-two',
                workerIds: ['two:worker'],
                concurrency: 1,
                strategy: 'local',
                fidelity: 'partial',
                counts: { waiting: 0, active: 0, completed: 0, failed: 0 },
                failedJobsUnavailable: true,
                processingStats: { sampleSize: 0, fidelity: 'partial' },
                inFlightUnavailable: true,
              },
            ],
          },
        })
      })

      const sectionHeading = locale === 'pl' ? 'Status kolejek' : 'Queue status'
      const refreshName = locale === 'pl' ? 'Odśwież' : 'Refresh'
      const refreshingText = locale === 'pl' ? 'Odświeżanie…' : 'Refreshing…'
      const noticePattern = locale === 'pl'
        ? /Lokalna strategia kolejek/i
        : /Local queue strategy/i
      const cardPattern = locale === 'pl'
        ? /Czasy przetwarzania mają wartość n\/d/i
        : /Processing timings are n\/a/i

      await setAuthSessionCookies(page, adminToken, { baseUrl: baseURL, locale })
      await page.goto('/backend/config/queues-status')

      const panel = page.locator('section').filter({ has: page.getByRole('heading', { name: sectionHeading, exact: true }) })
      await expect(panel.getByRole('note')).toContainText(noticePattern)
      const cards = panel.getByRole('article')
      await expect(cards).toHaveCount(2)
      await expect(cards.first()).toContainText(cardPattern)
      await expect(panel.locator('article dl')).toHaveCount(0)

      const refreshButton = panel.getByRole('button', { name: refreshName, exact: true })
      await expect(panel.getByRole('status')).toHaveCount(0)
      await expect(refreshButton).toBeEnabled()
      holdNextRefresh = true
      await refreshButton.click()

      await expect(panel.getByRole('status')).toContainText(refreshingText)
      await expect(refreshButton).toBeDisabled()

      await expect.poll(() => releaseRefresh !== null).toBe(true)
      releaseRefresh!()

      await expect(panel.getByRole('status')).toHaveCount(0)
      await expect(refreshButton).toBeEnabled()
    })
  }
})
