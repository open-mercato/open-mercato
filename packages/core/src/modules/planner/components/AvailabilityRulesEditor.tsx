"use client"

import * as React from 'react'
import { z } from 'zod'
import { ScheduleView, type ScheduleItem, type ScheduleRange, type ScheduleSlot, type ScheduleViewMode } from '@open-mercato/ui/backend/schedule'
import { Button } from '@open-mercato/ui/primitives/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { Input } from '@open-mercato/ui/primitives/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { loadAvailability } from './loadAvailability'
import { reanchorRule } from '../lib/availabilitySchedule'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { apiCallOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { createCrud, deleteCrud, updateCrud } from '@open-mercato/ui/backend/utils/crud'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Tabs, TabsList, TabsTrigger } from '@open-mercato/ui/primitives/tabs'
import { ComboboxInput, TimePicker } from '@open-mercato/ui/backend/inputs'
import { isClientModuleEnabled } from '@open-mercato/ui/backend/modules/isClientModuleEnabled'
import { DictionaryEntrySelect, type DictionarySelectLabels } from '@open-mercato/core/modules/dictionaries/components/DictionaryEntrySelect'
import {
  createUnavailabilityReasonEntry,
  loadUnavailabilityReasonEntries,
  localizeUnavailabilityReasonLabel,
  type UnavailabilityReasonEntry,
} from '@open-mercato/core/modules/planner/components/unavailabilityReasons'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { normalizeCrudServerError } from '@open-mercato/ui/backend/utils/serverErrors'
import { parseAvailabilityRuleWindow } from '@open-mercato/core/modules/planner/lib/availabilitySchedule'
import { deleteAvailabilityRuleSet } from '@open-mercato/core/modules/planner/lib/deleteAvailabilityRuleSet'
import { CrudForm, type CrudField } from '@open-mercato/ui/backend/CrudForm'
import { tourAnchorProps } from '@open-mercato/shared/lib/guided-tours/anchor'
import { Calendar, Clock, List, PencilLine, Plus, Trash2 } from 'lucide-react'
import { buildZonedWeeklyRrule } from '@open-mercato/core/modules/planner/lib/availabilityTimezone'
import {
  buildWeeklyPayload,
  parseTimeInput,
  resolveRuleSetSelectValue,
  resolveRuleWallWindow,
  requiresResetConfirmation,
  selectCustomRuleIdsToDelete,
  type TimeWindow,
} from './availabilityRulesEditorState'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveDisplayTimeZone } from '@open-mercato/ui/primitives/date-locale-settings'

const logger = createLogger('planner').child({ component: 'AvailabilityRulesEditor' })

type AvailabilitySubjectType = 'member' | 'resource' | 'ruleset'

type AvailabilityRule = {
  id: string
  subjectType: AvailabilitySubjectType
  subjectId: string
  timezone: string
  rrule: string
  exdates: string[]
  kind?: 'availability' | 'unavailability'
  note?: string | null
  unavailabilityReasonEntryId?: string | null
  unavailabilityReasonValue?: string | null
  createdAt?: string | null
  updatedAt?: string | null
  updated_at?: string | null
}

type AvailabilityRuleSet = {
  id: string
  name: string
  timezone: string
  updatedAt?: string | null
  updated_at?: string | null
}

export type AvailabilityBookedEvent = {
  id: string
  title: string
  startsAt: string | Date
  endsAt: string | Date
}

export type AvailabilityScheduleItemBuilder = (params: {
  availabilityRules: AvailabilityRule[]
  bookedEvents: AvailabilityBookedEvent[]
  translate: (key: string, fallback?: string) => string
}) => ScheduleItem[]

type ScheduleOverlayResult = { items: ScheduleItem[]; truncated: boolean }

type ScheduleOverlay = {
  load(range: ScheduleRange, signal: AbortSignal): Promise<ScheduleOverlayResult | null>
  labels: { loading: string; unavailable: string; partial: string }
}

export type AvailabilityRulesEditorProps = {
  subjectType: AvailabilitySubjectType
  subjectId: string
  labelPrefix: string
  mode?: 'availability' | 'unavailability'
  initialTimezone?: string
  rulesetId?: string | null
  rulesetUpdatedAt?: string | null
  onRulesetUpdated?: (next: { updatedAt: string; timezone: string }) => void
  onRulesetChange?: (rulesetId: string | null) => Promise<void>
  allowRuleSetDelete?: boolean
  buildScheduleItems: AvailabilityScheduleItemBuilder
  loadBookedEvents?: (range: ScheduleRange) => Promise<AvailabilityBookedEvent[]>
  scheduleOverlay?: ScheduleOverlay
  readOnly?: boolean
  allowUnavailability?: boolean
}

type RuleSetFormValues = {
  name: string
}
type WeeklyWindows = TimeWindow[][]

function withOptimisticLockForRule<T>(rule: AvailabilityRule, mutation: () => Promise<T>): Promise<T> {
  return withScopedApiRequestHeaders(buildOptimisticLockHeader(rule.updatedAt ?? rule.updated_at ?? null), mutation)
}

function withOptimisticLockForRuleSet<T>(ruleSet: AvailabilityRuleSet | null | undefined, mutation: () => Promise<T>): Promise<T> {
  return withScopedApiRequestHeaders(buildOptimisticLockHeader(ruleSet?.updatedAt ?? ruleSet?.updated_at ?? null), mutation)
}

/**
 * The date-specific replace endpoint mutates a subject/date aggregate that has
 * no single parent row, so its lock version is the latest `updated_at` of the
 * one-off rules being replaced (mirrors the command-side derivation). Returns
 * null when no existing rules back the date so the header is omitted (additive).
 */
function resolveDateSpecificLockToken(rules: AvailabilityRule[]): string | null {
  let latestMs = Number.NEGATIVE_INFINITY
  let latestIso: string | null = null
  for (const rule of rules) {
    const raw = rule.updatedAt ?? rule.updated_at ?? null
    if (!raw) continue
    const ms = Date.parse(raw)
    if (!Number.isFinite(ms) || ms <= latestMs) continue
    latestMs = ms
    latestIso = raw
  }
  return latestIso
}

function withOptimisticLockForDateSpecific<T>(rules: AvailabilityRule[], mutation: () => Promise<T>): Promise<T> {
  return withScopedApiRequestHeaders(buildOptimisticLockHeader(resolveDateSpecificLockToken(rules)), mutation)
}

const DAY_LABELS = [
  { code: 'SU', short: 'S', nameKey: 'schedule.weekday.sunday', fallback: 'Sunday' },
  { code: 'MO', short: 'M', nameKey: 'schedule.weekday.monday', fallback: 'Monday' },
  { code: 'TU', short: 'T', nameKey: 'schedule.weekday.tuesday', fallback: 'Tuesday' },
  { code: 'WE', short: 'W', nameKey: 'schedule.weekday.wednesday', fallback: 'Wednesday' },
  { code: 'TH', short: 'T', nameKey: 'schedule.weekday.thursday', fallback: 'Thursday' },
  { code: 'FR', short: 'F', nameKey: 'schedule.weekday.friday', fallback: 'Friday' },
  { code: 'SA', short: 'S', nameKey: 'schedule.weekday.saturday', fallback: 'Saturday' },
] as const

const DEFAULT_WINDOW: TimeWindow = { start: '09:00', end: '17:00' }

function resolveRuleReasonEntryId(rule?: AvailabilityRule | null): string | null {
  if (!rule) return null
  if (typeof rule.unavailabilityReasonEntryId === 'string' && rule.unavailabilityReasonEntryId.length) {
    return rule.unavailabilityReasonEntryId
  }
  const fallback = (rule as Record<string, unknown>).unavailability_reason_entry_id
  return typeof fallback === 'string' && fallback.length ? fallback : null
}

function resolveRuleReasonValue(rule?: AvailabilityRule | null): string | null {
  if (!rule) return null
  if (typeof rule.unavailabilityReasonValue === 'string' && rule.unavailabilityReasonValue.length) {
    return rule.unavailabilityReasonValue
  }
  const fallback = (rule as Record<string, unknown>).unavailability_reason_value
  return typeof fallback === 'string' && fallback.length ? fallback : null
}

function createDefaultWindow(): TimeWindow {
  return { ...DEFAULT_WINDOW }
}

function getDefaultWindowDurationMinutes(): number {
  const start = parseTimeInput(DEFAULT_WINDOW.start)
  const end = parseTimeInput(DEFAULT_WINDOW.end)
  if (!start || !end) return 60
  const minutes = end.hours * 60 + end.minutes - (start.hours * 60 + start.minutes)
  return Math.max(1, minutes)
}

function formatTimeFromMinutes(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, totalMinutes))
  const hours = String(Math.floor(clamped / 60)).padStart(2, '0')
  const minutes = String(clamped % 60).padStart(2, '0')
  return `${hours}:${minutes}`
}

function buildNextWindow(windows: TimeWindow[]): TimeWindow {
  if (windows.length === 0) return createDefaultWindow()
  const lastWindow = windows[windows.length - 1]
  const end = parseTimeInput(lastWindow.end)
  if (!end) return createDefaultWindow()
  const startMinutes = end.hours * 60 + end.minutes
  if (startMinutes >= 23 * 60 + 59) return createDefaultWindow()
  const durationMinutes = getDefaultWindowDurationMinutes()
  const endMinutes = Math.min(startMinutes + durationMinutes, 23 * 60 + 59)
  if (endMinutes <= startMinutes) return createDefaultWindow()
  return {
    start: formatTimeFromMinutes(startMinutes),
    end: formatTimeFromMinutes(endMinutes),
  }
}

function getTimezoneOptions(): string[] {
  const options = new Set<string>()
  options.add(resolveDisplayTimeZone())
  options.add('UTC')
  const intlWithSupportedValues = Intl as typeof Intl & { supportedValuesOf?: (input: 'timeZone') => string[] }
  if (typeof intlWithSupportedValues.supportedValuesOf === 'function') {
    intlWithSupportedValues.supportedValuesOf('timeZone').forEach((timezone) => {
      if (timezone) options.add(timezone)
    })
  }
  return Array.from(options).sort((a, b) => a.localeCompare(b))
}

function formatDateInput(value: Date): string {
  const year = value.getFullYear()
  const month = String(value.getMonth() + 1).padStart(2, '0')
  const day = String(value.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function parseDateInput(value: string): Date | null {
  const [year, month, day] = value.split('-').map((part) => Number(part))
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null
  const date = new Date(year, month - 1, day)
  if (Number.isNaN(date.getTime())) return null
  return date
}

function toDateForDay(value: string, time: string): Date | null {
  if (!value) return null
  const parsed = parseTimeInput(time)
  if (!parsed) return null
  const parts = value.split('-').map((part) => Number(part))
  if (parts.length !== 3 || parts.some((part) => Number.isNaN(part))) return null
  const [year, month, day] = parts
  const date = new Date(year, month - 1, day, parsed.hours, parsed.minutes, 0, 0)
  return Number.isNaN(date.getTime()) ? null : date
}

function getWeekdayIndex(value: string): number | null {
  const date = toDateForDay(value, '00:00')
  return date ? date.getDay() : null
}

function getWindowError(window: TimeWindow, labels: { windowErrorRequired: string; windowErrorRange: string }): string | null {
  const start = parseTimeInput(window.start)
  const end = parseTimeInput(window.end)
  if (!start || !end) return labels.windowErrorRequired
  if (start.minutesOfDay >= end.minutesOfDay) {
    return labels.windowErrorRange
  }
  return null
}

function groupRulesByDate(rules: AvailabilityRule[]): Map<string, AvailabilityRule[]> {
  const map = new Map<string, AvailabilityRule[]>()
  rules.forEach((rule) => {
    const key = resolveRuleWallWindow(rule).dateKey
    const list = map.get(key) ?? []
    list.push(rule)
    map.set(key, list)
  })
  return map
}

function buildWindowsFromRules(rules: AvailabilityRule[]): TimeWindow[] {
  return rules
    .map((rule) => {
      const window = resolveRuleWallWindow(rule)
      return { start: window.start, end: window.end }
    })
    .sort((a, b) => a.start.localeCompare(b.start))
}

function createEmptyWeeklyWindows(): WeeklyWindows {
  return Array.from({ length: 7 }, () => [])
}

function cloneWeeklyWindows(windows: WeeklyWindows): WeeklyWindows {
  return windows.map((dayWindows) => dayWindows.map((window) => ({ ...window })))
}

function normalizeWeeklyWindows(windows: WeeklyWindows): WeeklyWindows {
  return windows.map((dayWindows) => {
    const unique = new Map<string, TimeWindow>()
    dayWindows.forEach((window) => {
      if (!window.start || !window.end) return
      const key = `${window.start}-${window.end}`
      if (!unique.has(key)) unique.set(key, { start: window.start, end: window.end })
    })
    return Array.from(unique.values()).sort((left, right) => left.start.localeCompare(right.start))
  })
}

function buildWeeklyDraft(rules: AvailabilityRule[]): WeeklyWindows {
  const draft = createEmptyWeeklyWindows()
  rules.forEach((rule) => {
    const window = resolveRuleWallWindow(rule)
    const repeat = window.repeat
    if (repeat === 'once' || rule.kind === 'unavailability') return
    const windowValue = { start: window.start, end: window.end }
    if (repeat === 'daily') {
      for (let day = 0; day < 7; day += 1) {
        draft[day].push(windowValue)
      }
      return
    }
    draft[window.weekday].push(windowValue)
  })
  return normalizeWeeklyWindows(draft)
}

function serializeWeeklyWindows(windows: WeeklyWindows): string {
  const payload = windows.map((dayWindows) => dayWindows.map((window) => ({ start: window.start, end: window.end })))
  return JSON.stringify(payload)
}

export function AvailabilityRulesEditor({
  subjectType,
  subjectId,
  labelPrefix,
  mode: _mode = 'availability',
  initialTimezone,
  rulesetUpdatedAt,
  onRulesetUpdated,
  rulesetId,
  onRulesetChange,
  allowRuleSetDelete,
  buildScheduleItems,
  loadBookedEvents,
  scheduleOverlay,
  readOnly,
  allowUnavailability,
}: AvailabilityRulesEditorProps) {
  const t = useT()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const mutationContextId = 'planner-availability-rules-editor'
  const { runMutation, retryLastMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: mutationContextId,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })
  const mutationContext = React.useMemo(
    () => ({
      formId: mutationContextId,
      resourceKind: 'planner.availability',
      retryLastMutation,
    }),
    [mutationContextId, retryLastMutation],
  )
  const canManageUnavailability = allowUnavailability ?? true
  const dialogRef = React.useRef<HTMLDivElement | null>(null)
  const createRuleSetDialogRef = React.useRef<HTMLDivElement | null>(null)
  const [availabilityRules, setAvailabilityRules] = React.useState<AvailabilityRule[]>([])
  const [rulesetRules, setRulesetRules] = React.useState<AvailabilityRule[]>([])
  const [availabilityLoading, setAvailabilityLoading] = React.useState(true)
  const [availabilityError, setAvailabilityError] = React.useState<string | null>(null)
  const [ruleSets, setRuleSets] = React.useState<AvailabilityRuleSet[]>([])
  const [ruleSetsLoading, setRuleSetsLoading] = React.useState(false)
  const [ruleSetError, setRuleSetError] = React.useState<string | null>(null)
  const [inheritedError, setInheritedError] = React.useState<string | null>(null)
  const [inheritedLoading, setInheritedLoading] = React.useState(false)
  const parentVersionRef = React.useRef(rulesetUpdatedAt)
  React.useEffect(() => { parentVersionRef.current = rulesetUpdatedAt }, [rulesetUpdatedAt])
  const isReadOnly = Boolean(readOnly || availabilityLoading || availabilityError || inheritedLoading
    || inheritedError || ruleSetsLoading || ruleSetError || (subjectType === 'ruleset' && !rulesetUpdatedAt))
  const [bookedEvents, setBookedEvents] = React.useState<AvailabilityBookedEvent[]>([])
  const [bookedLoading, setBookedLoading] = React.useState(false)
  const [bookedError, setBookedError] = React.useState<string | null>(null)
  const [viewMode, setViewMode] = React.useState<'list' | 'calendar'>('list')
  const [scheduleView, setScheduleView] = React.useState<ScheduleViewMode>('month')
  const [range, setRange] = React.useState<ScheduleRange>(() => {
    const now = new Date()
    const start = new Date(now.getFullYear(), now.getMonth(), 1)
    const end = new Date(now.getFullYear(), now.getMonth() + 1, 0)
    return { start, end }
  })
  const loadOverlay = scheduleOverlay?.load
  const rangeStart = range.start.getTime()
  const rangeEnd = range.end.getTime()
  const [overlay, setOverlay] = React.useState<{
    load: ScheduleOverlay['load']
    start: number
    end: number
    result: ScheduleOverlayResult | null
  }>()
  const overlayResult = overlay?.load === loadOverlay && overlay?.start === rangeStart && overlay.end === rangeEnd
    ? overlay.result
    : undefined
  React.useEffect(() => {
    if (!loadOverlay || viewMode !== 'calendar') return
    const controller = new AbortController()
    async function refreshOverlay(load: ScheduleOverlay['load']) {
      let result: ScheduleOverlayResult | null = null
      try {
        result = await load({ start: new Date(rangeStart), end: new Date(rangeEnd) }, controller.signal)
      } catch (error) {
        if (!controller.signal.aborted) {
          reportTelemetryError(error, { module: 'planner', code: 'planner.schedule_overlay_load_failed' })
        }
      }
      if (!controller.signal.aborted) setOverlay({ load, start: rangeStart, end: rangeEnd, result })
    }
    void refreshOverlay(loadOverlay)
    return () => controller.abort()
  }, [loadOverlay, rangeStart, rangeEnd, viewMode])
  const [timezone, setTimezone] = React.useState<string>(
    () => initialTimezone ?? resolveDisplayTimeZone(),
  )
  const [timezoneDirty, setTimezoneDirty] = React.useState(false)
  const [editorOpen, setEditorOpen] = React.useState(false)
  const [editorScope, setEditorScope] = React.useState<'date' | 'weekday'>('date')
  const [editorDates, setEditorDates] = React.useState<string[]>([])
  const [editorWeekday, setEditorWeekday] = React.useState<number>(new Date().getDay())
  const [editorWindows, setEditorWindows] = React.useState<TimeWindow[]>([createDefaultWindow()])
  const [editorRules, setEditorRules] = React.useState<AvailabilityRule[]>([])
  const [editorUnavailable, setEditorUnavailable] = React.useState(false)
  const [editorNote, setEditorNote] = React.useState('')
  const [editorReasonEntryId, setEditorReasonEntryId] = React.useState<string | null>(null)
  const [editorReasonValue, setEditorReasonValue] = React.useState('')
  const [reasonEntriesById, setReasonEntriesById] = React.useState<Record<string, UnavailabilityReasonEntry>>({})
  const [createRuleSetOpen, setCreateRuleSetOpen] = React.useState(false)
  const [isWeeklyAutoSaving, setIsWeeklyAutoSaving] = React.useState(false)
  const [customOverridesEnabled, setCustomOverridesEnabled] = React.useState(false)
  const [selectedRulesetId, setSelectedRulesetId] = React.useState<string | null>(rulesetId ?? null)
  const autoSaveTimerRef = React.useRef<number | null>(null)
  const lastSavedWeeklyKeyRef = React.useRef<string | null>(null)
  const weeklySaveStateRef = React.useRef({ inFlight: false, queued: false })
  const timezoneSaveTimerRef = React.useRef<number | null>(null)
  const timezoneSaveInFlightRef = React.useRef(false)
  const viewModeRef = React.useRef(viewMode)
  const saveWeeklyRef = React.useRef<
    ((options?: { silentSuccess?: boolean; skipRefresh?: boolean }) => Promise<void>) | null
  >(null)
  const timezoneOptions = React.useMemo(() => getTimezoneOptions(), [])

  React.useEffect(() => {
    setSelectedRulesetId(rulesetId ?? null)
  }, [rulesetId])

  const effectiveRulesetId = selectedRulesetId
  const usingRuleSet = Boolean(effectiveRulesetId) && availabilityRules.length === 0 && !customOverridesEnabled
  const activeRules = usingRuleSet ? rulesetRules : availabilityRules
  const scheduleRules = activeRules
  const scheduleItems = React.useMemo(
    () => [
      ...buildScheduleItems({ availabilityRules: scheduleRules, bookedEvents, translate: t }),
      ...(overlayResult?.items ?? []),
    ],
    [bookedEvents, buildScheduleItems, overlayResult, scheduleRules, t],
  )

  const listLabels = React.useMemo(() => {
    const modeBase = `${labelPrefix}.availability`
    return {
      title: t(`${labelPrefix}.availability.section.title`, 'Availability'),
      weeklyTitle: t(`${labelPrefix}.availability.weekly.title`, 'Weekly hours'),
      weeklySubtitle: t(`${labelPrefix}.availability.weekly.subtitle`, 'Set when you are typically available.'),
      dateSpecificTitle: t(`${labelPrefix}.availability.dateSpecific.title`, 'Date-specific hours'),
      dateSpecificSubtitle: t(`${labelPrefix}.availability.dateSpecific.subtitle`, 'Adjust hours for specific days.'),
      addHours: t(`${labelPrefix}.availability.dateSpecific.add`, 'Add hours'),
      timezoneLabel: t(`${labelPrefix}.availability.timezone`, 'Timezone'),
      timezonePlaceholder: t(`${labelPrefix}.availability.timezone.placeholder`, 'Search timezones...'),
      timezoneSaveError: t(`${labelPrefix}.availability.timezone.saveError`, 'Failed to save timezone.'),
      ruleSetLabel: t(`${labelPrefix}.availability.ruleset.label`, 'Schedule'),
      ruleSetPlaceholder: t(`${labelPrefix}.availability.ruleset.placeholder`, 'Custom schedule'),
      ruleSetCustomize: t(`${labelPrefix}.availability.ruleset.customize`, 'Customize schedule'),
      ruleSetReset: t(`${labelPrefix}.availability.ruleset.reset`, 'Reset to schedule'),
      ruleSetConfirm: t(`${labelPrefix}.availability.ruleset.confirm`, 'Resetting to the schedule will delete your custom hours. Continue?'),
      ruleSetLoading: t(`${labelPrefix}.availability.ruleset.loading`, 'Loading schedules...'),
      ruleSetError: t(`${labelPrefix}.availability.ruleset.error`, 'Failed to load schedules.'),
      ruleSetCreateLabel: t(`${labelPrefix}.availability.ruleset.create`, 'New schedule'),
      ruleSetCreateTitle: t(`${labelPrefix}.availability.ruleset.createTitle`, 'Save as schedule'),
      ruleSetCreateSubmit: t(`${labelPrefix}.availability.ruleset.createSubmit`, 'Save schedule'),
      ruleSetCreateNameLabel: t(`${labelPrefix}.availability.ruleset.createName`, 'Schedule name'),
      ruleSetCreateTimezoneLabel: t(`${labelPrefix}.availability.ruleset.createTimezone`, 'Timezone'),
      ruleSetCreateSuccess: t(`${labelPrefix}.availability.ruleset.createSuccess`, 'Schedule saved.'),
      ruleSetCreateError: t(`${labelPrefix}.availability.ruleset.createError`, 'Failed to save schedule.'),
      ruleSetDelete: t(`${labelPrefix}.availability.ruleset.delete`, 'Delete schedule'),
      ruleSetDeleteConfirm: t(`${labelPrefix}.availability.ruleset.deleteConfirm`, 'Delete schedule "{{name}}"?'),
      ruleSetDeleteSubmit: t(`${labelPrefix}.availability.ruleset.deleteSubmit`, 'Delete'),
      ruleSetDeleteSuccess: t(`${labelPrefix}.availability.ruleset.deleteSuccess`, 'Schedule deleted.'),
      ruleSetDeleteError: t(`${labelPrefix}.availability.ruleset.deleteError`, 'Failed to delete schedule.'),
      editTitle: t(`${modeBase}.form.title.edit`, t('planner.availabilityRuleSets.availability.form.title.edit', 'Edit availability')),
      addTitle: t(`${modeBase}.form.title.create`, t('planner.availabilityRuleSets.availability.form.title.create', 'Add availability')),
      applyLabel: t(`${labelPrefix}.availability.actions.apply`, 'Apply'),
      cancelLabel: t('ui.forms.actions.cancel', 'Cancel'),
      applyScopeLabel: t(`${labelPrefix}.availability.scope.label`, 'Apply to'),
      applyScopeDate: t(`${labelPrefix}.availability.scope.date`, 'This date'),
      applyScopeWeekday: t(`${labelPrefix}.availability.scope.weekday`, 'Weekday:'),
      windowsLabel: t(`${labelPrefix}.availability.windows.label`, 'What hours are you available?'),
      addWindow: t(`${labelPrefix}.availability.windows.add`, 'Add window'),
      removeWindow: t(`${labelPrefix}.availability.windows.remove`, 'Remove'),
      windowErrorRequired: t(`${labelPrefix}.availability.windows.errors.required`, 'Start and end times are required.'),
      windowErrorRange: t(`${labelPrefix}.availability.windows.errors.range`, 'End time must be after start.'),
      noHours: t(`${labelPrefix}.availability.weekly.empty`, 'Unavailable'),
      saveWeekly: t(`${labelPrefix}.availability.weekly.save`, 'Save weekly hours'),
      saveWeeklySuccess: t(`${labelPrefix}.availability.weekly.saved`, 'Weekly hours saved.'),
      saveWeeklyError: t(`${labelPrefix}.availability.weekly.error`, 'Failed to save weekly hours.'),
      saveDateSuccess: t(`${labelPrefix}.availability.dateSpecific.saved`, 'Date-specific hours saved.'),
      saveDateError: t(`${labelPrefix}.availability.dateSpecific.error`, 'Failed to save date-specific hours.'),
      unavailableLabel: t(`${labelPrefix}.availability.unavailable.label`, 'Unavailable on this day'),
      unavailableHelp: t(`${labelPrefix}.availability.unavailable.help`, 'Blocks availability for the entire day.'),
      unavailableTitle: t(`${labelPrefix}.availability.unavailable.title`, 'Unavailable'),
      unavailableNoteLabel: t(`${labelPrefix}.availability.unavailable.note`, 'Note'),
      unavailableNotePlaceholder: t(`${labelPrefix}.availability.unavailable.notePlaceholder`, 'Holiday'),
      unavailableReasonLabel: t(`${labelPrefix}.availability.unavailable.reason.label`, 'Reason'),
      unavailableReasonPlaceholder: t(`${labelPrefix}.availability.unavailable.reason.placeholder`, 'Select a reason'),
      unavailableReasonAddLabel: t(`${labelPrefix}.availability.unavailable.reason.addLabel`, 'Add reason'),
      unavailableReasonAddPrompt: t(`${labelPrefix}.availability.unavailable.reason.addPrompt`, 'Name the reason'),
      unavailableReasonDialogTitle: t(`${labelPrefix}.availability.unavailable.reason.dialogTitle`, 'Add reason'),
      unavailableReasonValueLabel: t(`${labelPrefix}.availability.unavailable.reason.valueLabel`, 'Reason'),
      unavailableReasonValuePlaceholder: t(`${labelPrefix}.availability.unavailable.reason.valuePlaceholder`, 'Reason name'),
      unavailableReasonLabelLabel: t(`${labelPrefix}.availability.unavailable.reason.labelLabel`, 'Label'),
      unavailableReasonLabelPlaceholder: t(`${labelPrefix}.availability.unavailable.reason.labelPlaceholder`, 'Display label (optional)'),
      unavailableReasonEmptyError: t(`${labelPrefix}.availability.unavailable.reason.emptyError`, 'Please enter a reason'),
      unavailableReasonSaveLabel: t(`${labelPrefix}.availability.unavailable.reason.saveLabel`, 'Save'),
      unavailableReasonErrorLoad: t(`${labelPrefix}.availability.unavailable.reason.errorLoad`, 'Failed to load reasons'),
      unavailableReasonErrorSave: t(`${labelPrefix}.availability.unavailable.reason.errorSave`, 'Failed to save reason'),
      unavailableReasonLoading: t(`${labelPrefix}.availability.unavailable.reason.loading`, 'Loading reasons...'),
      unavailableReasonManageTitle: t(`${labelPrefix}.availability.unavailable.reason.manageTitle`, 'Manage reasons'),
      scheduleError: t(`${labelPrefix}.schedule.error.load`, 'Failed to load schedule.'),
      scheduleLoading: t(`${labelPrefix}.schedule.loading`, 'Loading schedule...'),
      customizePrompt: t(`${labelPrefix}.availability.ruleset.customizePrompt`, 'This schedule is based on a shared ruleset. Customize it to make changes.'),
      calendarLabel: t(`${labelPrefix}.availability.view.calendar`, 'Calendar'),
      listLabel: t(`${labelPrefix}.availability.view.list`, 'List'),
      editAllLabel: t(`${labelPrefix}.availability.scope.weekdayShort`, 'All {{weekday}}s', { weekday: t(DAY_LABELS[editorWeekday].nameKey, DAY_LABELS[editorWeekday].fallback) }),
      addDateLabel: t(`${labelPrefix}.availability.dateSpecific.addDate`, 'Add date'),
    }
  }, [editorWeekday, labelPrefix, t])

  const unavailableReasonLabels = React.useMemo<DictionarySelectLabels>(() => ({
    placeholder: listLabels.unavailableReasonPlaceholder,
    addLabel: listLabels.unavailableReasonAddLabel,
    addPrompt: listLabels.unavailableReasonAddPrompt,
    dialogTitle: listLabels.unavailableReasonDialogTitle,
    valueLabel: listLabels.unavailableReasonValueLabel,
    valuePlaceholder: listLabels.unavailableReasonValuePlaceholder,
    labelLabel: listLabels.unavailableReasonLabelLabel,
    labelPlaceholder: listLabels.unavailableReasonLabelPlaceholder,
    emptyError: listLabels.unavailableReasonEmptyError,
    cancelLabel: listLabels.cancelLabel,
    saveLabel: listLabels.unavailableReasonSaveLabel,
    errorLoad: listLabels.unavailableReasonErrorLoad,
    errorSave: listLabels.unavailableReasonErrorSave,
    loadingLabel: listLabels.unavailableReasonLoading,
    manageTitle: listLabels.unavailableReasonManageTitle,
  }), [listLabels])

  const availabilityLoad = React.useRef(0)
  const inheritedLoad = React.useRef(0)
  const refreshAvailability = React.useCallback(async () => {
    const load = ++availabilityLoad.current
    if (!subjectId) return
    setAvailabilityLoading(true)
    setAvailabilityError(null)
    const fallback = t(`${labelPrefix}.availability.error.load`, 'Failed to load availability.')
    try {
      const items = await loadAvailability<AvailabilityRule>(subjectType, subjectId, fallback)
      if (load === availabilityLoad.current) setAvailabilityRules(items)
    } catch (error) {
      reportTelemetryError(error, { module: 'planner', code: 'planner.availability_load_failed' })
      if (load === availabilityLoad.current) setAvailabilityError(error instanceof Error ? error.message : fallback)
    } finally {
      if (load === availabilityLoad.current) setAvailabilityLoading(false)
    }
  }, [labelPrefix, subjectId, subjectType, t])

  const refreshRuleSetRules = React.useCallback(async () => {
    const load = ++inheritedLoad.current
    setInheritedError(null)
    if (!effectiveRulesetId) {
      setRulesetRules([])
      setInheritedLoading(false)
      return
    }
    setInheritedLoading(true)
    try {
      const items = await loadAvailability<AvailabilityRule>('ruleset', effectiveRulesetId, listLabels.ruleSetError)
      if (load === inheritedLoad.current) setRulesetRules(items)
    } catch (error) {
      reportTelemetryError(error, { module: 'planner', code: 'planner.inherited_schedule_load_failed' })
      if (load === inheritedLoad.current) setInheritedError(listLabels.ruleSetError)
    } finally {
      if (load === inheritedLoad.current) setInheritedLoading(false)
    }
  }, [effectiveRulesetId, listLabels.ruleSetError])

  const refreshRuleSets = React.useCallback(async () => {
    if (!onRulesetChange && subjectType !== 'ruleset') return
    setRuleSetsLoading(true)
    setRuleSetError(null)
    try {
      const params = new URLSearchParams({ page: '1', pageSize: '100' })
      if (subjectType === 'ruleset') params.set('ids', subjectId)
      const call = await apiCallOrThrow<{ items?: AvailabilityRuleSet[] }>(`/api/planner/availability-rule-sets?${params}`)
      const items = call.result?.items
      if (!Array.isArray(items)) throw new Error(listLabels.ruleSetError)
      if (subjectType === 'ruleset') {
        const parent = items.find((entry) => entry.id === subjectId)
        const updatedAt = parent?.updatedAt ?? parent?.updated_at
        if (!parent || !updatedAt) throw new Error(listLabels.ruleSetError)
        parentVersionRef.current = updatedAt
        onRulesetUpdated?.({ updatedAt, timezone: parent.timezone })
      }
      if (!effectiveRulesetId || items.some((entry) => entry.id === effectiveRulesetId)) {
        setRuleSets(items)
        return
      }
      const selectedParams = new URLSearchParams({ page: '1', pageSize: '1', ids: effectiveRulesetId })
      const selectedCall = await apiCallOrThrow<{ items?: AvailabilityRuleSet[] }>(
        `/api/planner/availability-rule-sets?${selectedParams}`,
      )
      const selected = selectedCall.result?.items?.[0]
      if (!selected) throw new Error(listLabels.ruleSetError)
      setRuleSets([selected, ...items])
    } catch (error) {
      reportTelemetryError(error, { module: 'planner', code: 'planner.ruleset_list_failed' })
      setRuleSetError(listLabels.ruleSetError)
    } finally {
      setRuleSetsLoading(false)
    }
  }, [effectiveRulesetId, listLabels.ruleSetError, onRulesetChange, onRulesetUpdated, subjectId, subjectType])

  const fetchUnavailabilityReasonOptions = React.useCallback(async () => {
    const entries = await loadUnavailabilityReasonEntries(subjectType)
    const map: Record<string, UnavailabilityReasonEntry> = {}
    entries.forEach((entry) => {
      map[entry.id] = entry
    })
    setReasonEntriesById(map)
    return entries.map((entry) => ({
      value: entry.id,
      label: localizeUnavailabilityReasonLabel(t, entry.value, entry.label),
      color: entry.color,
      icon: entry.icon,
    }))
  }, [subjectType, t])

  const createUnavailabilityReasonOption = React.useCallback(async (input: { value: string; label?: string; color?: string | null; icon?: string | null }) => {
    const entry = await createUnavailabilityReasonEntry(subjectType, input)
    if (!entry) return null
    setReasonEntriesById((prev) => ({ ...prev, [entry.id]: entry }))
    return {
      value: entry.id,
      label: localizeUnavailabilityReasonLabel(t, entry.value, entry.label),
      color: entry.color,
      icon: entry.icon,
    }
  }, [subjectType, t])

  React.useEffect(() => {
    if (!editorReasonEntryId) {
      if (editorReasonValue) setEditorReasonValue('')
      return
    }
    const entry = reasonEntriesById[editorReasonEntryId]
    if (entry && entry.value !== editorReasonValue) {
      setEditorReasonValue(entry.value)
    }
  }, [editorReasonEntryId, editorReasonValue, reasonEntriesById])

  React.useEffect(() => {
    void refreshAvailability()
  }, [refreshAvailability])

  React.useEffect(() => {
    void refreshRuleSetRules()
  }, [refreshRuleSetRules])

  React.useEffect(() => {
    if (viewMode !== 'calendar') return
    void refreshAvailability()
    void refreshRuleSetRules()
  }, [refreshAvailability, refreshRuleSetRules, viewMode])

  React.useEffect(() => {
    if (subjectType !== 'ruleset') void refreshRuleSets()
  }, [refreshRuleSets, subjectType])

  React.useEffect(() => {
    viewModeRef.current = viewMode
  }, [viewMode])

  React.useEffect(() => {
    if (timezoneDirty) return
    if (initialTimezone) {
      setTimezone(initialTimezone)
      return
    }
    const ruleTimezone = activeRules.find((rule) => rule.timezone)?.timezone
    if (ruleTimezone) setTimezone(ruleTimezone)
  }, [activeRules, initialTimezone, timezoneDirty])

  React.useEffect(() => {
    if (timezoneDirty) return
    if (!usingRuleSet || !effectiveRulesetId) return
    const ruleset = ruleSets.find((entry) => entry.id === effectiveRulesetId)
    if (ruleset?.timezone) setTimezone(ruleset.timezone)
  }, [effectiveRulesetId, ruleSets, timezoneDirty, usingRuleSet])

  React.useEffect(() => {
    if (availabilityRules.length > 0) {
      setCustomOverridesEnabled(true)
    }
  }, [availabilityRules.length])

  React.useEffect(() => {
    if (!effectiveRulesetId) {
      setCustomOverridesEnabled(false)
    }
  }, [effectiveRulesetId])

  const refreshBookedEvents = React.useCallback(async () => {
    if (!loadBookedEvents) return
    setBookedLoading(true)
    setBookedError(null)
    try {
      const items = await loadBookedEvents(range)
      setBookedEvents(Array.isArray(items) ? items : [])
    } catch (error) {
      reportTelemetryError(error, { module: 'planner', code: 'planner.bookings_load_failed' })
      const message = error instanceof Error ? error.message : listLabels.scheduleError
      setBookedError(message)
    } finally {
      setBookedLoading(false)
    }
  }, [listLabels.scheduleError, loadBookedEvents, range])

  React.useEffect(() => {
    void refreshBookedEvents()
  }, [refreshBookedEvents])

  const refreshAfterRuleSetConflict = React.useCallback(() => {
    void refreshRuleSets()
    void refreshRuleSetRules()
    void refreshAvailability()
  }, [refreshAvailability, refreshRuleSetRules, refreshRuleSets])

  const weeklyDraft = React.useMemo(() => buildWeeklyDraft(activeRules), [activeRules])
  const [weeklyWindows, setWeeklyWindows] = React.useState<WeeklyWindows>(() => cloneWeeklyWindows(weeklyDraft))
  const weeklyWindowsRef = React.useRef<WeeklyWindows>(cloneWeeklyWindows(weeklyDraft))
  const weeklyDirtyRef = React.useRef(false)
  const weeklyDraftKey = React.useMemo(() => serializeWeeklyWindows(weeklyDraft), [weeklyDraft])
  const weeklyKey = React.useMemo(() => serializeWeeklyWindows(weeklyWindows), [weeklyWindows])
  const weeklyWindowErrors = React.useMemo(
    () => weeklyWindows.map((dayWindows) => dayWindows.map((window) => getWindowError(window, listLabels))),
    [listLabels, weeklyWindows],
  )
  const weeklyHasErrors = React.useMemo(
    () => weeklyWindowErrors.some((errors) => errors.some(Boolean)),
    [weeklyWindowErrors],
  )

  React.useEffect(() => {
    if (weeklyDirtyRef.current) return
    const nextWindows = cloneWeeklyWindows(weeklyDraft)
    setWeeklyWindows(nextWindows)
    weeklyWindowsRef.current = nextWindows
  }, [weeklyDraft])

  React.useEffect(() => {
    lastSavedWeeklyKeyRef.current = weeklyDraftKey
  }, [weeklyDraftKey])

  const dateSpecificRules = React.useMemo(
    () => activeRules.filter((rule) => parseAvailabilityRuleWindow(rule).repeat === 'once'),
    [activeRules],
  )
  const dateGroups = React.useMemo(() => groupRulesByDate(dateSpecificRules), [dateSpecificRules])

  const isLoading = availabilityLoading || bookedLoading || inheritedLoading
  const error = availabilityError ?? inheritedError ?? ruleSetError ?? bookedError

  React.useEffect(() => {
    weeklyWindowsRef.current = weeklyWindows
  }, [weeklyWindows])

  const handleWeeklyWindowChange = React.useCallback((day: number, index: number, next: TimeWindow) => {
    weeklyDirtyRef.current = true
    setWeeklyWindows((prev) => {
      const nextWindows = prev.map((dayWindows) => [...dayWindows])
      const list = nextWindows[day] ?? []
      list[index] = next
      nextWindows[day] = list
      return nextWindows
    })
  }, [])

  const handleWeeklyWindowAdd = React.useCallback((day: number) => {
    weeklyDirtyRef.current = true
    setWeeklyWindows((prev) => {
      const nextWindows = prev.map((dayWindows) => [...dayWindows])
      const list = nextWindows[day] ?? []
      list.push(buildNextWindow(list))
      nextWindows[day] = list
      return nextWindows
    })
  }, [])

  const handleWeeklyWindowRemove = React.useCallback((day: number, index: number) => {
    weeklyDirtyRef.current = true
    setWeeklyWindows((prev) => {
      const nextWindows = prev.map((dayWindows) => [...dayWindows])
      const list = nextWindows[day] ?? []
      list.splice(index, 1)
      nextWindows[day] = list
      return nextWindows
    })
  }, [])

  const saveWeeklyHours = React.useCallback(async (options?: { silentSuccess?: boolean; skipRefresh?: boolean }) => {
    if (isReadOnly || usingRuleSet || !weeklyDirtyRef.current) return
    const subjectForRules: AvailabilitySubjectType = usingRuleSet ? 'ruleset' : subjectType
    const subjectIdForRules = usingRuleSet ? (effectiveRulesetId ?? '') : subjectId
    if (!subjectIdForRules) return
    if (weeklyHasErrors) return

    // Weekly rules of a rule set are a sub-resource of that rule set. Send the
    // parent's expected version so a concurrent rule-set change/delete is
    // detected, and refresh it afterwards because the server bumps the rule
    // set's `updated_at` on a successful replace (#2927).
    const parentRuleSet = subjectForRules === 'ruleset'
      ? { id: subjectIdForRules, name: '', timezone, updatedAt: parentVersionRef.current }
      : null

    const shouldSkipRefresh = Boolean(options?.skipRefresh)
    setIsWeeklyAutoSaving(options?.silentSuccess === true)
    try {
      const savedKey = serializeWeeklyWindows(weeklyWindowsRef.current)
      const windows = buildWeeklyPayload(normalizeWeeklyWindows(weeklyWindowsRef.current))
      await runMutation({
        operation: () => withOptimisticLockForRuleSet(parentRuleSet, () => (
          apiCallOrThrow('/api/planner/availability-weekly', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              subjectType: subjectForRules,
              subjectId: subjectIdForRules,
              timezone,
              windows,
            }),
          }, { errorMessage: listLabels.saveWeeklyError })
        )),
        context: mutationContext,
        mutationPayload: { action: 'save-weekly', subjectType: subjectForRules, subjectId: subjectIdForRules, timezone, windows },
      })
      lastSavedWeeklyKeyRef.current = savedKey
      weeklyDirtyRef.current = serializeWeeklyWindows(weeklyWindowsRef.current) !== savedKey
      if (!options?.silentSuccess) {
        flash(listLabels.saveWeeklySuccess, 'success')
      }
      if (!shouldSkipRefresh) {
        await refreshAvailability()
        await refreshRuleSetRules()
        if (usingRuleSet) {
          await refreshRuleSets()
        }
      }
      if (parentRuleSet) {
        await refreshRuleSets()
      }
    } catch (error) {
      if (surfaceRecordConflict(error, t, { onRefresh: refreshAfterRuleSetConflict })) return
      reportTelemetryError(error, { module: 'planner', code: 'planner.weekly_save_failed' })
      const message = error instanceof Error ? error.message : listLabels.saveWeeklyError
      flash(message, 'error')
    } finally {
      setIsWeeklyAutoSaving(false)
    }
  }, [
    listLabels.saveWeeklyError,
    listLabels.saveWeeklySuccess,
    refreshAvailability,
    refreshRuleSetRules,
    refreshRuleSets,
    refreshAfterRuleSetConflict,
    effectiveRulesetId,
    subjectId,
    subjectType,
    t,
    timezone,
    usingRuleSet,
    weeklyHasErrors,
    isReadOnly,
    mutationContext,
    runMutation,
  ])

  React.useEffect(() => {
    saveWeeklyRef.current = saveWeeklyHours
  }, [saveWeeklyHours])

  const queueWeeklySave = React.useCallback((options?: { silentSuccess?: boolean; skipRefresh?: boolean }) => {
    if (weeklySaveStateRef.current.inFlight) {
      weeklySaveStateRef.current.queued = true
      return
    }
    weeklySaveStateRef.current.inFlight = true
    void (async () => {
      try {
        await saveWeeklyRef.current?.(options)
      } finally {
        weeklySaveStateRef.current.inFlight = false
        if (weeklySaveStateRef.current.queued) {
          weeklySaveStateRef.current.queued = false
          queueWeeklySave({ silentSuccess: true, skipRefresh: viewModeRef.current === 'list' })
        }
      }
    })()
  }, [])

  React.useEffect(() => {
    if (isReadOnly || usingRuleSet || !weeklyDirtyRef.current) return
    if (weeklyHasErrors) return
    if (weeklyKey === lastSavedWeeklyKeyRef.current) return
    if (autoSaveTimerRef.current !== null) {
      window.clearTimeout(autoSaveTimerRef.current)
    }
    autoSaveTimerRef.current = window.setTimeout(() => {
      queueWeeklySave({ silentSuccess: true, skipRefresh: viewMode === 'list' })
    }, 600)
    return () => {
      if (autoSaveTimerRef.current !== null) {
        window.clearTimeout(autoSaveTimerRef.current)
      }
    }
  }, [isReadOnly, queueWeeklySave, usingRuleSet, viewMode, weeklyHasErrors, weeklyKey])

  const persistTimezone = React.useCallback(async (nextTimezone: string) => {
    if (isReadOnly || usingRuleSet || timezoneSaveInFlightRef.current) return
    const trimmedTimezone = nextTimezone.trim() || 'UTC'
    const rulesToUpdate = activeRules.filter((rule) => rule.timezone !== trimmedTimezone)
    timezoneSaveInFlightRef.current = true
    try {
      await runMutation({
        operation: async () => {
          if (subjectType === 'ruleset') {
            // The parent command re-anchors its child rules in the same transaction.
            await withScopedApiRequestHeaders(buildOptimisticLockHeader(parentVersionRef.current), () =>
              updateCrud('planner/availability-rule-sets', { id: subjectId, timezone: trimmedTimezone }))
          } else {
            for (const rule of rulesToUpdate) {
              await withOptimisticLockForRule(rule, () => updateCrud('planner/availability', {
                id: rule.id, timezone: trimmedTimezone, rrule: reanchorRule(rule, trimmedTimezone),
              }))
            }
          }
        },
        context: mutationContext,
        mutationPayload: { action: 'update-timezone', subjectType, subjectId, timezone: trimmedTimezone },
      })
      if (subjectType === 'ruleset') await refreshRuleSets()
      await refreshAvailability()
    } catch (error) {
      if (surfaceRecordConflict(error, t, { onRefresh: refreshAfterRuleSetConflict })) return
      reportTelemetryError(error, { module: 'planner', code: 'planner.timezone_save_failed' })
      flash(error instanceof Error ? error.message : listLabels.timezoneSaveError, 'error')
      await refreshAvailability()
    } finally {
      setTimezoneDirty(false)
      timezoneSaveInFlightRef.current = false
    }
  }, [activeRules, isReadOnly, usingRuleSet, listLabels.timezoneSaveError, mutationContext, refreshAfterRuleSetConflict,
    refreshAvailability, refreshRuleSets, runMutation, subjectId, subjectType, t])

  React.useEffect(() => {
    if (!timezoneDirty) return
    const nextTimezone = timezone.trim()
    if (!nextTimezone) return
    if (timezoneSaveTimerRef.current !== null) {
      window.clearTimeout(timezoneSaveTimerRef.current)
    }
    timezoneSaveTimerRef.current = window.setTimeout(() => {
      void persistTimezone(nextTimezone)
    }, 400)
    return () => {
      if (timezoneSaveTimerRef.current !== null) {
        window.clearTimeout(timezoneSaveTimerRef.current)
      }
    }
  }, [persistTimezone, timezone, timezoneDirty])

  const handleTimezoneChange = React.useCallback((nextTimezone: string) => {
    if (isReadOnly || usingRuleSet) return
    const trimmed = nextTimezone.trim()
    setTimezone(trimmed || 'UTC')
    setTimezoneDirty(true)
  }, [usingRuleSet, isReadOnly])

  const handleCustomize = React.useCallback(async () => {
    if (isReadOnly) return
    if (!effectiveRulesetId) return
    try {
      const creations = rulesetRules.map((rule) => ({
        subjectType,
        subjectId,
        timezone: rule.timezone,
        rrule: rule.rrule,
        exdates: rule.exdates ?? [],
        kind: rule.kind ?? 'availability',
        note: rule.note ?? null,
        unavailabilityReasonEntryId: resolveRuleReasonEntryId(rule),
        unavailabilityReasonValue: resolveRuleReasonValue(rule),
      }))
      await runMutation({
        operation: () => Promise.all(creations.map((body) => createCrud('planner/availability', body))),
        context: mutationContext,
        mutationPayload: { action: 'customize', count: creations.length },
      })
      setCustomOverridesEnabled(true)
      await refreshAvailability()
    } catch (error) {
      if (surfaceRecordConflict(error, t, { onRefresh: refreshAfterRuleSetConflict })) return
      reportTelemetryError(error, { module: 'planner', code: 'planner.custom_schedule_failed' })
      const message = error instanceof Error ? error.message : listLabels.saveWeeklyError
      flash(message, 'error')
    }
  }, [effectiveRulesetId, listLabels.saveWeeklyError, refreshAvailability, rulesetRules, subjectId, subjectType, isReadOnly, mutationContext, runMutation, refreshAfterRuleSetConflict, t])

  const handleResetToRuleSet = React.useCallback(async () => {
    if (isReadOnly) return
    if (!effectiveRulesetId) return
    if (requiresResetConfirmation(availabilityRules)) {
      const confirmed = await confirm({
        title: listLabels.ruleSetConfirm,
        variant: 'destructive',
      })
      if (!confirmed) return
    }
    try {
      const idsToDelete = selectCustomRuleIdsToDelete('reset', availabilityRules)
      const idsToDeleteSet = new Set(idsToDelete)
      await runMutation({
        operation: () => Promise.all(
          availabilityRules
            .filter((rule) => idsToDeleteSet.has(rule.id))
            .map((rule) => withOptimisticLockForRule(
              rule,
              () => deleteCrud('planner/availability', rule.id, { errorMessage: listLabels.saveWeeklyError }),
            )),
        ),
        context: mutationContext,
        mutationPayload: { action: 'reset-to-ruleset', ids: idsToDelete },
      })
      setCustomOverridesEnabled(false)
      await refreshAvailability()
    } catch (error) {
      if (surfaceRecordConflict(error, t, { onRefresh: refreshAfterRuleSetConflict })) return
      reportTelemetryError(error, { module: 'planner', code: 'planner.custom_schedule_failed' })
      const message = error instanceof Error ? error.message : listLabels.saveWeeklyError
      flash(message, 'error')
    }
  }, [availabilityRules, confirm, effectiveRulesetId, listLabels.ruleSetConfirm, listLabels.saveWeeklyError, refreshAvailability, isReadOnly, mutationContext, runMutation, refreshAfterRuleSetConflict, t])

  const handleRuleSetChange = React.useCallback(async (nextId: string | null) => {
    if (isReadOnly) return
    if (!onRulesetChange) return
    // Switching preserves saved custom hours (#2325); only an explicit reset clears them.
    const idsToDelete = selectCustomRuleIdsToDelete('switch', availabilityRules)
    if (idsToDelete.length) {
      const idsToDeleteSet = new Set(idsToDelete)
      await runMutation({
        operation: () => Promise.all(
          availabilityRules
            .filter((rule) => idsToDeleteSet.has(rule.id))
            .map((rule) => withOptimisticLockForRule(
              rule,
              () => deleteCrud('planner/availability', rule.id, { errorMessage: listLabels.saveWeeklyError }),
            )),
        ),
        context: mutationContext,
        mutationPayload: { action: 'switch-ruleset', ids: idsToDelete },
      })
    }
    setSelectedRulesetId(nextId)
    setCustomOverridesEnabled(false)
    try {
      await onRulesetChange(nextId)
      await refreshAvailability()
    } catch (error) {
      setSelectedRulesetId(effectiveRulesetId)
      if (surfaceRecordConflict(error, t, { onRefresh: refreshAfterRuleSetConflict })) return
      reportTelemetryError(error, { module: 'planner', code: 'planner.assignment_failed' })
      flash(error instanceof Error ? error.message : listLabels.ruleSetError, 'error')
    }
  }, [
    refreshAfterRuleSetConflict,
    listLabels.ruleSetError,
    t,
    availabilityRules,
    effectiveRulesetId,
    listLabels.saveWeeklyError,
    onRulesetChange,
    refreshAvailability,
    isReadOnly,
    mutationContext,
    runMutation,
  ])

  const handleDeleteRuleSet = React.useCallback(async () => {
    if (isReadOnly || !onRulesetChange || !effectiveRulesetId) return
    const selected = ruleSets.find((entry) => entry.id === effectiveRulesetId)
    const name = selected?.name ?? effectiveRulesetId
    await deleteAvailabilityRuleSet({
      ruleSetId: effectiveRulesetId,
      confirmDelete: () => confirm({
        title: listLabels.ruleSetDeleteConfirm.replace('{{name}}', name),
        confirmText: listLabels.ruleSetDeleteSubmit,
        variant: 'destructive',
      }),
      deleteRuleSet: async (id) => {
        // Version-check the schedule delete (the list page already does; the editor
        // previously sent no header → last-write-wins on delete). #2055 round-5.
        await runMutation({
          operation: () => withOptimisticLockForRuleSet(selected, () => (
            deleteCrud('planner/availability-rule-sets', id, { errorMessage: listLabels.ruleSetDeleteError })
          )),
          context: mutationContext,
          mutationPayload: { action: 'delete-ruleset', id },
        })
      },
      clearAssignment: async () => {
        setCustomOverridesEnabled(false)
        await onRulesetChange(null)
        await refreshAvailability()
      },
      refreshRuleSets,
      onSuccess: () => flash(listLabels.ruleSetDeleteSuccess, 'success'),
      onError: (error) => {
        if (surfaceRecordConflict(error, t, { onRefresh: refreshAfterRuleSetConflict })) return
        reportTelemetryError(error, { module: 'planner', code: 'planner.ruleset_delete_failed' })
        logger.error('Failed to delete availability rule set', { err: error })
        const normalized = normalizeCrudServerError(error)
        flash(normalized.message ?? listLabels.ruleSetDeleteError, 'error')
      },
    })
  }, [
    confirm,
    isReadOnly,
    listLabels.ruleSetDeleteConfirm,
    listLabels.ruleSetDeleteError,
    listLabels.ruleSetDeleteSubmit,
    listLabels.ruleSetDeleteSuccess,
    onRulesetChange,
    refreshAvailability,
    refreshAfterRuleSetConflict,
    refreshRuleSets,
    ruleSets,
    effectiveRulesetId,
    t,
    mutationContext,
    runMutation,
  ])

  const ruleSetFormSchema = React.useMemo(
    () => z.object({
      name: z.string().min(1, t('ui.forms.errors.required', 'Required')),
    }),
    [t],
  )

  const ruleSetFormFields = React.useMemo<CrudField[]>(() => [
    {
      id: 'name',
      label: listLabels.ruleSetCreateNameLabel,
      type: 'text',
      required: true,
      placeholder: listLabels.ruleSetCreateNameLabel,
    },
  ], [listLabels.ruleSetCreateNameLabel])

  const ruleSetInitialValues = React.useMemo<Partial<RuleSetFormValues>>(() => ({
    name: '',
  }), [])

  const handleCreateRuleSet = React.useCallback(async (values: RuleSetFormValues) => {
    if (isReadOnly) return
    const name = values.name.trim()
    const timezoneValue = timezone
    const weeklyWindows = buildWeeklyPayload(normalizeWeeklyWindows(weeklyWindowsRef.current))
    const anchorFrom = new Date()
    const rrules = weeklyWindows.map((window) => buildZonedWeeklyRrule(window.weekday, window.start, window.end, timezoneValue, anchorFrom))
    if (!rrules.every((rrule) => rrule !== null)) throw new Error(listLabels.ruleSetCreateError)
    const response = await createCrud('planner/availability-rule-sets', {
      name,
      timezone: timezoneValue,
      description: null,
    }, { errorMessage: listLabels.ruleSetCreateError })
    const id = typeof response.result?.id === 'string' ? response.result.id : null
    if (!id) throw new Error(listLabels.ruleSetCreateError)
    const creations: Array<Promise<unknown>> = rrules.map((rrule) => createCrud('planner/availability', {
      subjectType: 'ruleset',
      subjectId: id,
      timezone: timezoneValue,
      rrule,
      exdates: [],
      kind: 'availability',
      note: null,
    }, { errorMessage: listLabels.ruleSetCreateError }))
    if (dateSpecificRules.length) {
      dateSpecificRules.forEach((rule) => {
        creations.push(createCrud('planner/availability', {
          subjectType: 'ruleset',
          subjectId: id,
          timezone: rule.timezone || timezoneValue,
          rrule: rule.rrule,
          exdates: rule.exdates ?? [],
          kind: rule.kind ?? 'availability',
          note: rule.note ?? null,
          unavailabilityReasonEntryId: resolveRuleReasonEntryId(rule),
          unavailabilityReasonValue: resolveRuleReasonValue(rule),
        }, { errorMessage: listLabels.ruleSetCreateError }))
      })
    }
    if (creations.length) {
      await Promise.all(creations)
    }
    await refreshRuleSets()
    if (onRulesetChange) {
      try {
        await onRulesetChange(id)
        setSelectedRulesetId(id)
      } catch (error) {
        setSelectedRulesetId(effectiveRulesetId)
        if (surfaceRecordConflict(error, t, { onRefresh: refreshAfterRuleSetConflict })) return
        reportTelemetryError(error, { module: 'planner', code: 'planner.new_assignment_failed' })
        throw error
      }
      await refreshAvailability()
    }
    await refreshRuleSetRules()
    flash(listLabels.ruleSetCreateSuccess, 'success')
    setCreateRuleSetOpen(false)
  }, [
    effectiveRulesetId,
    refreshAfterRuleSetConflict,
    t,
    listLabels.ruleSetCreateError,
    listLabels.ruleSetCreateSuccess,
    dateSpecificRules,
    onRulesetChange,
    refreshAvailability,
    refreshRuleSetRules,
    refreshRuleSets,
    timezone,
    isReadOnly,
  ])

  const openEditor = React.useCallback((scope: 'date' | 'weekday', options?: { date?: Date; weekday?: number; rules?: AvailabilityRule[] }) => {
    if (isReadOnly) return
    setEditorScope(scope)
    const rules = options?.rules ?? []
    const unavailableRule = rules.find((rule) => rule.kind === 'unavailability')
    if (unavailableRule && !canManageUnavailability) return
    setEditorRules(rules)
    setEditorUnavailable(scope === 'date' && Boolean(unavailableRule))
    setEditorNote(unavailableRule?.note ?? '')
    setEditorReasonEntryId(scope === 'date' ? resolveRuleReasonEntryId(unavailableRule) : null)
    setEditorReasonValue(scope === 'date' ? (resolveRuleReasonValue(unavailableRule) ?? '') : '')
    if (scope === 'date') {
      const date = options?.date ?? new Date()
      const windows = buildWindowsFromRules(rules)
      setEditorDates([formatDateInput(date)])
      setEditorWeekday(date.getDay())
      setEditorWindows(windows.length ? windows : [createDefaultWindow()])
    } else {
      const weekday = options?.weekday ?? new Date().getDay()
      const windows = buildWindowsFromRules(rules)
      setEditorWeekday(weekday)
      setEditorDates([])
      setEditorWindows(windows.length ? windows : [createDefaultWindow()])
      setEditorUnavailable(false)
      setEditorNote('')
      setEditorReasonEntryId(null)
      setEditorReasonValue('')
    }
    setEditorOpen(true)
  }, [canManageUnavailability, isReadOnly])

  const handleEditorWindowChange = React.useCallback((index: number, window: TimeWindow) => {
    setEditorWindows((prev) => {
      const next = [...prev]
      next[index] = window
      return next
    })
  }, [])

  const handleEditorWindowAdd = React.useCallback(() => {
    setEditorWindows((prev) => [...prev, buildNextWindow(prev)])
  }, [])

  const handleEditorWindowRemove = React.useCallback((index: number) => {
    setEditorWindows((prev) => prev.filter((_, idx) => idx !== index))
  }, [])

  const handleEditorDateAdd = React.useCallback(() => {
    setEditorDates((prev) => {
      const lastValue = [...prev].reverse().find((value) => value && value.length) ?? ''
      const base = lastValue ? parseDateInput(lastValue) : null
      const nextBase = base ?? new Date()
      const nextDate = new Date(nextBase.getFullYear(), nextBase.getMonth(), nextBase.getDate() + 1)
      return [...prev, formatDateInput(nextDate)]
    })
  }, [])

  const handleEditorDateChange = React.useCallback((index: number, value: string) => {
    setEditorDates((prev) => {
      const next = [...prev]
      next[index] = value
      return next
    })
  }, [])

  const handleEditorDateRemove = React.useCallback((index: number) => {
    setEditorDates((prev) => prev.filter((_, idx) => idx !== index))
  }, [])

  const editorWindowErrors = React.useMemo(
    () => (editorUnavailable ? [] : editorWindows.map((window) => getWindowError(window, listLabels))),
    [editorUnavailable, editorWindows, listLabels],
  )

  const handleEditorSubmit = React.useCallback(async () => {
    if (isReadOnly) return
    if (usingRuleSet || (editorUnavailable && !canManageUnavailability)) return
    const subjectForRules: AvailabilitySubjectType = usingRuleSet ? 'ruleset' : subjectType
    const subjectIdForRules = usingRuleSet ? (effectiveRulesetId ?? '') : subjectId
    if (!subjectIdForRules) return
    if (!editorUnavailable && editorWindowErrors.some(Boolean)) return
    const validWindows = editorWindows

    try {
      const dates = Array.from(new Set(editorDates.filter((value) => value && value.length)))
      if (editorScope === 'date') {
        const trimmedNote = editorNote.trim()
        const reasonEntryId = editorUnavailable ? editorReasonEntryId : null
        const fallbackReasonValue = editorReasonValue.trim()
        const reasonValue = reasonEntryId
          ? (reasonEntriesById[reasonEntryId]?.value ?? (fallbackReasonValue || null))
          : null
        const payload: Record<string, unknown> = {
          subjectType: subjectForRules,
          subjectId: subjectIdForRules,
          timezone,
          dates,
          windows: editorUnavailable ? [] : validWindows,
          kind: editorUnavailable ? 'unavailability' : 'availability',
          note: editorUnavailable && trimmedNote.length ? trimmedNote : null,
          unavailabilityReasonEntryId: editorUnavailable ? reasonEntryId : null,
          unavailabilityReasonValue: editorUnavailable ? reasonValue : null,
        }
        if (subjectType === 'ruleset') payload.ruleSetUpdatedAt = parentVersionRef.current
        const affected = dateSpecificRules.filter((rule) => dates.includes(resolveRuleWallWindow(rule).dateKey))
        await runMutation({
          operation: () => withOptimisticLockForDateSpecific(affected, () => apiCallOrThrow('/api/planner/availability-date-specific', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          }, { errorMessage: listLabels.saveDateError })),
          context: mutationContext,
          mutationPayload: payload,
        })
      } else {
        const next = cloneWeeklyWindows(weeklyWindowsRef.current)
        next[editorWeekday] = validWindows
        const payload = {
          subjectType, subjectId, timezone, windows: buildWeeklyPayload(normalizeWeeklyWindows(next)),
        }
        await runMutation({
          operation: () => withScopedApiRequestHeaders(
            buildOptimisticLockHeader(subjectType === 'ruleset' ? parentVersionRef.current : null),
            () => apiCallOrThrow('/api/planner/availability-weekly', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            }, { errorMessage: listLabels.saveDateError }),
          ),
          context: mutationContext,
          mutationPayload: payload,
        })
        weeklyDirtyRef.current = false
      }
      if (subjectType === 'ruleset') await refreshRuleSets()
      flash(listLabels.saveDateSuccess, 'success')
      setEditorOpen(false)
      setEditorRules([])
      await refreshAvailability()
      await refreshRuleSetRules()
    } catch (error) {
      if (surfaceRecordConflict(error, t, { onRefresh: refreshAfterRuleSetConflict })) return
      reportTelemetryError(error, { module: 'planner', code: 'planner.date_save_failed' })
      const message = error instanceof Error ? error.message : listLabels.saveDateError
      flash(message, 'error')
    }
  }, [
    editorDates,
    dateSpecificRules,
    runMutation,
    mutationContext,
    refreshRuleSets,
    refreshAfterRuleSetConflict,
    editorScope,
    editorUnavailable,
    editorNote,
    editorReasonEntryId,
    editorReasonValue,
    editorWeekday,
    editorWindowErrors,
    editorWindows,
    listLabels.saveDateError,
    listLabels.saveDateSuccess,
    refreshAvailability,
    refreshRuleSetRules,
    reasonEntriesById,
    effectiveRulesetId,
    subjectId,
    subjectType,
    timezone,
    usingRuleSet,
    canManageUnavailability,
    isReadOnly,
    t,
  ])

  const handleDeleteDate = React.useCallback(async (date: string, rules: AvailabilityRule[]) => {
    if (usingRuleSet || isReadOnly) return
    const accepted = await confirm({ title: listLabels.removeWindow, confirmText: listLabels.ruleSetDeleteSubmit, variant: 'destructive' })
    if (!accepted) return
    const payload = {
      subjectType, subjectId, timezone, date, windows: [], kind: 'availability',
      ruleSetUpdatedAt: subjectType === 'ruleset' ? parentVersionRef.current : undefined,
    }
    try {
      await runMutation({
        operation: () => withOptimisticLockForDateSpecific(rules, () => apiCallOrThrow('/api/planner/availability-date-specific', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }, { errorMessage: listLabels.saveDateError })),
        context: mutationContext,
        mutationPayload: payload,
      })
      if (subjectType === 'ruleset') await refreshRuleSets()
      await refreshAvailability()
    } catch (error) {
      if (surfaceRecordConflict(error, t, { onRefresh: refreshAfterRuleSetConflict })) return
      reportTelemetryError(error, { module: 'planner', code: 'planner.date_delete_failed' })
      flash(error instanceof Error ? error.message : listLabels.saveDateError, 'error')
    }
  }, [usingRuleSet, isReadOnly, confirm, listLabels, subjectType, subjectId, timezone, runMutation, mutationContext,
    refreshRuleSets, refreshAvailability, t, refreshAfterRuleSetConflict])

  const handleSlotClick = React.useCallback((slot: ScheduleSlot) => {
    if (usingRuleSet || isReadOnly) return
    openEditor('date', { date: slot.start })
  }, [openEditor, usingRuleSet, isReadOnly])

  const handleItemClick = React.useCallback((item: ScheduleItem) => {
    if (usingRuleSet || isReadOnly) return
    const rule = item.metadata?.rule as AvailabilityRule | undefined
    if (!rule || !activeRules.some((activeRule) => activeRule.id === rule.id)) return
    const window = resolveRuleWallWindow(rule)
    if (window.repeat === 'weekly') {
      const weekday = window.weekday
      const rules = activeRules.filter((candidate) => {
        const candidateWindow = resolveRuleWallWindow(candidate)
        return candidateWindow.repeat === 'weekly' && candidateWindow.weekday === weekday
      })
      openEditor('weekday', { weekday, rules })
    } else {
      const dateKey = window.dateKey
      const rules = activeRules.filter((candidate) => {
        const candidateWindow = resolveRuleWallWindow(candidate)
        return candidateWindow.repeat === 'once' && candidateWindow.dateKey === dateKey
      })
      openEditor('date', { date: parseDateInput(dateKey) ?? undefined, rules })
    }
  }, [activeRules, openEditor, usingRuleSet, isReadOnly])

  return (
    <>
      <div className="rounded-xl border bg-card p-4 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-foreground">
              {listLabels.title}
            </h2>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="icon"
              onClick={() => setViewMode('list')}
              aria-label={listLabels.listLabel}
              title={listLabels.listLabel}
              className={viewMode === 'list' ? 'bg-accent text-accent-foreground' : undefined}
            >
              <List className="size-4" aria-hidden />
            </Button>
            <Button
              type="button"
              variant="outline"
              size="icon"
              onClick={() => setViewMode('calendar')}
              aria-label={listLabels.calendarLabel}
              title={listLabels.calendarLabel}
              className={viewMode === 'calendar' ? 'bg-accent text-accent-foreground' : undefined}
            >
              <Calendar className="size-4" aria-hidden />
            </Button>
          </div>
        </div>

        <div className="mt-4 space-y-3">
          {onRulesetChange ? (
            <div className="flex flex-wrap items-center gap-3">
              <label className="text-xs font-medium text-muted-foreground">
                {listLabels.ruleSetLabel}
              </label>
              {ruleSetsLoading ? (
                <span className="text-xs text-muted-foreground">{listLabels.ruleSetLoading}</span>
              ) : (
                <Select
                  value={resolveRuleSetSelectValue(ruleSets, effectiveRulesetId)}
                  onValueChange={(value) => {
                    void handleRuleSetChange(value ? value : null)
                  }}
                  disabled={isReadOnly}
                >
                  <SelectTrigger size="sm" className="w-auto min-w-[10rem]">
                    <SelectValue placeholder={listLabels.ruleSetPlaceholder} />
                  </SelectTrigger>
                  <SelectContent>
                    {ruleSets.map((ruleSet) => (
                      <SelectItem key={ruleSet.id} value={ruleSet.id}>
                        {ruleSet.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
              <Button type="button" variant="outline" size="sm" onClick={() => setCreateRuleSetOpen(true)} disabled={isReadOnly}>
                <Plus className="size-4 mr-2" aria-hidden />
                {listLabels.ruleSetCreateLabel}
              </Button>
              {effectiveRulesetId && usingRuleSet ? (
                <Button type="button" variant="outline" size="sm" onClick={handleCustomize} disabled={isReadOnly}>
                  {listLabels.ruleSetCustomize}
                </Button>
              ) : null}
              {effectiveRulesetId && !usingRuleSet ? (
                <Button type="button" variant="ghost" size="sm" onClick={handleResetToRuleSet} disabled={isReadOnly}>
                  {listLabels.ruleSetReset}
                </Button>
              ) : null}
              {allowRuleSetDelete && effectiveRulesetId ? (
                <Button
                  type="button"
                  variant="destructive-outline"
                  size="sm"
                  onClick={() => { void handleDeleteRuleSet() }}
                  disabled={isReadOnly}
                >
                  <Trash2 className="size-4 mr-2" aria-hidden />
                  {listLabels.ruleSetDelete}
                </Button>
              ) : null}
            </div>
          ) : null}

          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>{listLabels.timezoneLabel}</span>
            <div className="w-[220px]">
              <ComboboxInput
                value={timezone}
                onChange={handleTimezoneChange}
                suggestions={timezoneOptions}
                placeholder={listLabels.timezonePlaceholder}
                allowCustomValues
                disabled={isReadOnly || usingRuleSet}
              />
            </div>
          </div>
        </div>

        <div className="mt-6">
          {isLoading ? (
            <LoadingMessage label={listLabels.scheduleLoading} />
          ) : error ? (
            <ErrorMessage label={error} />
          ) : viewMode === 'calendar' ? (
            <>
              {scheduleOverlay && overlayResult === undefined ? (
                <LoadingMessage className="mb-4" label={scheduleOverlay.labels.loading} />
              ) : null}
              {scheduleOverlay && (overlayResult === null || overlayResult?.truncated) ? (
                <Alert status="information" size="sm" className="mb-4">
                  <AlertDescription>
                    {overlayResult === null ? scheduleOverlay.labels.unavailable : scheduleOverlay.labels.partial}
                  </AlertDescription>
                </Alert>
              ) : null}
              <ScheduleView
                items={scheduleItems}
                view={scheduleView}
                range={range}
                timezone={timezone}
                onRangeChange={setRange}
                onViewChange={setScheduleView}
                onTimezoneChange={isReadOnly || usingRuleSet ? undefined : handleTimezoneChange}
                onItemClick={handleItemClick}
                onSlotClick={handleSlotClick}
              />
            </>
          ) : (
            <div className="grid gap-6 lg:grid-cols-2">
              {usingRuleSet ? (
                <div className="lg:col-span-2 rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
                  {listLabels.customizePrompt}
                </div>
              ) : null}
              <section>
                <div className="flex items-center justify-between">
                  <div>
                    <div className="flex items-center gap-2">
                      <h3 className="text-base font-semibold">{listLabels.weeklyTitle}</h3>
                      {isWeeklyAutoSaving ? (
                        <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                          <Spinner size="sm" />
                          {t('ui.forms.status.saving', 'Saving...')}
                        </span>
                      ) : null}
                    </div>
                    <p className="text-sm text-muted-foreground">{listLabels.weeklySubtitle}</p>
                  </div>
                </div>
                <div className="mt-4 space-y-3">
                  {DAY_LABELS.map((day, index) => {
    const windows = weeklyWindows[index] ?? []
                    return (
                      <div key={day.code} className="flex flex-wrap items-start gap-3 border-b py-3 last:border-0">
                        <div className="flex w-10 justify-center">
                          <span className="flex h-8 w-8 items-center justify-center rounded-full bg-muted text-xs font-semibold">
                            {day.short}
                          </span>
                        </div>
                        <div className="flex-1 space-y-2">
                          {windows.length === 0 ? (
                            <p className="text-sm text-muted-foreground">{listLabels.noHours}</p>
                          ) : (
                            windows.map((window, windowIndex) => {
                              const windowError = weeklyWindowErrors[index]?.[windowIndex] ?? null
                              const errorClass = windowError ? 'border-status-error-border aria-invalid:ring-destructive' : ''
                              return (
                                <div key={`${day.code}-${windowIndex}`} className="space-y-1">
                                  <div className="flex flex-wrap items-center gap-2" {...tourAnchorProps('planner.schedule.slot', { weekday: index, time: window.start })}>
                                    <TimePicker
                                      value={window.start}
                                      onChange={(value) => handleWeeklyWindowChange(index, windowIndex, { ...window, start: value ?? '' })}
                                      className={`w-[120px] ${errorClass}`}
                                      disabled={usingRuleSet || isReadOnly}
                                      showClearButton={false}
                                    />
                                    <span className="text-sm text-muted-foreground">-</span>
                                    <TimePicker
                                      value={window.end}
                                      onChange={(value) => handleWeeklyWindowChange(index, windowIndex, { ...window, end: value ?? '' })}
                                      className={`w-[120px] ${errorClass}`}
                                      disabled={usingRuleSet || isReadOnly}
                                      showClearButton={false}
                                    />
                                    <Button
                                      type="button"
                                      variant="outline"
                                      size="icon"
                                      onClick={() => handleWeeklyWindowRemove(index, windowIndex)}
                                      {...tourAnchorProps('planner.schedule.slot-remove', { weekday: index, time: window.start })}
                                      disabled={usingRuleSet || isReadOnly}
                                      aria-label={listLabels.removeWindow}
                                    >
                                      <Trash2 className="size-4" aria-hidden />
                                    </Button>
                                  </div>
                                  {windowError ? (
                                    <div className="text-xs text-status-error-text">{windowError}</div>
                                  ) : null}
                                </div>
                              )
                            })
                          )}
                          <Button type="button" variant="outline" size="sm" onClick={() => handleWeeklyWindowAdd(index)} disabled={usingRuleSet || isReadOnly}>
                            <Plus className="size-4 mr-2" aria-hidden />
                            {listLabels.addWindow}
                          </Button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </section>
              <section>
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="text-base font-semibold">{listLabels.dateSpecificTitle}</h3>
                    <p className="text-sm text-muted-foreground">{listLabels.dateSpecificSubtitle}</p>
                  </div>
                  <Button type="button" variant="outline" size="sm" onClick={() => openEditor('date')} disabled={usingRuleSet || isReadOnly}>
                    <Clock className="size-4 mr-2" aria-hidden />
                    {listLabels.addHours}
                  </Button>
                </div>
                <div className="mt-4 space-y-3">
                  {Array.from(dateGroups.entries()).map(([date, rules]) => {
                    const weekdayIndex = getWeekdayIndex(date)
                    const weekdayLabel = weekdayIndex === null ? null : DAY_LABELS[weekdayIndex]
                    const weekdayText = weekdayLabel ? t(weekdayLabel.nameKey, weekdayLabel.fallback) : date
                    const weekdayShort = weekdayLabel ? weekdayLabel.short : '?'
                    const unavailableRule = rules.find((rule) => rule.kind === 'unavailability')
                    const unavailableReason = resolveRuleReasonValue(unavailableRule)
                    const lockUnavailabilityActions = Boolean(unavailableRule) && !canManageUnavailability
                    return (
                      <div key={date} className="flex flex-wrap items-start gap-3 border-b py-3 last:border-0">
                        <div className="flex w-10 justify-center pt-1">
                          <span
                            className="flex h-8 w-8 items-center justify-center rounded-full bg-muted text-xs font-semibold"
                            aria-label={weekdayText}
                            title={weekdayText}
                          >
                            {weekdayShort}
                          </span>
                        </div>
                        <div className="flex-1 space-y-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <div className="flex items-center gap-2 text-sm font-semibold">
                                <Calendar className="size-4 text-muted-foreground" aria-hidden />
                                <span>{date}</span>
                              </div>
                              <div className="text-xs text-muted-foreground">{weekdayText}</div>
                            </div>
                            <div className="flex items-center gap-2">
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                onClick={() => openEditor('date', { date: new Date(`${date}T00:00:00`), rules })}
                                disabled={usingRuleSet || isReadOnly || lockUnavailabilityActions}
                              >
                                <PencilLine className="size-4 mr-2" aria-hidden />
                                {listLabels.editTitle}
                              </Button>
                              <Button
                                type="button"
                                variant="outline"
                                size="icon"
                                onClick={() => void handleDeleteDate(date, rules)}
                                disabled={usingRuleSet || isReadOnly || lockUnavailabilityActions}
                                aria-label={listLabels.removeWindow}
                              >
                                <Trash2 className="size-4" aria-hidden />
                              </Button>
                            </div>
                          </div>
                          <div className="space-y-1 text-sm text-muted-foreground">
                            {unavailableRule ? (
                              <div className="space-y-1">
                                <div className="font-medium text-foreground">{listLabels.unavailableTitle}</div>
                                {unavailableReason ? (
                                  <div className="text-xs text-muted-foreground">
                                    {localizeUnavailabilityReasonLabel(t, unavailableReason)}
                                  </div>
                                ) : null}
                                {unavailableRule.note ? (
                                  <div className="text-xs text-muted-foreground">{unavailableRule.note}</div>
                                ) : null}
                              </div>
                            ) : (
                              buildWindowsFromRules(rules).map((window, index) => (
                                <div key={`${date}-${index}`}>
                                  {window.start} - {window.end}
                                </div>
                              ))
                            )}
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </section>
            </div>
          )}
        </div>
      </div>

      <Dialog
        open={editorOpen}
        onOpenChange={(open) => {
          if (!open) {
            setEditorOpen(false)
            setEditorRules([])
            setEditorUnavailable(false)
            setEditorNote('')
            setEditorReasonEntryId(null)
            setEditorReasonValue('')
          }
        }}
      >
        <DialogContent
          ref={dialogRef}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
              event.preventDefault()
              void handleEditorSubmit()
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {editorRules.length ? listLabels.editTitle : listLabels.addTitle}
            </DialogTitle>
          </DialogHeader>
          <CrudForm
            embedded
            fields={[
              {
                id: 'availabilityEditor',
                label: listLabels.applyScopeLabel,
                type: 'custom',
                component: () => (
                  <div className="space-y-4">
                    <div className="space-y-4">
                      <div className="space-y-2">
                        <Tabs
                          value={editorScope}
                          onValueChange={(value) => {
                            const nextScope = value as 'date' | 'weekday'
                            setEditorScope(nextScope)
                            if (nextScope === 'weekday') {
                              setEditorUnavailable(false)
                              setEditorNote('')
                              setEditorReasonEntryId(null)
                              setEditorReasonValue('')
                            }
                          }}
                          variant="underline"
                        >
                          <TabsList aria-label={listLabels.applyScopeLabel}>
                            <TabsTrigger value="date">{listLabels.applyScopeDate}</TabsTrigger>
                            <TabsTrigger value="weekday">{listLabels.editAllLabel}</TabsTrigger>
                          </TabsList>
                        </Tabs>
                      </div>

                      {editorScope === 'date' ? (
                        <div className="space-y-2">
                          {editorDates.map((value, index) => (
                            <div key={`${value}-${index}`} className="flex items-center gap-2">
                              <Input
                                type="date"
                                value={value}
                                onChange={(event) => handleEditorDateChange(index, event.target.value)}
                              />
                              <Button
                                type="button"
                                variant="outline"
                                size="icon"
                                onClick={() => handleEditorDateRemove(index)}
                                aria-label={listLabels.removeWindow}
                              >
                                <Trash2 className="size-4" aria-hidden />
                              </Button>
                            </div>
                          ))}
                          <Button type="button" variant="outline" size="sm" onClick={handleEditorDateAdd}>
                            <Plus className="size-4 mr-2" aria-hidden />
                            {listLabels.addDateLabel}
                          </Button>
                          <label
                            htmlFor="availability-unavailable-toggle"
                            className="flex cursor-pointer items-start gap-2 pt-2 text-sm"
                          >
                            <Checkbox
                              id="availability-unavailable-toggle"
                              checked={editorUnavailable}
                              disabled={!canManageUnavailability}
                              onCheckedChange={(value) => {
                                const checked = value === true
                                setEditorUnavailable(checked)
                                if (!checked) {
                                  setEditorNote('')
                                  setEditorReasonEntryId(null)
                                  setEditorReasonValue('')
                                }
                              }}
                            />
                            <div>
                              <div className="font-medium text-foreground">{listLabels.unavailableLabel}</div>
                              <div className="text-xs text-muted-foreground">{listLabels.unavailableHelp}</div>
                            </div>
                          </label>
                          {editorUnavailable ? (
                            <div className="space-y-3">
                              {isClientModuleEnabled('dictionaries') !== false ? (
                                <div className="space-y-2">
                                  <label className="text-xs font-medium text-muted-foreground">{listLabels.unavailableReasonLabel}</label>
                                  <DictionaryEntrySelect
                                    value={editorReasonEntryId ?? undefined}
                                    onChange={(next) => {
                                      setEditorReasonEntryId(next ?? null)
                                      setEditorReasonValue('')
                                    }}
                                    fetchOptions={fetchUnavailabilityReasonOptions}
                                    createOption={createUnavailabilityReasonOption}
                                    labels={unavailableReasonLabels}
                                    selectClassName="w-full"
                                    sortOptions="none"
                                    manageHref="/backend/config/dictionaries"
                                    disabled={!canManageUnavailability}
                                  />
                                </div>
                              ) : null}
                              <div className="space-y-2">
                                <label className="text-xs font-medium text-muted-foreground">{listLabels.unavailableNoteLabel}</label>
                                <Input
                                  type="text"
                                  value={editorNote}
                                  placeholder={listLabels.unavailableNotePlaceholder}
                                  disabled={!canManageUnavailability}
                                  onChange={(event) => setEditorNote(event.target.value)}
                                />
                              </div>
                            </div>
                          ) : null}
                        </div>
                      ) : (
                        <div className="space-y-2">
                          <label className="text-xs text-muted-foreground">{listLabels.applyScopeWeekday}</label>
                          <Select
                            value={String(editorWeekday)}
                            onValueChange={(value) => setEditorWeekday(Number(value))}
                          >
                            <SelectTrigger size="sm" className="w-auto min-w-[8rem]">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {DAY_LABELS.map((day, index) => (
                                <SelectItem key={day.code} value={String(index)}>
                                  {t(day.nameKey, day.fallback)}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      )}

                      {editorUnavailable && editorScope === 'date' ? null : (
                        <div className="space-y-2">
                          <label className="text-xs font-medium text-muted-foreground">{listLabels.windowsLabel}</label>
                          {editorWindows.map((window, index) => {
                            const windowError = editorWindowErrors[index] ?? null
                            const errorClass = windowError ? 'border-status-error-border aria-invalid:ring-destructive' : ''
                            return (
                              <div key={`${index}-${window.start}`} className="space-y-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <TimePicker
                                    value={window.start}
                                    onChange={(value) => handleEditorWindowChange(index, { ...window, start: value ?? '' })}
                                    className={`w-[120px] ${errorClass}`}
                                    showClearButton={false}
                                  />
                                  <span className="text-sm text-muted-foreground">-</span>
                                  <TimePicker
                                    value={window.end}
                                    onChange={(value) => handleEditorWindowChange(index, { ...window, end: value ?? '' })}
                                    className={`w-[120px] ${errorClass}`}
                                    showClearButton={false}
                                  />
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="icon"
                                    onClick={() => handleEditorWindowRemove(index)}
                                    aria-label={listLabels.removeWindow}
                                  >
                                    <Trash2 className="size-4" aria-hidden />
                                  </Button>
                                </div>
                                {windowError ? (
                                  <div className="text-xs text-status-error-text">{windowError}</div>
                                ) : null}
                              </div>
                            )
                          })}
                          <Button type="button" variant="outline" size="sm" onClick={handleEditorWindowAdd}>
                            <Plus className="size-4 mr-2" aria-hidden />
                            {listLabels.addWindow}
                          </Button>
                        </div>
                      )}
                    </div>
                  </div>
                ),
              },
            ]}
            onSubmit={handleEditorSubmit}
            submitLabel={listLabels.applyLabel}
            extraActions={(
              <Button type="button" variant="ghost" onClick={() => setEditorOpen(false)}>
                {listLabels.cancelLabel}
              </Button>
            )}
          />
        </DialogContent>
      </Dialog>

      <Dialog
        open={createRuleSetOpen}
        onOpenChange={(open) => setCreateRuleSetOpen(open)}
      >
        <DialogContent
          ref={createRuleSetDialogRef}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
              event.preventDefault()
              const form = createRuleSetDialogRef.current?.querySelector('form')
              form?.requestSubmit()
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>{listLabels.ruleSetCreateTitle}</DialogTitle>
          </DialogHeader>
          <CrudForm<RuleSetFormValues>
            embedded
            schema={ruleSetFormSchema}
            fields={ruleSetFormFields}
            initialValues={ruleSetInitialValues}
            onSubmit={handleCreateRuleSet}
            submitLabel={listLabels.ruleSetCreateSubmit}
            extraActions={(
              <Button type="button" variant="ghost" onClick={() => setCreateRuleSetOpen(false)}>
                {listLabels.cancelLabel}
              </Button>
            )}
          />
        </DialogContent>
      </Dialog>
      {ConfirmDialogElement}
    </>
  )
}
