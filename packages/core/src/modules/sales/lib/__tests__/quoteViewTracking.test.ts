import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  buildDeleteOpenVisitsStatement,
  buildInsertObjectionStatement,
  buildPulseMergeStatement,
  buildStartGateStatement,
  clampStartCounters,
  generateQuoteViewSecret,
  hashQuoteViewSecret,
  isPulseAccepted,
  mergePulseCounters,
  quoteViewLockKey,
  quoteViewSecretMatches,
  QUOTE_VIEW_COUNTER_CAP_SECONDS,
  SALES_QUOTE_VIEWS_COLUMNS,
  SALES_QUOTE_VIEW_OBJECTIONS_COLUMNS,
  type QuoteViewPulseGateState,
} from '../quoteViewTracking'
import { createCapturingKysely } from './helpers/capturingKysely'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const QUOTE_ID = '33333333-3333-4333-8333-333333333333'
const VIEW_ID = '44444444-4444-4444-8444-444444444444'

type SnapshotTable = { name: string; columns: Record<string, unknown> }

function snapshotColumns(table: string): string[] {
  const snapshotPath = join(__dirname, '..', '..', 'migrations', '.snapshot-open-mercato.json')
  const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as { tables: SnapshotTable[] }
  const entry = snapshot.tables.find((candidate) => candidate.name === table)
  if (!entry) throw new Error(`[internal] table ${table} missing from the snapshot`)
  return Object.keys(entry.columns).sort()
}

describe('quote view data minimisation (D5)', () => {
  test('sales_quote_views stores exactly the whitelisted columns', () => {
    expect(snapshotColumns('sales_quote_views')).toEqual([...SALES_QUOTE_VIEWS_COLUMNS].sort())
  })

  test('sales_quote_view_objections stores exactly the whitelisted columns', () => {
    expect(snapshotColumns('sales_quote_view_objections')).toEqual([...SALES_QUOTE_VIEW_OBJECTIONS_COLUMNS].sort())
  })

  test('no whitelisted column can hold an IP, user agent or referrer', () => {
    const forbidden = /(^|_)(ip|user_agent|ua|referr?er|cookie)(_|$)/
    for (const column of [...SALES_QUOTE_VIEWS_COLUMNS, ...SALES_QUOTE_VIEW_OBJECTIONS_COLUMNS]) {
      expect(column).not.toMatch(forbidden)
    }
  })
})

describe('quote view secrets', () => {
  test('a generated secret is 43 base64url characters and matches only its own hash', () => {
    const secret = generateQuoteViewSecret()
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const stored = hashQuoteViewSecret(secret)
    expect(stored).not.toBe(secret)
    expect(quoteViewSecretMatches(secret, stored)).toBe(true)
    expect(quoteViewSecretMatches(generateQuoteViewSecret(), stored)).toBe(false)
    expect(quoteViewSecretMatches(secret, 'short')).toBe(false)
  })

  test('the advisory lock key uses the sales_quote_view namespace', () => {
    expect(quoteViewLockKey(QUOTE_ID)).toBe(`sales_quote_view:${QUOTE_ID}`)
  })
})

describe('start counters', () => {
  const now = new Date('2026-12-02T12:00:00.000Z')

  test('backdates started_at by the reported tab time and clamps active to tab', () => {
    const clamped = clampStartCounters({ activeSeconds: 50, tabSeconds: 20, maxScrollPercent: 40 }, now)
    expect(clamped).toEqual({
      activeSeconds: 20,
      tabSeconds: 20,
      maxScrollPercent: 40,
      startedAt: new Date('2026-12-02T11:59:40.000Z'),
    })
  })

  test('caps the tab time at 3600 s', () => {
    const clamped = clampStartCounters({ activeSeconds: 9000, tabSeconds: 9000, maxScrollPercent: 140 }, now)
    expect(clamped.tabSeconds).toBe(3600)
    expect(clamped.activeSeconds).toBe(3600)
    expect(clamped.maxScrollPercent).toBe(100)
    expect(clamped.startedAt).toEqual(new Date('2026-12-02T11:00:00.000Z'))
  })
})

describe('pulse merge', () => {
  test('never decreases counters and bounds reports by the visit age plus slack', () => {
    const merged = mergePulseCounters(
      { activeSeconds: 30, tabSeconds: 40, maxScrollPercent: 60 },
      { activeSeconds: 5000, tabSeconds: 5000, maxScrollPercent: 20 },
      100,
    )
    expect(merged).toEqual({ activeSeconds: 115, tabSeconds: 115, maxScrollPercent: 60, activeIncreased: true })
  })

  test('keeps tab at least active and reports no activity when active did not grow', () => {
    const merged = mergePulseCounters(
      { activeSeconds: 30, tabSeconds: 30, maxScrollPercent: 60 },
      { activeSeconds: 10, tabSeconds: 12, maxScrollPercent: 80 },
      200,
    )
    expect(merged).toEqual({ activeSeconds: 30, tabSeconds: 30, maxScrollPercent: 80, activeIncreased: false })
  })

  test('caps counters at 4 hours', () => {
    const merged = mergePulseCounters(
      { activeSeconds: 0, tabSeconds: 0, maxScrollPercent: 0 },
      { activeSeconds: 86_400, tabSeconds: 86_400, maxScrollPercent: 0 },
      86_400,
    )
    expect(merged.tabSeconds).toBe(QUOTE_VIEW_COUNTER_CAP_SECONDS)
  })
})

describe('pulse gate', () => {
  const accepted: QuoteViewPulseGateState = {
    trackingMode: 'notice',
    recordingMode: 'notice',
    channel: 'public_link',
    ageSeconds: 60,
    secondsSinceLastPulse: 10,
    quoteSent: true,
    objectionForVisit: false,
    publicLinkObjection: false,
  }

  test('accepts an open visit under an active mode', () => {
    expect(isPulseAccepted(accepted)).toBe(true)
  })

  test.each<[string, Partial<QuoteViewPulseGateState>]>([
    ['tracking turned off', { trackingMode: 'off' }],
    ['no settings row', { trackingMode: null }],
    ['notice visit after switching to consent', { trackingMode: 'consent', recordingMode: 'notice' }],
    ['visit older than 4 hours', { ageSeconds: 14_400 }],
    ['expired after 30 minutes without a pulse', { secondsSinceLastPulse: 1_800 }],
    ['quote no longer sent', { quoteSent: false }],
    ['objection for the visit', { objectionForVisit: true }],
    ['public-link objection stops a portal visit', { channel: 'portal', publicLinkObjection: true }],
  ])('rejects: %s', (_label, change) => {
    expect(isPulseAccepted({ ...accepted, ...change })).toBe(false)
  })

  test('a consent visit keeps accumulating after switching to consent', () => {
    expect(isPulseAccepted({ ...accepted, trackingMode: 'consent', recordingMode: 'consent' })).toBe(true)
  })

  test('the pulse statement carries every gate and is fully parameterized', () => {
    const { db } = createCapturingKysely()
    const secretHash = hashQuoteViewSecret('secret-value')
    const compiled = buildPulseMergeStatement({
      viewId: VIEW_ID,
      secretHash,
      activeSeconds: 12,
      tabSeconds: 14,
      maxScrollPercent: 50,
      printed: true,
    }).compile(db)
    const text = compiled.sql.replace(/\s+/g, ' ')
    expect(text).toContain('v.secret_hash = $')
    expect(text).toContain("s.tracking_mode <> 'off'")
    expect(text).toContain("(v.recording_mode = 'consent' or s.tracking_mode = 'notice')")
    expect(text).toContain('q.sent_at is not null')
    expect(text).toContain('q.deleted_at is null')
    expect(text).toContain('o.customer_user_id is not distinct from v.customer_user_id')
    expect(text).toContain("po.channel = 'public_link'")
    expect(text).toContain('coalesce(v.printed_at, now())')
    expect(text).toContain('secs => 14400')
    expect(text).toContain('secs => 1800')
    expect(text).not.toContain(VIEW_ID)
    expect(text).not.toContain(secretHash)
    expect(compiled.parameters).toEqual(expect.arrayContaining([VIEW_ID, secretHash, 12, 14, 50, true]))
  })
})

describe('start and objection statements', () => {
  test('the start gate matches public-link objections and the channel objection of the viewer', () => {
    const { db } = createCapturingKysely()
    const compiled = buildStartGateStatement({
      quote: { id: QUOTE_ID, tenantId: TENANT_ID, organizationId: ORG_ID },
      channel: 'public_link',
      customerUserId: null,
    }).compile(db)
    const text = compiled.sql.replace(/\s+/g, ' ')
    expect(text).toContain("(o.channel = 'public_link' and o.customer_user_id is null)")
    expect(text).toContain('o.customer_user_id is not distinct from $')
    expect(text).toContain('count(*)::int from sales_quote_views')
    expect(compiled.parameters).toEqual(expect.arrayContaining([TENANT_ID, ORG_ID, QUOTE_ID]))
  })

  test('objection insert is idempotent', () => {
    const { db } = createCapturingKysely()
    const compiled = buildInsertObjectionStatement({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      quoteId: QUOTE_ID,
      channel: 'public_link',
      customerUserId: null,
    }).compile(db)
    expect(compiled.sql).toContain('on conflict do nothing')
  })

  test('a public-link objection deletes every open visit of the quote', () => {
    const { db } = createCapturingKysely()
    const compiled = buildDeleteOpenVisitsStatement({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      quoteId: QUOTE_ID,
      channel: 'public_link',
      customerUserId: null,
    }).compile(db)
    const text = compiled.sql.replace(/\s+/g, ' ')
    expect(text).toContain('v.last_pulse_at > now() - make_interval(secs => 1800)')
    expect(text).toContain('and true')
  })

  test('a portal objection deletes only that user portal visits', () => {
    const { db } = createCapturingKysely()
    const userId = '55555555-5555-4555-8555-555555555555'
    const compiled = buildDeleteOpenVisitsStatement({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      quoteId: QUOTE_ID,
      channel: 'portal',
      customerUserId: userId,
    }).compile(db)
    const text = compiled.sql.replace(/\s+/g, ' ')
    expect(text).toContain('v.channel = $')
    expect(text).toContain('v.customer_user_id is not distinct from $')
    expect(compiled.parameters).toEqual(expect.arrayContaining(['portal', userId]))
  })
})
