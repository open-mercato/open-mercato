import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { sql, type Kysely, type RawBuilder } from 'kysely'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { hashAuthToken } from '../../auth/lib/tokenHash'
import {
  SalesQuoteCustomerSettings,
  SalesQuoteView,
  type SalesQuoteTrackingMode,
  type SalesQuoteViewChannel,
  type SalesQuoteViewRecordingMode,
} from '../data/entities'
import { QUOTE_VIEW_RETENTION_DEFAULT_DAYS, QUOTE_VIEW_START_COUNTER_CAP_SECONDS } from '../data/validators'
import { isOwnStaffViewer } from './quoteViewClassifier'

export type QuoteViewTrackingMode = SalesQuoteTrackingMode

export type PublicViewTrackingBlock = {
  mode: QuoteViewTrackingMode
  controllerName: string
  privacyPolicyUrl: string | null
  retentionDays: number
  objected: boolean
}

export const QUOTE_VIEW_READ_THRESHOLD_SECONDS = 3
export const QUOTE_VIEW_PULSE_SECONDS = 10
export const QUOTE_VIEW_START_MAX_SECONDS = QUOTE_VIEW_START_COUNTER_CAP_SECONDS
export const QUOTE_VIEW_COUNTER_CAP_SECONDS = 14_400
export const QUOTE_VIEW_AGE_SLACK_SECONDS = 15
export const QUOTE_VIEW_MAX_AGE_SECONDS = 14_400
export const QUOTE_VIEW_EXPIRY_SECONDS = 1_800
export const QUOTE_VIEW_OPEN_WINDOW_SECONDS = 1_800
export const QUOTE_VIEW_VIEWING_NOW_SECONDS = 40
export const MAX_VISITS_PER_QUOTE = 500
export const QUOTE_VIEW_DEFAULT_RETENTION_DAYS = QUOTE_VIEW_RETENTION_DEFAULT_DAYS
export const QUOTE_VIEW_LOCK_WAIT_MS = 2_000
export const QUOTE_VIEW_SECRET_BYTES = 32

export const SALES_QUOTE_VIEWS_COLUMNS = [
  'id',
  'tenant_id',
  'organization_id',
  'quote_id',
  'order_id',
  'channel',
  'customer_user_id',
  'viewer_label',
  'viewer_person_entity_id',
  'recording_mode',
  'secret_hash',
  'started_at',
  'last_pulse_at',
  'last_active_at',
  'active_seconds',
  'tab_seconds',
  'max_scroll_percent',
  'printed_at',
  'created_at',
  'updated_at',
] as const

export const SALES_QUOTE_VIEW_OBJECTIONS_COLUMNS = [
  'id',
  'tenant_id',
  'organization_id',
  'quote_id',
  'channel',
  'customer_user_id',
  'created_at',
] as const

export type QuoteViewScope = { tenantId: string; organizationId: string }

export type QuoteViewCounters = {
  activeSeconds: number
  tabSeconds: number
  maxScrollPercent: number
}

export type EffectiveQuoteCustomerSettings = {
  settingsId: string | null
  trackingMode: QuoteViewTrackingMode
  retentionDays: number
  privacyPolicyUrl: string | null
  portalLinksEnabled: boolean
  updatedAt: Date | null
}

export function quoteViewLockKey(quoteId: string): string {
  return `sales_quote_view:${quoteId}`
}

export function generateQuoteViewSecret(): string {
  return randomBytes(QUOTE_VIEW_SECRET_BYTES).toString('base64url')
}

export function hashQuoteViewSecret(secret: string): string {
  return hashAuthToken(secret)
}

export function quoteViewSecretMatches(secret: string, storedHash: string): boolean {
  const computed = Buffer.from(hashQuoteViewSecret(secret))
  const stored = Buffer.from(storedHash)
  if (computed.length !== stored.length) return false
  return timingSafeEqual(computed, stored)
}

export function clampStartCounters(
  input: QuoteViewCounters,
  now: Date,
): QuoteViewCounters & { startedAt: Date } {
  const tabSeconds = Math.max(0, Math.min(Math.floor(input.tabSeconds), QUOTE_VIEW_START_MAX_SECONDS))
  const activeSeconds = Math.max(0, Math.min(Math.floor(input.activeSeconds), tabSeconds))
  const maxScrollPercent = Math.max(0, Math.min(Math.floor(input.maxScrollPercent), 100))
  return {
    activeSeconds,
    tabSeconds,
    maxScrollPercent,
    startedAt: new Date(now.getTime() - tabSeconds * 1000),
  }
}

export function mergePulseCounters(
  current: QuoteViewCounters,
  reported: QuoteViewCounters,
  ageSeconds: number,
): QuoteViewCounters & { activeIncreased: boolean } {
  const bound = Math.min(Math.ceil(ageSeconds) + QUOTE_VIEW_AGE_SLACK_SECONDS, QUOTE_VIEW_COUNTER_CAP_SECONDS)
  const activeSeconds = Math.max(current.activeSeconds, Math.min(reported.activeSeconds, bound))
  const tabSeconds = Math.max(current.tabSeconds, Math.min(reported.tabSeconds, bound), activeSeconds)
  const maxScrollPercent = Math.min(100, Math.max(current.maxScrollPercent, reported.maxScrollPercent))
  return { activeSeconds, tabSeconds, maxScrollPercent, activeIncreased: activeSeconds > current.activeSeconds }
}

export type QuoteViewPulseGateState = {
  trackingMode: QuoteViewTrackingMode | null
  recordingMode: SalesQuoteViewRecordingMode
  channel: SalesQuoteViewChannel
  ageSeconds: number
  secondsSinceLastPulse: number
  quoteSent: boolean
  objectionForVisit: boolean
  publicLinkObjection: boolean
}

export function isPulseAccepted(state: QuoteViewPulseGateState): boolean {
  if (!state.trackingMode || state.trackingMode === 'off') return false
  if (state.recordingMode !== 'consent' && state.trackingMode !== 'notice') return false
  if (state.ageSeconds >= QUOTE_VIEW_MAX_AGE_SECONDS) return false
  if (state.secondsSinceLastPulse >= QUOTE_VIEW_EXPIRY_SECONDS) return false
  if (!state.quoteSent) return false
  if (state.objectionForVisit) return false
  if (state.channel === 'portal' && state.publicLinkObjection) return false
  return true
}

export type QuoteViewPulseStatementInput = QuoteViewCounters & {
  viewId: string
  secretHash: string
  printed: boolean
}

const ageSecondsExpression = sql`ceil(extract(epoch from (now() - v.started_at)))::int`

function boundedReportedExpression(reported: number): RawBuilder<number> {
  return sql<number>`least(${reported}::int, ${ageSecondsExpression} + ${sql.lit(QUOTE_VIEW_AGE_SLACK_SECONDS)}, ${sql.lit(QUOTE_VIEW_COUNTER_CAP_SECONDS)})`
}

export function buildPulseMergeStatement(input: QuoteViewPulseStatementInput): RawBuilder<{ id: string }> {
  const mergedActive = sql`greatest(v.active_seconds, ${boundedReportedExpression(input.activeSeconds)})`
  return sql<{ id: string }>`
    update sales_quote_views as v
    set
      active_seconds = ${mergedActive},
      tab_seconds = greatest(v.tab_seconds, ${boundedReportedExpression(input.tabSeconds)}, ${mergedActive}),
      max_scroll_percent = least(100, greatest(v.max_scroll_percent, ${input.maxScrollPercent}::int)),
      printed_at = case when ${input.printed}::boolean then coalesce(v.printed_at, now()) else v.printed_at end,
      last_active_at = case when ${mergedActive} > v.active_seconds then now() else v.last_active_at end,
      last_pulse_at = now(),
      updated_at = now()
    from sales_quote_customer_settings as s
    where v.id = ${input.viewId}::uuid
      and v.secret_hash = ${input.secretHash}
      and s.tenant_id = v.tenant_id
      and s.organization_id = v.organization_id
      and s.tracking_mode <> 'off'
      and (v.recording_mode = 'consent' or s.tracking_mode = 'notice')
      and v.started_at > now() - make_interval(secs => ${sql.lit(QUOTE_VIEW_MAX_AGE_SECONDS)})
      and v.last_pulse_at > now() - make_interval(secs => ${sql.lit(QUOTE_VIEW_EXPIRY_SECONDS)})
      and exists (
        select 1 from sales_quotes as q
        where q.id = v.quote_id
          and q.tenant_id = v.tenant_id
          and q.organization_id = v.organization_id
          and q.sent_at is not null
          and q.deleted_at is null
      )
      and not exists (
        select 1 from sales_quote_view_objections as o
        where o.quote_id = v.quote_id
          and o.channel = v.channel
          and o.customer_user_id is not distinct from v.customer_user_id
      )
      and (
        v.channel <> 'portal'
        or not exists (
          select 1 from sales_quote_view_objections as po
          where po.quote_id = v.quote_id
            and po.channel = 'public_link'
            and po.customer_user_id is null
        )
      )
    returning v.id
  `
}

function kysely(em: EntityManager): Kysely<Record<string, never>> {
  return em.getKysely<Record<string, never>>()
}

export async function applyQuoteViewPulse(em: EntityManager, input: QuoteViewPulseStatementInput): Promise<boolean> {
  const result = await buildPulseMergeStatement(input).execute(kysely(em))
  return result.rows.length > 0
}

export async function loadQuoteCustomerSettings(
  em: EntityManager,
  scope: QuoteViewScope,
): Promise<EffectiveQuoteCustomerSettings> {
  const row = await findOneWithDecryption(
    em,
    SalesQuoteCustomerSettings,
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
    {},
    scope,
  )
  return toEffectiveSettings(row)
}

export function toEffectiveSettings(row: SalesQuoteCustomerSettings | null): EffectiveQuoteCustomerSettings {
  if (!row) {
    return {
      settingsId: null,
      trackingMode: 'off',
      retentionDays: QUOTE_VIEW_DEFAULT_RETENTION_DAYS,
      privacyPolicyUrl: null,
      portalLinksEnabled: false,
      updatedAt: null,
    }
  }
  return {
    settingsId: row.id,
    trackingMode: normalizeTrackingMode(row.trackingMode),
    retentionDays: row.retentionDays ?? QUOTE_VIEW_DEFAULT_RETENTION_DAYS,
    privacyPolicyUrl: row.privacyPolicyUrl ?? null,
    portalLinksEnabled: row.portalLinksEnabled === true,
    updatedAt: row.updatedAt ?? null,
  }
}

export function normalizeTrackingMode(value: unknown): QuoteViewTrackingMode {
  return value === 'notice' || value === 'consent' ? value : 'off'
}

type PublicTrackingRow = {
  tracking_mode: string | null
  retention_days: number | null
  privacy_policy_url: string | null
  objected: boolean
}

export async function loadPublicViewTracking(params: {
  em: EntityManager
  request: Request
  auth: AuthContext
  quote: { id: string; tenantId: string; organizationId: string }
  controllerName: string
  container?: AwilixContainer
}): Promise<PublicViewTrackingBlock> {
  const { em, request, auth, quote, controllerName } = params
  const result = await sql<PublicTrackingRow>`
    select
      s.tracking_mode,
      s.retention_days,
      s.privacy_policy_url,
      exists (
        select 1 from sales_quote_view_objections as o
        where o.tenant_id = ${quote.tenantId}::uuid
          and o.organization_id = ${quote.organizationId}::uuid
          and o.quote_id = ${quote.id}::uuid
          and o.channel = 'public_link'
          and o.customer_user_id is null
      ) as objected
    from (select 1) as anchor
    left join sales_quote_customer_settings as s
      on s.tenant_id = ${quote.tenantId}::uuid
      and s.organization_id = ${quote.organizationId}::uuid
  `.execute(kysely(em))
  const row = result.rows[0]
  let mode = normalizeTrackingMode(row?.tracking_mode ?? null)
  if (mode !== 'off' && auth) {
    const container = params.container ?? (await createRequestContainer())
    const own = await isOwnStaffViewer({ auth, container, request, quote })
    if (own) mode = 'off'
  }
  return {
    mode,
    controllerName,
    privacyPolicyUrl: row?.privacy_policy_url ?? null,
    retentionDays: row?.retention_days ?? QUOTE_VIEW_DEFAULT_RETENTION_DAYS,
    objected: row?.objected === true,
  }
}

export type StartQuoteVisitInput = {
  quote: { id: string; tenantId: string; organizationId: string }
  channel: SalesQuoteViewChannel
  recordingMode: SalesQuoteViewRecordingMode
  counters: QuoteViewCounters
  printed: boolean
  customerUserId?: string | null
  viewerLabel?: string | null
  viewerPersonEntityId?: string | null
}

export type StartQuoteVisitOutcome =
  | { outcome: 'created'; viewId: string; secret: string; isFirstView: boolean }
  | { outcome: 'objected' }
  | { outcome: 'cap_reached' }

type StartGateRow = {
  objected: boolean
  visit_count: number
  db_now: Date | string
}

export function buildStartGateStatement(input: {
  quote: QuoteViewScope & { id: string }
  channel: SalesQuoteViewChannel
  customerUserId: string | null
}): RawBuilder<StartGateRow> {
  const { quote, channel, customerUserId } = input
  return sql<StartGateRow>`
    select
      exists (
        select 1 from sales_quote_view_objections as o
        where o.tenant_id = ${quote.tenantId}::uuid
          and o.organization_id = ${quote.organizationId}::uuid
          and o.quote_id = ${quote.id}::uuid
          and (
            (o.channel = 'public_link' and o.customer_user_id is null)
            or (o.channel = ${channel} and o.customer_user_id is not distinct from ${customerUserId}::uuid)
          )
      ) as objected,
      (
        select count(*)::int from sales_quote_views as v
        where v.tenant_id = ${quote.tenantId}::uuid
          and v.organization_id = ${quote.organizationId}::uuid
          and v.quote_id = ${quote.id}::uuid
      ) as visit_count,
      now() as db_now
  `
}

export async function startQuoteVisit(txEm: EntityManager, input: StartQuoteVisitInput): Promise<StartQuoteVisitOutcome> {
  const customerUserId = input.customerUserId ?? null
  const gate = await buildStartGateStatement({ quote: input.quote, channel: input.channel, customerUserId }).execute(
    kysely(txEm),
  )
  const row = gate.rows[0]
  if (!row || row.objected === true) return { outcome: 'objected' }
  const visitCount = Number(row.visit_count ?? 0)
  if (visitCount >= MAX_VISITS_PER_QUOTE) return { outcome: 'cap_reached' }
  const now = row.db_now instanceof Date ? row.db_now : new Date(row.db_now)
  const clamped = clampStartCounters(input.counters, now)
  const secret = generateQuoteViewSecret()
  const view = txEm.create(SalesQuoteView, {
    id: randomUUID(),
    tenantId: input.quote.tenantId,
    organizationId: input.quote.organizationId,
    quoteId: input.quote.id,
    orderId: null,
    channel: input.channel,
    customerUserId,
    viewerLabel: input.viewerLabel ?? null,
    viewerPersonEntityId: input.viewerPersonEntityId ?? null,
    recordingMode: input.recordingMode,
    secretHash: hashQuoteViewSecret(secret),
    startedAt: clamped.startedAt,
    lastPulseAt: now,
    lastActiveAt: now,
    activeSeconds: clamped.activeSeconds,
    tabSeconds: clamped.tabSeconds,
    maxScrollPercent: clamped.maxScrollPercent,
    printedAt: input.printed ? now : null,
    createdAt: now,
    updatedAt: now,
  })
  await txEm.persist(view).flush()
  return { outcome: 'created', viewId: view.id, secret, isFirstView: visitCount === 0 }
}

export type QuoteViewObjectionTarget = QuoteViewScope & {
  quoteId: string
  channel: SalesQuoteViewChannel
  customerUserId: string | null
}

export function buildInsertObjectionStatement(target: QuoteViewObjectionTarget): RawBuilder<Record<string, never>> {
  return sql<Record<string, never>>`
    insert into sales_quote_view_objections (tenant_id, organization_id, quote_id, channel, customer_user_id, created_at)
    values (
      ${target.tenantId}::uuid,
      ${target.organizationId}::uuid,
      ${target.quoteId}::uuid,
      ${target.channel},
      ${target.customerUserId}::uuid,
      now()
    )
    on conflict do nothing
  `
}

export function buildDeleteOpenVisitsStatement(target: QuoteViewObjectionTarget): RawBuilder<{ count: number }> {
  const channelPredicate =
    target.channel === 'public_link'
      ? sql`true`
      : sql`v.channel = ${target.channel} and v.customer_user_id is not distinct from ${target.customerUserId}::uuid`
  return sql<{ count: number }>`
    with deleted as (
      delete from sales_quote_views as v
      where v.tenant_id = ${target.tenantId}::uuid
        and v.organization_id = ${target.organizationId}::uuid
        and v.quote_id = ${target.quoteId}::uuid
        and v.last_pulse_at > now() - make_interval(secs => ${sql.lit(QUOTE_VIEW_OPEN_WINDOW_SECONDS)})
        and ${channelPredicate}
      returning 1
    )
    select count(*)::int as count from deleted
  `
}

export async function storeObjectionAndDiscardOpenVisits(
  txEm: EntityManager,
  target: QuoteViewObjectionTarget,
): Promise<number> {
  const db = kysely(txEm)
  await buildInsertObjectionStatement(target).execute(db)
  const deleted = await buildDeleteOpenVisitsStatement(target).execute(db)
  return Number(deleted.rows[0]?.count ?? 0)
}

export type QuoteViewDiscardTarget = QuoteViewScope & {
  id: string
  quoteId: string
  channel: SalesQuoteViewChannel
  customerUserId: string | null
  secretHash: string
}

type QuoteViewDiscardRow = {
  id: string
  tenant_id: string
  organization_id: string
  quote_id: string
  channel: string
  customer_user_id: string | null
  secret_hash: string
}

export function buildFindQuoteViewForDiscardStatement(viewId: string): RawBuilder<QuoteViewDiscardRow> {
  return sql<QuoteViewDiscardRow>`
    select v.id, v.tenant_id, v.organization_id, v.quote_id, v.channel, v.customer_user_id, v.secret_hash
    from sales_quote_views as v
    where v.id = ${viewId}::uuid
    limit 1
  `
}

export async function findQuoteViewForDiscard(em: EntityManager, viewId: string): Promise<QuoteViewDiscardTarget | null> {
  const result = await buildFindQuoteViewForDiscardStatement(viewId).execute(kysely(em))
  const row = result.rows[0]
  if (!row) return null
  return {
    id: row.id,
    tenantId: row.tenant_id,
    organizationId: row.organization_id,
    quoteId: row.quote_id,
    channel: row.channel === 'portal' ? 'portal' : 'public_link',
    customerUserId: row.customer_user_id ?? null,
    secretHash: row.secret_hash,
  }
}

export type QuoteViewDocumentKind = 'quote' | 'order'

export type QuoteViewSummary = {
  visitCount: number
  firstViewedAt: string | null
  lastViewedAt: string | null
  totalActiveSeconds: number
  totalTabSeconds: number
  maxScrollPercent: number
  printedCount: number
  viewingNow: boolean
  objectionCount: number
}

type SummaryRow = {
  visit_count: number | string | null
  first_viewed_at: Date | string | null
  last_viewed_at: Date | string | null
  total_active_seconds: number | string | null
  total_tab_seconds: number | string | null
  max_scroll_percent: number | string | null
  printed_count: number | string | null
  viewing_now: boolean | null
}

function documentPredicate(documentKind: QuoteViewDocumentKind, documentId: string) {
  return documentKind === 'order'
    ? sql`(v.quote_id = ${documentId}::uuid or v.order_id = ${documentId}::uuid)`
    : sql`v.quote_id = ${documentId}::uuid`
}

export function buildSummaryStatement(input: QuoteViewScope & {
  documentKind: QuoteViewDocumentKind
  documentId: string
}): RawBuilder<SummaryRow> {
  return sql<SummaryRow>`
    select
      count(*)::int as visit_count,
      min(v.started_at) as first_viewed_at,
      max(v.last_pulse_at) as last_viewed_at,
      coalesce(sum(v.active_seconds), 0)::bigint as total_active_seconds,
      coalesce(sum(v.tab_seconds), 0)::bigint as total_tab_seconds,
      coalesce(max(v.max_scroll_percent), 0)::int as max_scroll_percent,
      count(v.printed_at)::int as printed_count,
      coalesce(bool_or(v.last_active_at > now() - make_interval(secs => ${sql.lit(QUOTE_VIEW_VIEWING_NOW_SECONDS)})), false) as viewing_now
    from sales_quote_views as v
    where v.tenant_id = ${input.tenantId}::uuid
      and v.organization_id = ${input.organizationId}::uuid
      and ${documentPredicate(input.documentKind, input.documentId)}
  `
}

function toIsoOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

export async function loadQuoteViewSummary(
  em: EntityManager,
  input: QuoteViewScope & { documentKind: QuoteViewDocumentKind; documentId: string },
): Promise<QuoteViewSummary> {
  const db = kysely(em)
  const summary = await buildSummaryStatement(input).execute(db)
  const row = summary.rows[0]
  let objectionCount = 0
  if (input.documentKind === 'quote') {
    const objections = await sql<{ count: number }>`
      select count(*)::int as count from sales_quote_view_objections as o
      where o.tenant_id = ${input.tenantId}::uuid
        and o.organization_id = ${input.organizationId}::uuid
        and o.quote_id = ${input.documentId}::uuid
    `.execute(db)
    objectionCount = Number(objections.rows[0]?.count ?? 0)
  }
  return {
    visitCount: Number(row?.visit_count ?? 0),
    firstViewedAt: toIsoOrNull(row?.first_viewed_at),
    lastViewedAt: toIsoOrNull(row?.last_viewed_at),
    totalActiveSeconds: Number(row?.total_active_seconds ?? 0),
    totalTabSeconds: Number(row?.total_tab_seconds ?? 0),
    maxScrollPercent: Number(row?.max_scroll_percent ?? 0),
    printedCount: Number(row?.printed_count ?? 0),
    viewingNow: row?.viewing_now === true,
    objectionCount,
  }
}

export function serializeQuoteViewItem(view: SalesQuoteView) {
  return {
    id: view.id,
    channel: view.channel,
    startedAt: view.startedAt.toISOString(),
    lastPulseAt: view.lastPulseAt.toISOString(),
    activeSeconds: view.activeSeconds,
    tabSeconds: view.tabSeconds,
    maxScrollPercent: view.maxScrollPercent,
    printedAt: view.printedAt ? view.printedAt.toISOString() : null,
    viewerLabel: view.viewerLabel ?? null,
  }
}
