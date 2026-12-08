import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import {
  createOrganizationInTenant,
  createQuoteWithLines,
  createTrackedQuote,
  createVisitorRequest,
  deleteOrganizationQuietly,
  deleteQuoteQuietly,
  deleteQuoteViewData,
  deleteVisitRowsByIds,
  existingObjectionIds,
  existingVisitIds,
  insertObjectionRow,
  insertVisitRow,
  RETENTION_QUEUE,
  saveQuoteCustomerSettings,
  scopeCookie,
  startVisit,
  withQuoteCustomerSettings,
} from './helpers/quoteViews'

export const integrationMeta = { dependsOnModules: ['sales'] }

/**
 * TC-SALES-QV-007: retention purge of visit data.
 * Spec: .ai/specs/2026-12-02-sales-quote-view-tracking-and-pdf.md (Privacy › Retention, Retention triggers)
 *
 * Covers: old and orphaned rows (DB fixtures) are purged by the organization job, drained with
 * `drainIntegrationQueue('sales-quote-view-retention')`; only expired and orphaned rows of the
 * target organization are removed (exact counts per fixture set); orphaned objections are swept;
 * the opportunistic enqueue fires at most once per 24 h and leaves the settings `updated_at`
 * unchanged. The system schedule registration lives in TC-SALES-QV-007c (it depends on the
 * optional `scheduler` module), and the portal-user sweep in TC-SALES-QV-007b.
 */
const DAY_SECONDS = 24 * 60 * 60
const RETENTION_DAYS = 30

type SettingsBookkeeping = { lastPurgedAt: Date | null; updatedAt: Date }

async function readSettingsBookkeeping(tenantId: string, organizationId: string): Promise<SettingsBookkeeping> {
  return withClient(async (client) => {
    const result = await client.query<{ last_purged_at: Date | null; updated_at: Date }>(
      `select last_purged_at, updated_at from sales_quote_customer_settings
        where tenant_id = $1 and organization_id = $2`,
      [tenantId, organizationId],
    )
    expect(result.rows, 'the organization has a settings row').toHaveLength(1)
    return { lastPurgedAt: result.rows[0].last_purged_at, updatedAt: result.rows[0].updated_at }
  })
}

async function clearPurgeSlot(tenantId: string, organizationId: string): Promise<void> {
  await withClient(async (client) => {
    await client.query(
      `update sales_quote_customer_settings set last_purged_at = null
        where tenant_id = $1 and organization_id = $2`,
      [tenantId, organizationId],
    )
  })
}

test.describe('TC-SALES-QV-007: retention purge', () => {
  test('the organization job removes expired and orphaned rows of that organization only', async ({ request }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    let quoteId: string | null = null
    let siblingOrganizationId: string | null = null
    let siblingQuoteId: string | null = null
    let siblingCookie = ''
    const orphanQuoteIds = [randomUUID(), randomUUID()]
    const fixtureIds: string[] = []
    try {
      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'notice', retentionDays: 180 }, async () => {
        quoteId = await createQuoteWithLines(request, adminToken)
        siblingOrganizationId = await createOrganizationInTenant(request, superadminToken, tenantId, `QA QV-007 Sibling ${Date.now()}`)
        siblingCookie = scopeCookie(tenantId, siblingOrganizationId)
        siblingQuoteId = await createQuoteWithLines(request, superadminToken, { cookie: siblingCookie })

        const expiredAge = (RETENTION_DAYS + 1) * DAY_SECONDS
        const expired = await Promise.all(
          [0, 1, 2].map(() =>
            insertVisitRow({ tenantId, organizationId, quoteId: quoteId!, startedSecondsAgo: expiredAge, lastPulseSecondsAgo: expiredAge - 60 }),
          ),
        )
        const fresh = await insertVisitRow({ tenantId, organizationId, quoteId: quoteId!, startedSecondsAgo: 5 * DAY_SECONDS })
        const orphanOld = await insertVisitRow({
          tenantId,
          organizationId,
          quoteId: orphanQuoteIds[0],
          startedSecondsAgo: 31 * DAY_SECONDS,
          lastPulseSecondsAgo: 31 * DAY_SECONDS - 60,
        })
        const orphanRecent = await insertVisitRow({
          tenantId,
          organizationId,
          quoteId: orphanQuoteIds[1],
          startedSecondsAgo: 2 * DAY_SECONDS,
        })
        const orphanObjectionOld = await insertObjectionRow({
          tenantId,
          organizationId,
          quoteId: orphanQuoteIds[0],
          createdSecondsAgo: 31 * DAY_SECONDS,
        })
        const orphanObjectionRecent = await insertObjectionRow({
          tenantId,
          organizationId,
          quoteId: orphanQuoteIds[1],
          createdSecondsAgo: 2 * DAY_SECONDS,
        })
        const liveObjection = await insertObjectionRow({ tenantId, organizationId, quoteId: quoteId!, createdSecondsAgo: 60 * DAY_SECONDS })
        const siblingExpired = await insertVisitRow({
          tenantId,
          organizationId: siblingOrganizationId,
          quoteId: siblingQuoteId,
          startedSecondsAgo: expiredAge,
          lastPulseSecondsAgo: expiredAge - 60,
        })
        fixtureIds.push(...expired, fresh, orphanOld, orphanRecent, orphanObjectionOld, orphanObjectionRecent, liveObjection, siblingExpired)

        await drainIntegrationQueue(RETENTION_QUEUE)
        await saveQuoteCustomerSettings(request, adminToken, { retentionDays: RETENTION_DAYS })
        await drainIntegrationQueue(RETENTION_QUEUE)
        await expect
          .poll(async () => (await existingVisitIds(expired)).length, {
            message: 'the purge job enqueued by the settings save removes the expired visits',
          })
          .toBe(0)

        const remainingVisits = await existingVisitIds([...expired, fresh, orphanOld, orphanRecent, siblingExpired])
        expect(remainingVisits.filter((id) => expired.includes(id)), 'all 3 expired visits are purged').toHaveLength(0)
        expect(remainingVisits, 'fresh rows, recent orphans and other organizations stay').toEqual(
          expect.arrayContaining([fresh, orphanRecent, siblingExpired]),
        )
        expect(remainingVisits, 'the old orphan visit is purged').not.toContain(orphanOld)
        expect(remainingVisits).toHaveLength(3)

        const remainingObjections = await existingObjectionIds([orphanObjectionOld, orphanObjectionRecent, liveObjection])
        expect(remainingObjections.sort(), 'only the old orphaned objection is swept').toEqual(
          [orphanObjectionRecent, liveObjection].sort(),
        )
      })
    } finally {
      await deleteVisitRowsByIds(fixtureIds)
      await deleteQuoteViewData([quoteId, siblingQuoteId, ...orphanQuoteIds])
      await deleteQuoteQuietly(request, adminToken, quoteId)
      await deleteQuoteQuietly(request, superadminToken, siblingQuoteId, siblingCookie)
      await deleteOrganizationQuietly(request, superadminToken, siblingOrganizationId)
    }
  })

  test('the opportunistic enqueue claims one slot per 24 h without touching updated_at', async ({ request, browser }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    const visitor = await createVisitorRequest(browser)
    let quoteId: string | null = null
    try {
      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'notice' }, async () => {
        const tracked = await createTrackedQuote(request, adminToken)
        quoteId = tracked.quoteId
        await drainIntegrationQueue(RETENTION_QUEUE)
        await clearPurgeSlot(tenantId, organizationId)
        const before = await readSettingsBookkeeping(tenantId, organizationId)
        expect(before.lastPurgedAt).toBeNull()

        const counters = { activeSeconds: 4, tabSeconds: 4, maxScrollPercent: 0 }
        expect((await startVisit(visitor, { token: tracked.publicToken, ...counters })).status()).toBe(201)
        const claimed = await readSettingsBookkeeping(tenantId, organizationId)
        expect(claimed.lastPurgedAt, 'the first start claims the purge slot').not.toBeNull()
        expect(claimed.updatedAt.toISOString(), 'claiming the slot leaves updated_at unchanged').toBe(before.updatedAt.toISOString())

        expect((await startVisit(visitor, { token: tracked.publicToken, ...counters })).status()).toBe(201)
        expect(
          (await startVisit(visitor, { token: tracked.publicToken, ...counters, consent: true, webdriver: true })).status(),
          'a 204 outcome on a resolved quote also tries the slot',
        ).toBe(204)
        const after = await readSettingsBookkeeping(tenantId, organizationId)
        expect(after.lastPurgedAt?.toISOString(), 'later starts within 24 h do not claim again').toBe(
          claimed.lastPurgedAt?.toISOString(),
        )
        expect(after.updatedAt.toISOString()).toBe(before.updatedAt.toISOString())
        await drainIntegrationQueue(RETENTION_QUEUE)
      })
    } finally {
      await visitor.dispose()
      await deleteQuoteViewData([quoteId])
      await deleteQuoteQuietly(request, adminToken, quoteId)
    }
  })
})
