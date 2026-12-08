import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createTrackedQuote,
  createVisitorRequest,
  deleteQuoteQuietly,
  deleteQuoteViewData,
  objectToQuote,
  pulseVisit,
  readBody,
  readObjectionRows,
  readVisitRowById,
  startVisit,
  startVisitOk,
  withQuoteCustomerSettings,
} from './helpers/quoteViews'

export const integrationMeta = { dependsOnModules: ['sales'] }

/**
 * TC-SALES-QV-004b: per-quote rate limits of the anonymous tracking routes (gated).
 * Spec: .ai/specs/2026-12-02-sales-quote-view-tracking-and-pdf.md (API Contracts › shared rules)
 *
 * Integration runs disable rate limiting (`OM_INTEGRATION_TEST`), so this spec needs the app
 * AND the Playwright process started with `OM_TEST_MODE=1 OM_TEST_RATE_LIMIT_MODE=enabled` and
 * `RATE_LIMIT_TRUST_PROXY_DEPTH` unset (precedent:
 * `warranty_claims/__integration__/TC-WC-6323-upload-throttle.spec.ts`; listed in
 * `.ai/qa/gated-integration-tests.md`). Optional: `RATE_LIMIT_SALES_QUOTE_VIEW_START_POINTS` and
 * `RATE_LIMIT_SALES_QUOTE_VIEW_PULSE_POINTS` when the app runs with non-default ceilings.
 *
 * Covers: with no trusted proxy depth, exhausting starts on one quote does not throttle starts
 * or objections on another quote (keys are the quote id, never the shared `global` fallback);
 * a pulse that answered 429 loses nothing, because the next accepted pulse carries the same
 * cumulative counters and is max-merged. Key selection is also covered by unit tests.
 *
 * Run: OM_TEST_MODE=1 OM_TEST_RATE_LIMIT_MODE=enabled yarn test:integration:ephemeral TC-SALES-QV-004b
 */
const rateLimitsEnabled =
  process.env.OM_TEST_MODE === '1' &&
  process.env.OM_TEST_RATE_LIMIT_MODE === 'enabled' &&
  !process.env.RATE_LIMIT_TRUST_PROXY_DEPTH?.trim()

function readPoints(envName: string, fallback: number): number {
  const parsed = Number(process.env[envName])
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

test.describe('TC-SALES-QV-004b: tracking rate limits', () => {
  test.skip(
    !rateLimitsEnabled,
    'requires the app server and Playwright to run with OM_TEST_MODE=1 and OM_TEST_RATE_LIMIT_MODE=enabled, without RATE_LIMIT_TRUST_PROXY_DEPTH',
  )

  test('start limits are per quote and a throttled pulse loses no counters', async ({ request, browser }) => {
    test.setTimeout(240_000)
    const adminToken = await getAuthToken(request, 'admin')
    const visitor = await createVisitorRequest(browser)
    const quoteIds: string[] = []
    try {
      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'notice' }, async () => {
        const busy = await createTrackedQuote(request, adminToken)
        const quiet = await createTrackedQuote(request, adminToken)
        const objecting = await createTrackedQuote(request, adminToken)
        quoteIds.push(busy.quoteId, quiet.quoteId, objecting.quoteId)

        const startPoints = readPoints('RATE_LIMIT_SALES_QUOTE_VIEW_START_POINTS', 10)
        let throttled = false
        for (let attempt = 0; attempt <= startPoints; attempt += 1) {
          const response = await startVisit(visitor, { token: busy.publicToken, activeSeconds: 3, tabSeconds: 3, maxScrollPercent: 0 })
          if (response.status() === 429) {
            throttled = true
            expect(Number(response.headers()['retry-after'] ?? '1')).toBeGreaterThan(0)
            break
          }
          expect(response.status()).toBe(201)
        }
        expect(throttled, 'the busy quote reaches its start limit').toBe(true)

        await startVisitOk(visitor, quiet.publicToken)
        const objection = await objectToQuote(visitor, objecting.publicToken)
        expect(objection.status(), 'objections on another quote are not throttled').toBe(204)
        expect(await readObjectionRows(objecting.quoteId)).toHaveLength(1)

        const visit = await startVisitOk(visitor, quiet.publicToken)
        const pulsePoints = readPoints('RATE_LIMIT_SALES_QUOTE_VIEW_PULSE_POINTS', 12)
        let active = 3
        let rejected: { activeSeconds: number; tabSeconds: number; maxScrollPercent: number } | null = null
        let retryAfterSeconds = 60
        for (let attempt = 0; attempt <= pulsePoints; attempt += 1) {
          active += 1
          const pulseCounters = { activeSeconds: active, tabSeconds: active, maxScrollPercent: Math.min(100, active) }
          const response = await pulseVisit(visitor, visit.viewId, { secret: visit.secret, ...pulseCounters })
          if (response.status() === 429) {
            rejected = pulseCounters
            retryAfterSeconds = Number(response.headers()['retry-after'] ?? '60') || 60
            break
          }
          expect(response.status()).toBe(200)
          expect((await readBody<{ accepted?: boolean }>(response)).accepted).toBe(true)
        }
        expect(rejected, 'the visit reaches its pulse limit').not.toBeNull()
        const storedBefore = await readVisitRowById(visit.viewId)
        expect(storedBefore?.active_seconds, 'the throttled pulse wrote nothing').toBe(active - 1)

        await new Promise((resolve) => setTimeout(resolve, (retryAfterSeconds + 1) * 1_000))
        const retried = await pulseVisit(visitor, visit.viewId, { secret: visit.secret, ...rejected! })
        expect(retried.status()).toBe(200)
        expect((await readBody<{ accepted?: boolean }>(retried)).accepted).toBe(true)
        expect(await readVisitRowById(visit.viewId), 'the retried cumulative counters are max-merged').toMatchObject({
          active_seconds: rejected!.activeSeconds,
          tab_seconds: rejected!.tabSeconds,
        })
      })
    } finally {
      await visitor.dispose()
      await deleteQuoteViewData(quoteIds)
      for (const id of quoteIds) await deleteQuoteQuietly(request, adminToken, id)
    }
  })
})
