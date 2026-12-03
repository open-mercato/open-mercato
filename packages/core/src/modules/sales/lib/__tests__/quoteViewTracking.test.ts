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
  quoteViewLockKey,
  quoteViewSecretMatches,
  QUOTE_VIEW_AGE_SLACK_SECONDS,
  QUOTE_VIEW_COUNTER_CAP_SECONDS,
  QUOTE_VIEW_EXPIRY_SECONDS,
  QUOTE_VIEW_MAX_AGE_SECONDS,
  SALES_QUOTE_VIEWS_COLUMNS,
  SALES_QUOTE_VIEW_OBJECTIONS_COLUMNS,
} from '../quoteViewTracking'
import { createCapturingKysely, normalizeSql } from './helpers/capturingKysely'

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

describe('pulse merge statement', () => {
  const secretHash = hashQuoteViewSecret('secret-value')
  const ageSeconds = 'ceil(extract(epoch from (now() - v.started_at)))::int'

  function compilePulse(printed = true) {
    const { db } = createCapturingKysely()
    const compiled = buildPulseMergeStatement({
      viewId: VIEW_ID,
      secretHash,
      activeSeconds: 12,
      tabSeconds: 14,
      maxScrollPercent: 50,
      printed,
    }).compile(db)
    return { text: normalizeSql(compiled.sql), parameters: compiled.parameters }
  }

  function boundedReport(placeholder: string): string {
    return `least(${placeholder}::int, ${ageSeconds} + ${QUOTE_VIEW_AGE_SLACK_SECONDS}, ${QUOTE_VIEW_COUNTER_CAP_SECONDS})`
  }

  test('binds every client value as a parameter in statement order', () => {
    const { text, parameters } = compilePulse()
    expect(parameters).toEqual([12, 14, 12, 50, true, 12, VIEW_ID, secretHash])
    expect(text).not.toContain(VIEW_ID)
    expect(text).not.toContain(secretHash)
    expect(compilePulse(false).parameters[4]).toBe(false)
  })

  test('updates only the visit addressed by id and secret hash, joined to its own settings row', () => {
    const { text } = compilePulse()
    expect(text.startsWith('update sales_quote_views as v set ')).toBe(true)
    expect(text).toContain('from sales_quote_customer_settings as s where v.id = $7::uuid and v.secret_hash = $8')
    expect(text).toContain('and s.tenant_id = v.tenant_id and s.organization_id = v.organization_id')
    expect(text.endsWith('returning v.id')).toBe(true)
  })

  test('requires an active mode and a recording rule the current mode still allows', () => {
    const { text } = compilePulse()
    expect(text).toContain("and s.tracking_mode <> 'off'")
    expect(text).toContain("and (v.recording_mode = 'consent' or s.tracking_mode = 'notice')")
  })

  test('rejects visits older than 4 h or not pulsed within 30 min', () => {
    const { text } = compilePulse()
    expect(QUOTE_VIEW_MAX_AGE_SECONDS).toBe(14_400)
    expect(QUOTE_VIEW_EXPIRY_SECONDS).toBe(1_800)
    expect(text).toContain(`and v.started_at > now() - make_interval(secs => ${QUOTE_VIEW_MAX_AGE_SECONDS})`)
    expect(text).toContain(`and v.last_pulse_at > now() - make_interval(secs => ${QUOTE_VIEW_EXPIRY_SECONDS})`)
  })

  test('requires the quote to be sent and not deleted in the same scope', () => {
    const { text } = compilePulse()
    expect(text).toContain(
      'and exists ( select 1 from sales_quotes as q where q.id = v.quote_id and q.tenant_id = v.tenant_id and q.organization_id = v.organization_id and q.sent_at is not null and q.deleted_at is null )',
    )
  })

  test('stops on the own-channel objection of the viewer and on a public-link objection for portal visits', () => {
    const { text } = compilePulse()
    expect(text).toContain(
      'and not exists ( select 1 from sales_quote_view_objections as o where o.quote_id = v.quote_id and o.channel = v.channel and o.customer_user_id is not distinct from v.customer_user_id )',
    )
    expect(text).toContain(
      "and ( v.channel <> 'portal' or not exists ( select 1 from sales_quote_view_objections as po where po.quote_id = v.quote_id and po.channel = 'public_link' and po.customer_user_id is null ) )",
    )
  })

  test('bounds reported counters by the visit age plus 15 s and the 4 h cap and never decreases them', () => {
    const { text } = compilePulse()
    expect(QUOTE_VIEW_AGE_SLACK_SECONDS).toBe(15)
    expect(QUOTE_VIEW_COUNTER_CAP_SECONDS).toBe(14_400)
    const mergedActive = (placeholder: string) => `greatest(v.active_seconds, ${boundedReport(placeholder)})`
    expect(text).toContain(`set active_seconds = ${mergedActive('$1')},`)
    expect(text).toContain(`tab_seconds = greatest(v.tab_seconds, ${boundedReport('$2')}, ${mergedActive('$3')}),`)
  })

  test('keeps the deepest scroll capped at 100, the first print time and moves last_active_at only on growth', () => {
    const { text } = compilePulse()
    expect(text).toContain('max_scroll_percent = least(100, greatest(v.max_scroll_percent, $4::int)),')
    expect(text).toContain('printed_at = case when $5::boolean then coalesce(v.printed_at, now()) else v.printed_at end,')
    expect(text).toContain(
      `last_active_at = case when greatest(v.active_seconds, ${boundedReport('$6')}) > v.active_seconds then now() else v.last_active_at end,`,
    )
    expect(text).toContain('last_pulse_at = now(), updated_at = now()')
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
