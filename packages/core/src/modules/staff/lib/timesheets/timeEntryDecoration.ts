/**
 * The consulting-suite response fields on a time-entry row.
 *
 * This used to be a route-private `hooks.afterList` on
 * `/api/staff/timesheets/time-entries`, which made it invisible to the extension
 * system: a third-party enricher for `staff:staff_time_entry` could not see what
 * the hook had already added, and could not compose with it. The logic lives here so
 * the declared enricher in `data/enrichers.ts` owns it and the route keeps only its
 * deprecated wrapper.
 *
 * Money is ADDED for a caller holding `staff.timesheets.rates.view` and is absent
 * for everyone else — `cost`, `currencyCode` and the stored rate override are absent
 * from the payload rather than blanked, which is the module-wide rule
 * (`staff/AGENTS.md` → ACL feature IDs).
 *
 * **The addition is the whole gate, and that is deliberate.** The list route's
 * projection does not select `rate_override_amount` or `rate_currency_code` at all,
 * so an unentitled caller's response carries no money for the same reason a
 * `SELECT` that never named the column carries none. Stripping money after the fact
 * only holds while the stripper runs, and this decoration runs as a NON-critical
 * response enricher: `enricher-runner.ts` leaves the items untouched when one times
 * out or throws, so a subtractive gate here would fail OPEN under load. Reading the
 * two columns here, only for an entitled caller, is fail-closed by construction.
 */

import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { localizedStaffNames } from '../time-tracking/localizedNames'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { StaffTeamMember, StaffTimeEntry, StaffTimeReportEntry, StaffTimeEntryTag, StaffTimeProject, StaffTimeTag } from '../../data/entities'
import { DEFAULT_STAFF_AMOUNT_DECIMAL_PLACES, entryAmountExact } from '../time-tracking/cost'
import { decimalToNumber } from '@open-mercato/shared/lib/decimal'
import { resolveCurrencyDecimalPlaces } from '@open-mercato/shared/lib/currencyPrecision'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

export type TimeEntryTagSummary = {
  id: string
  slug: string
  label: string
  color: string | null
}

export type TimeEntryDecorationScope = {
  em: EntityManager
  tenantId: string | null
  organizationId: string | null
  canSeeRates: boolean
  /** Resolves each currency's decimals for `cost`; without it amounts round to 2. */
  container?: Parameters<typeof resolveCurrencyDecimalPlaces>[0]
  /** Called with a decoration failure; the rows themselves are already correct and scoped. */
  onError?: (err: unknown) => void
}

function isOverlayContainer(container: TimeEntryDecorationScope['container']): container is AwilixContainer {
  return Boolean(container && 'createScope' in container)
}

type EntryRow = Record<string, unknown>

const FIELD = {
  id: ['id', 'id'],
  staffMemberId: ['staff_member_id', 'staffMemberId'],
  roundedMinutes: ['rounded_minutes', 'roundedMinutes'],
  notes: ['notes', 'notes'],
  timeProjectId: ['time_project_id', 'timeProjectId'],
  isBillable: ['is_billable', 'isBillable'],
  rateOverrideAmount: ['rate_override_amount', 'rateOverrideAmount'],
  rateCurrencyCode: ['rate_currency_code', 'rateCurrencyCode'],
  lockedReportId: ['locked_report_id', 'lockedReportId'],
} as const

function readValue(row: EntryRow, field: readonly [string, string]): unknown {
  const snake = row[field[0]]
  if (snake !== undefined) return snake
  return row[field[1]]
}

function toNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function toNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function toBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value
  if (value === 'true' || value === 1) return true
  if (value === 'false' || value === 0) return false
  return fallback
}

async function loadEntryTags(
  em: EntityManager,
  entryIds: string[],
  tenantId: string,
  organizationId: string,
  container?: AwilixContainer,
): Promise<Map<string, TimeEntryTagSummary[]>> {
  const byEntryId = new Map<string, TimeEntryTagSummary[]>()
  if (entryIds.length === 0) return byEntryId
  const assignments = await em.find(StaffTimeEntryTag, {
    timeEntryId: { $in: entryIds },
    tenantId,
    organizationId,
  })
  if (assignments.length === 0) return byEntryId
  const tags = await em.find(StaffTimeTag, {
    id: { $in: Array.from(new Set(assignments.map((row) => row.tagId))) },
    tenantId,
    organizationId,
    deletedAt: null,
  })
  const labels = await localizedStaffNames({ tenantId, organizationId, container }, 'staff_time_tag', tags.map((tag) => [tag.id, tag.label]))
  const tagById = new Map(tags.map((tag) => [tag.id, tag]))
  for (const assignment of assignments) {
    const tag = tagById.get(assignment.tagId)
    if (!tag) continue
    const list = byEntryId.get(assignment.timeEntryId) ?? []
    list.push({ id: tag.id, slug: tag.slug, label: labels.get(tag.id) ?? tag.label, color: tag.color ?? null })
    byEntryId.set(assignment.timeEntryId, list)
  }
  return byEntryId
}

/**
 * The two money columns the list projection deliberately does not select, read back
 * only for a caller entitled to them. The rate override keeps the `numeric` string
 * MikroORM hands back, so the wire format of `rate_override_amount` is the one the
 * published response schema always documented.
 */
type EntryMoney = { frozen?: StaffTimeReportEntry; rateOverrideAmount: string | number | null; rateCurrencyCode: string | null }

async function loadEntryMoney(
  em: EntityManager,
  entryIds: string[],
  tenantId: string,
  organizationId: string,
): Promise<Map<string, EntryMoney>> {
  const byId = new Map<string, EntryMoney>()
  if (entryIds.length === 0) return byId
  const entries = await em.find(StaffTimeEntry, {
    id: { $in: entryIds },
    tenantId,
    organizationId,
  })
  const locked = entries.filter((entry) => entry.lockedReportId)
  const snapshots = locked.length ? await em.find(StaffTimeReportEntry, {
    tenantId, organizationId, timeEntryId: { $in: locked.map((entry) => entry.id) },
  }) : []
  const byEntryReport = new Map(snapshots.map((row) => [row.timeEntryId + ':' + row.reportId, row]))
  for (const entry of entries) {
    byId.set(entry.id, {
      frozen: byEntryReport.get(entry.id + ':' + entry.lockedReportId),
      rateOverrideAmount: entry.rateOverrideAmount ?? null,
      rateCurrencyCode: entry.rateCurrencyCode ?? null,
    })
  }
  return byId
}

type ProjectMoney = { hourlyRate: string | null; currencyCode: string | null }

async function loadProjectMoney(
  em: EntityManager,
  projectIds: string[],
  tenantId: string,
  organizationId: string,
): Promise<Map<string, ProjectMoney>> {
  const byId = new Map<string, ProjectMoney>()
  if (projectIds.length === 0) return byId
  const projects = await em.find(StaffTimeProject, {
    id: { $in: projectIds },
    tenantId,
    organizationId,
    deletedAt: null,
  })
  for (const project of projects) {
    byId.set(project.id, {
      hourlyRate: project.hourlyRate ?? null,
      currencyCode: toNullableString(project.currencyCode),
    })
  }
  return byId
}

async function loadCurrencyDecimalPlaces(
  container: TimeEntryDecorationScope['container'],
  currencyCodes: readonly (string | null)[],
  tenantId: string,
  organizationId: string,
): Promise<Record<string, number>> {
  if (!container) return {}
  const codes = Array.from(new Set(currencyCodes.filter((code): code is string => Boolean(code))))
  const resolved = await Promise.all(
    codes.map(async (code) => {
      const decimalPlaces = await resolveCurrencyDecimalPlaces(container, { code, tenantId, organizationId })
      return [code, decimalPlaces ?? DEFAULT_STAFF_AMOUNT_DECIMAL_PLACES] as const
    }),
  )
  return Object.fromEntries(resolved)
}

async function loadStaffMemberNames(
  em: EntityManager,
  staffMemberIds: string[],
  tenantId: string,
  organizationId: string,
  container?: AwilixContainer,
): Promise<Map<string, string>> {
  const byId = new Map<string, string>()
  if (staffMemberIds.length === 0) return byId
  const scope = { tenantId, organizationId }
  const members = await findWithDecryption(
    em,
    StaffTeamMember,
    {
      id: { $in: staffMemberIds },
      tenantId,
      organizationId,
      deletedAt: null,
    },
    undefined,
    scope,
  )
  const names = await localizedStaffNames({ ...scope, container }, 'staff_team_member', members.map((member) => [member.id, member.displayName]))
  for (const member of members) {
    const displayName = toNullableString(names.get(member.id))?.trim()
    if (displayName) byId.set(member.id, displayName)
  }
  return byId
}

/**
 * Decorates the given rows IN PLACE. Callers that must not touch their input pass
 * shallow copies — which is what the enricher does, so its contract stays additive.
 */
export async function decorateTimeEntryRows(
  rows: EntryRow[],
  scope: TimeEntryDecorationScope,
): Promise<void> {
  if (rows.length === 0) return

  const { tenantId, organizationId, canSeeRates } = scope
  const overlayContainer = isOverlayContainer(scope.container) ? scope.container : undefined
  let tagsByEntryId = new Map<string, TimeEntryTagSummary[]>()
  let memberNamesById = new Map<string, string>()
  let moneyByEntryId = new Map<string, EntryMoney>()
  let moneyByProjectId = new Map<string, ProjectMoney>()
  let decimalPlacesByCurrency: Record<string, number> = {}

  if (tenantId && organizationId) {
    // Isolate read-only decoration queries (tags, optional rates, +1 batched staff_team_members lookup)
    // from the caller's unit-of-work identity map.
    const em = scope.em.fork()
    const staffMemberIds = Array.from(
      new Set(
        rows
          .map((row) => readValue(row, FIELD.staffMemberId))
          .filter((value): value is string => typeof value === 'string' && value.length > 0),
      ),
    )
    if (staffMemberIds.length > 0) {
      try {
        memberNamesById = await loadStaffMemberNames(em, staffMemberIds, tenantId, organizationId, overlayContainer)
      } catch (err) {
        getTelemetryRuntime()?.reportError(err, { module: 'staff', code: 'staff.time_entry_member_names_failed' })
        scope.onError?.(err)
      }
    }
    try {
      const entryIds = rows
        .map((row) => readValue(row, FIELD.id))
        .filter((value): value is string => typeof value === 'string')
      tagsByEntryId = await loadEntryTags(em, entryIds, tenantId, organizationId, overlayContainer)
      if (canSeeRates) {
        moneyByEntryId = await loadEntryMoney(em, entryIds, tenantId, organizationId)
        const projectIds = Array.from(
          new Set(
            rows
              .map((row) => readValue(row, FIELD.timeProjectId))
              .filter((value): value is string => typeof value === 'string'),
          ),
        )
        moneyByProjectId = await loadProjectMoney(em, projectIds, tenantId, organizationId)
        decimalPlacesByCurrency = await loadCurrencyDecimalPlaces(
          scope.container,
          [
            ...Array.from(moneyByEntryId.values(), (money) => money.rateCurrencyCode),
            ...Array.from(moneyByProjectId.values(), (money) => money.currencyCode),
          ],
          tenantId,
          organizationId,
        )
      }
    } catch (err) {
      // A decoration failure must not fail the list; the entry rows themselves are
      // already correct and scoped.
      scope.onError?.(err)
    }
  }

  for (const row of rows) {
    const entryId = readValue(row, FIELD.id)
    const staffMemberId = readValue(row, FIELD.staffMemberId)
    const lockedReportId = toNullableString(readValue(row, FIELD.lockedReportId))
    const roundedMinutes = toNullableNumber(readValue(row, FIELD.roundedMinutes))
    const isBillable = toBoolean(readValue(row, FIELD.isBillable), true)

    // The published alias: same value, second name, both keys returned.
    row.description = toNullableString(readValue(row, FIELD.notes))
    row.roundedMinutes = roundedMinutes
    row.isLocked = lockedReportId !== null
    row.lockedReportId = lockedReportId
    row.tags = typeof entryId === 'string' ? tagsByEntryId.get(entryId) ?? [] : []
    row.staffMemberName =
      typeof staffMemberId === 'string' && staffMemberId.length > 0
        ? memberNamesById.get(staffMemberId) ?? null
        : null

    if (!canSeeRates) {
      // Belt and braces: the projection selects neither column, so there is
      // normally nothing here to remove. A caller that assembled the row itself
      // still loses the money keys rather than passing them through.
      delete row[FIELD.rateOverrideAmount[0]]
      delete row[FIELD.rateOverrideAmount[1]]
      delete row[FIELD.rateCurrencyCode[0]]
      delete row[FIELD.rateCurrencyCode[1]]
      continue
    }

    const projectId = readValue(row, FIELD.timeProjectId)
    const money = typeof projectId === 'string' ? moneyByProjectId.get(projectId) : undefined
    const stored = typeof entryId === 'string' ? moneyByEntryId.get(entryId) : undefined
    const rateOverrideAmount = stored
      ? stored.rateOverrideAmount
      : (readValue(row, FIELD.rateOverrideAmount) as string | number | null | undefined) ?? null
    const rateCurrencyCode = stored
      ? stored.rateCurrencyCode
      : toNullableString(readValue(row, FIELD.rateCurrencyCode))

    row[FIELD.rateOverrideAmount[0]] = rateOverrideAmount
    row[FIELD.rateCurrencyCode[0]] = rateCurrencyCode
    const currencyCode = stored?.frozen?.frozenCurrencyCode ?? toNullableString(rateCurrencyCode) ?? money?.currencyCode ?? null
    row.currencyCode = currencyCode
    // A non-billable entry has no price at all — `null`, never `0`, which would
    // read as free work rather than work that is out of scope.
    const cost = lockedReportId ? stored?.frozen?.frozenAmount ?? null : entryAmountExact(
      {
        isBillable,
        roundedMinutes: roundedMinutes ?? toNullableNumber(row.duration_minutes ?? row.durationMinutes) ?? 0,
        rateOverrideAmount,
      },
      { hourlyRate: money?.hourlyRate ?? null },
      tenantId && organizationId ? { tenantId, organizationId } : null,
      (currencyCode ? decimalPlacesByCurrency[currencyCode] : undefined) ?? DEFAULT_STAFF_AMOUNT_DECIMAL_PLACES,
    )
    row.cost = cost === null ? null : decimalToNumber(cost)
    row.costExact = cost
  }
}
