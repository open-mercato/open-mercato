import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createTrackedQuote,
  createVisitorRequest,
  deleteQuoteQuietly,
  deleteQuoteViewData,
  discardVisit,
  getViewTracking,
  listQuoteViewsOk,
  objectToQuote,
  pulseAccepted,
  readObjectionRows,
  readVisitRowById,
  readVisitRows,
  saveQuoteCustomerSettings,
  startVisit,
  startVisitOk,
  withQuoteCustomerSettings,
} from './helpers/quoteViews'

export const integrationMeta = { dependsOnModules: ['sales'] }

/**
 * TC-SALES-QV-003: recording visits of the public link in `notice` mode (and `consent` with consent).
 * Spec: .ai/specs/2026-12-02-sales-quote-view-tracking-and-pdf.md
 * (API Contracts › Phase 1, Architecture › Duration measurement and accuracy limits)
 *
 * Covers: start answers 201 with a secret; a start with tabSeconds=120 is backdated by 120 s and
 * keeps the 120 s; cumulative pulses merge; a replayed or reordered pulse adds no time; an
 * oversized value is bounded by the visit's age; summary values of the backoffice list; discard
 * removes the row and stores an objection, after which start answers 204; `POST …/objections`
 * stores an objection before any visit; `consent` mode with `consent: true` records
 * `recording_mode = 'consent'`; switching tracking off mid-visit gives `{ accepted: false }`;
 * an unsent quote answers 204.
 *
 * Not covered here: the `sales.quote.viewed` event (not broadcast and without a persistent
 * subscriber, so the Playwright process cannot observe it); the unit tests cover it.
 */
test.describe('TC-SALES-QV-003: notice-mode visits through the API', () => {
  test('start, cumulative pulses, summary and discard', async ({ request, browser }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const visitor = await createVisitorRequest(browser)
    let quoteId: string | null = null
    try {
      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'notice' }, async () => {
        const tracked = await createTrackedQuote(request, adminToken)
        quoteId = tracked.quoteId

        const visit = await startVisitOk(visitor, tracked.publicToken, {
          activeSeconds: 3,
          tabSeconds: 120,
          maxScrollPercent: 10,
        })
        expect(visit.secret).toHaveLength(43)
        expect(visit.pulseSeconds).toBe(10)

        const started = await readVisitRowById(visit.viewId)
        expect(started, 'start should create one visit row').toBeTruthy()
        expect(started).toMatchObject({
          quote_id: quoteId,
          channel: 'public_link',
          recording_mode: 'notice',
          customer_user_id: null,
          active_seconds: 3,
          tab_seconds: 120,
          max_scroll_percent: 10,
          printed_at: null,
          order_id: null,
        })
        expect(started!.age_seconds, 'started_at is backdated by the reported tab time').toBeGreaterThanOrEqual(119)
        expect(started!.age_seconds).toBeLessThan(160)

        expect(await pulseAccepted(visitor, visit, { activeSeconds: 8, tabSeconds: 125, maxScrollPercent: 40 })).toBe(true)
        expect(await readVisitRowById(visit.viewId)).toMatchObject({
          active_seconds: 8,
          tab_seconds: 125,
          max_scroll_percent: 40,
        })

        await pulseAccepted(visitor, visit, { activeSeconds: 8, tabSeconds: 125, maxScrollPercent: 40 })
        await pulseAccepted(visitor, visit, { activeSeconds: 5, tabSeconds: 122, maxScrollPercent: 20 })
        expect(
          await readVisitRowById(visit.viewId),
          'a replayed or reordered pulse adds no time and lowers nothing',
        ).toMatchObject({ active_seconds: 8, tab_seconds: 125, max_scroll_percent: 40 })

        await pulseAccepted(visitor, visit, { activeSeconds: 86_400, tabSeconds: 86_400, maxScrollPercent: 100 })
        const bounded = await readVisitRowById(visit.viewId)
        expect(bounded).toBeTruthy()
        const ageBound = Math.ceil(bounded!.age_seconds) + 15
        expect(bounded!.active_seconds, 'active time is bounded by the visit age').toBeLessThanOrEqual(ageBound)
        expect(bounded!.tab_seconds, 'tab time is bounded by the visit age').toBeLessThanOrEqual(ageBound)
        expect(bounded!.tab_seconds).toBeGreaterThanOrEqual(bounded!.active_seconds)
        expect(bounded!.active_seconds).toBeGreaterThan(8)
        expect(bounded!.max_scroll_percent).toBe(100)

        const second = await startVisitOk(visitor, tracked.publicToken, {
          activeSeconds: 4,
          tabSeconds: 6,
          maxScrollPercent: 15,
        })
        const rows = await readVisitRows(quoteId)
        expect(rows).toHaveLength(2)

        const list = await listQuoteViewsOk(request, adminToken, 'quote', quoteId)
        expect(list.trackingMode).toBe('notice')
        expect(list.total).toBe(2)
        expect(list.items).toHaveLength(2)
        expect(list.summary).toMatchObject({
          visitCount: 2,
          totalActiveSeconds: rows.reduce((sum, row) => sum + row.active_seconds, 0),
          totalTabSeconds: rows.reduce((sum, row) => sum + row.tab_seconds, 0),
          maxScrollPercent: 100,
          printedCount: 0,
          objectionCount: 0,
        })
        expect(list.summary?.firstViewedAt).toBeTruthy()
        expect(list.summary?.lastViewedAt).toBeTruthy()
        expect(Date.parse(list.summary!.firstViewedAt!)).toBeLessThanOrEqual(Date.parse(list.summary!.lastViewedAt!))
        for (const item of list.items) {
          expect(item.channel).toBe('public_link')
          expect(item.viewerLabel).toBeNull()
          expect(item.printedAt).toBeNull()
          expect(typeof item.startedAt).toBe('string')
          expect(typeof item.lastPulseAt).toBe('string')
        }
        expect(list.items.map((item) => item.id).sort()).toEqual([visit.viewId, second.viewId].sort())

        const discard = await discardVisit(visitor, visit.viewId, visit.secret)
        expect(discard.status(), 'discard answers 204').toBe(204)
        expect(await readVisitRows(quoteId), 'discard removes the open visits of the quote').toHaveLength(0)
        const objections = await readObjectionRows(quoteId)
        expect(objections).toHaveLength(1)
        expect(objections[0]).toMatchObject({ channel: 'public_link', customer_user_id: null })

        const afterObjection = await startVisit(visitor, {
          token: tracked.publicToken,
          activeSeconds: 5,
          tabSeconds: 5,
          maxScrollPercent: 0,
        })
        expect(afterObjection.status(), 'start after an objection answers 204').toBe(204)
        expect(await readVisitRows(quoteId)).toHaveLength(0)
        expect((await getViewTracking(visitor, tracked.publicToken)).objected).toBe(true)
        expect((await listQuoteViewsOk(request, adminToken, 'quote', quoteId)).summary?.objectionCount).toBe(1)
      })
    } finally {
      await visitor.dispose()
      await deleteQuoteViewData([quoteId])
      await deleteQuoteQuietly(request, adminToken, quoteId)
    }
  })

  test('objection before any visit, consent recording, switching off and unsent quotes', async ({ request, browser }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const visitor = await createVisitorRequest(browser)
    const quoteIds: string[] = []
    try {
      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'notice' }, async () => {
        const early = await createTrackedQuote(request, adminToken)
        quoteIds.push(early.quoteId)
        const objection = await objectToQuote(visitor, early.publicToken)
        expect(objection.status(), 'an objection before any visit answers 204').toBe(204)
        expect(await readObjectionRows(early.quoteId)).toHaveLength(1)
        const repeated = await objectToQuote(visitor, early.publicToken)
        expect(repeated.status(), 'a repeated objection is idempotent').toBe(204)
        expect(await readObjectionRows(early.quoteId)).toHaveLength(1)
        const blocked = await startVisit(visitor, { token: early.publicToken, activeSeconds: 4, tabSeconds: 4, maxScrollPercent: 0 })
        expect(blocked.status()).toBe(204)
        expect(await readVisitRows(early.quoteId)).toHaveLength(0)
        expect((await getViewTracking(visitor, early.publicToken)).objected).toBe(true)

        const unsent = await createTrackedQuote(request, adminToken, { sent: false })
        quoteIds.push(unsent.quoteId)
        const unsentStart = await startVisit(visitor, { token: unsent.publicToken, activeSeconds: 4, tabSeconds: 4, maxScrollPercent: 0 })
        expect(unsentStart.status(), 'a quote with sent_at = null records nothing').toBe(204)
        expect(await readVisitRows(unsent.quoteId)).toHaveLength(0)

        await saveQuoteCustomerSettings(request, adminToken, { trackingMode: 'consent' })
        const consented = await createTrackedQuote(request, adminToken)
        quoteIds.push(consented.quoteId)
        expect((await getViewTracking(visitor, consented.publicToken)).mode).toBe('consent')
        const visit = await startVisitOk(
          visitor,
          consented.publicToken,
          { activeSeconds: 3, tabSeconds: 3, maxScrollPercent: 0 },
          { consent: true },
        )
        expect(await readVisitRowById(visit.viewId)).toMatchObject({ recording_mode: 'consent' })
        expect(await pulseAccepted(visitor, visit, { activeSeconds: 6, tabSeconds: 7, maxScrollPercent: 10 })).toBe(true)

        await saveQuoteCustomerSettings(request, adminToken, { trackingMode: 'off' })
        expect(
          await pulseAccepted(visitor, visit, { activeSeconds: 9, tabSeconds: 10, maxScrollPercent: 20 }),
          'switching tracking off stops the open visit',
        ).toBe(false)
        expect(await readVisitRowById(visit.viewId)).toMatchObject({ active_seconds: 6, tab_seconds: 7 })
      })
    } finally {
      await visitor.dispose()
      await deleteQuoteViewData(quoteIds)
      for (const id of quoteIds) await deleteQuoteQuietly(request, adminToken, id)
    }
  })
})
