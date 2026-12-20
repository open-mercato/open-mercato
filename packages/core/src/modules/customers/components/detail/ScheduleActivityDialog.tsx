'use client'

import * as React from 'react'
import { Users, Phone, Check, Mail, Calendar, X, StickyNote } from 'lucide-react'
import { cn } from '@open-mercato/shared/lib/utils'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayTime } from '@open-mercato/ui/primitives/date-format'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { validatePhoneNumber } from '@open-mercato/shared/lib/phone'
import { apiCallOrThrow, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader, extractOptimisticLockConflict } from '@open-mercato/ui/backend/utils/optimisticLock'
import { mapCrudServerErrorToFormErrors } from '@open-mercato/ui/backend/utils/serverErrors'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Dialog, DialogContent, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { useDialogKeyHandler } from '@open-mercato/ui/hooks/useDialogKeyHandler'
import { VisuallyHidden } from '@radix-ui/react-visually-hidden'
import { PhoneNumberField, SwitchableMarkdownInput } from '@open-mercato/ui/backend/inputs'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import {
  useScheduleFormState,
  FIELD_VISIBILITY,
  isDateRequired,
  isTimeRequired,
  getFieldLabel,
  resolveScheduleActivityType,
  DateTimeFields,
  ParticipantsField,
  LocationField,
  FooterFields,
  LinkedEntitiesField,
} from './schedule'
import type { ActivityType, ScheduleActivityEditData } from './schedule'
import { scheduleOffsetMinutes, scheduleWallTimeToInstant } from './schedule/scheduleWallTime'
import { parseRecurrenceCount } from './schedule/recurrenceCount'
import { isRecurrenceEndBeforeStart } from './schedule/recurrenceEndDate'
import { runGuardedActivityWrite } from './activityRefresh'
import { PRIORITY_NUMBER, priorityFromNumber, type EditorPriority } from '../../lib/calendar/editorPayload'
import { selectedEventType, useEventTypeCatalog } from '../calendar/editor/useEventTypeCatalog'

const TYPE_TABS: Array<{ type: ActivityType; icon: React.ComponentType<{ className?: string }>; labelKey: string; fallback: string }> = [
  { type: 'meeting', icon: Users, labelKey: 'customers.schedule.types.meeting', fallback: 'Meeting' },
  { type: 'call', icon: Phone, labelKey: 'customers.schedule.types.call', fallback: 'Call' },
  { type: 'task', icon: Check, labelKey: 'customers.schedule.types.task', fallback: 'Task' },
  { type: 'email', icon: Mail, labelKey: 'customers.schedule.types.email', fallback: 'Email' },
  { type: 'note', icon: StickyNote, labelKey: 'customers.schedule.types.note', fallback: 'Note' },
]

type DialogChrome = { titleKey: string; titleFallback: string; subtitleKey: string; subtitleFallback: string; saveKey: string; saveFallback: string; saveIcon: React.ComponentType<{ className?: string }> }

const TYPE_CHROME: Record<ActivityType, DialogChrome> = {
  meeting: {
    titleKey: 'customers.schedule.meeting.title', titleFallback: 'New meeting',
    subtitleKey: 'customers.schedule.meeting.subtitle', subtitleFallback: 'Block time on the calendar with attendees',
    saveKey: 'customers.schedule.meeting.save', saveFallback: 'Save activity', saveIcon: Calendar,
  },
  call: {
    titleKey: 'customers.schedule.call.title', titleFallback: 'Log call',
    subtitleKey: 'customers.schedule.call.subtitle', subtitleFallback: 'Log a call you just had or schedule one',
    saveKey: 'customers.schedule.call.save', saveFallback: 'Log call', saveIcon: Phone,
  },
  task: {
    titleKey: 'customers.schedule.task.title', titleFallback: 'New task',
    subtitleKey: 'customers.schedule.task.subtitle', subtitleFallback: 'Capture something to follow up on',
    saveKey: 'customers.schedule.task.save', saveFallback: 'Save task', saveIcon: Check,
  },
  email: {
    titleKey: 'customers.schedule.email.title', titleFallback: 'Compose email',
    subtitleKey: 'customers.schedule.email.subtitle', subtitleFallback: 'Compose and send a tracked email',
    saveKey: 'customers.schedule.email.save', saveFallback: 'Send email', saveIcon: Mail,
  },
  note: {
    titleKey: 'customers.schedule.note.title', titleFallback: 'Add note',
    subtitleKey: 'customers.schedule.note.subtitle', subtitleFallback: 'Write down a note about this interaction',
    saveKey: 'customers.schedule.note.save', saveFallback: 'Save note', saveIcon: StickyNote,
  },
}

const CALL_DIRECTIONS: Array<{ key: 'outbound' | 'inbound'; labelKey: string; labelFallback: string; dot: string }> = [
  { key: 'outbound', labelKey: 'customers.schedule.call.direction.outbound', labelFallback: 'Outbound', dot: 'bg-status-info-icon' },
  { key: 'inbound', labelKey: 'customers.schedule.call.direction.inbound', labelFallback: 'Inbound', dot: 'bg-status-success-icon' },
]

// Task priority is the interaction's own nullable `priority` column (0-100), not a
// custom field — the same scale `CalendarEventEditor` writes through
// `PRIORITY_NUMBER` / `priorityFromNumber`. `null` means "no priority set", which the
// column allows (#5943). Dot colours mirror the calendar editor's `PRIORITY_META` so
// both controls render the same value identically.
type TaskPriorityValue = EditorPriority | null

const TASK_PRIORITIES: Array<{ key: TaskPriorityValue; labelKey: string; labelFallback: string; dot: string }> = [
  { key: null, labelKey: 'customers.schedule.task.priority.none', labelFallback: 'None', dot: 'bg-muted' },
  { key: 'low', labelKey: 'customers.schedule.task.priority.low', labelFallback: 'Low', dot: 'bg-status-info-icon' },
  { key: 'medium', labelKey: 'customers.schedule.task.priority.medium', labelFallback: 'Medium', dot: 'bg-muted-foreground' },
  { key: 'high', labelKey: 'customers.schedule.task.priority.high', labelFallback: 'High', dot: 'bg-status-error-icon' },
]

function readTaskPriorityNumber(raw: { priority?: unknown } | null | undefined): number | null {
  return typeof raw?.priority === 'number' && !Number.isNaN(raw.priority) ? raw.priority : null
}

// `TaskForm` writes any 0-100 value while these chips only offer three buckets, so a
// save that did not touch the control must keep the stored number rather than snap it
// to the bucket midpoint — `priority` is a sortable column, so rewriting 100 as 90
// would silently reorder tasks the user never edited.
function buildTaskPriorityPayload(level: TaskPriorityValue, seeded: number | null): number | null {
  if (!level) return null
  if (seeded !== null && priorityFromNumber(seeded) === level) return seeded
  return PRIORITY_NUMBER[level]
}

interface ScheduleActivityDialogProps {
  open: boolean
  onClose: () => void
  entityId: string
  dealId?: string | null
  organizationId?: string | null
  entityName?: string
  companyName?: string | null
  entityType: 'company' | 'person' | 'deal'
  onActivityCreated?: () => void
  /** When provided, dialog opens in edit mode with pre-filled data */
  editData?: ScheduleActivityEditData | null
  /** Default country ISO2 code for phone number input when value is empty/unparsed */
  defaultCountryIso2?: string
}

export function ScheduleActivityDialog({
  open,
  onClose,
  entityId,
  dealId = null,
  organizationId = null,
  entityName,
  companyName,
  entityType,
  onActivityCreated,
  editData,
  defaultCountryIso2,
}: ScheduleActivityDialogProps) {
  const t = useT()
  const locale = useLocale()
  const scopeVersion = useOrganizationScopeVersion()
  const isCurrentScope = React.useCallback(
    () => getCurrentOrganizationScopeVersion() === scopeVersion,
    [scopeVersion],
  )
  const needsTypeCatalog = Boolean(editData?.interactionType && !TYPE_TABS.some(({ type }) => type === editData.interactionType))
  const catalog = useEventTypeCatalog(open && needsTypeCatalog)
  const definition = needsTypeCatalog ? selectedEventType(catalog.items, editData!.interactionType!) : null
  const baseKind = definition?.behavior.baseKind
  const initialActivityType = baseKind === 'event' ? 'meeting' : baseKind
  const resolvedEditData = React.useMemo(
    () => editData && initialActivityType ? { ...editData, interactionType: initialActivityType } : editData,
    [editData, initialActivityType],
  )
  const state = useScheduleFormState({ open, editData: resolvedEditData ?? null })
  const saveInFlightRef = React.useRef(false)
  const presentationType = resolveScheduleActivityType(state.activityType)
  const [typeChanged, setTypeChanged] = React.useState(false)
  React.useEffect(() => { setTypeChanged(false) }, [open, editData])
  const keepsCustomType = needsTypeCatalog && !typeChanged && state.activityType === initialActivityType
  const catalogPending = needsTypeCatalog && catalog.status !== 'ready'
  const visibleFields = React.useMemo(() => {
    const fields = new Set(FIELD_VISIBILITY[presentationType])
    if (!keepsCustomType || !definition) return fields
    const configured = definition.behavior.fields
    if (!configured.endTime) fields.delete('duration')
    if (!configured.allDay) fields.delete('allDay')
    if (!configured.recurrence) fields.delete('recurrence')
    if (configured.location === 'none') fields.delete('location')
    if (configured.people === 'none') {
      fields.delete('participants')
      fields.delete('guestPermissions')
    }
    return fields
  }, [presentationType, keepsCustomType, definition])
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const isEditing = Boolean(editData?.id)
  const chrome = TYPE_CHROME[presentationType]
  const SaveIcon = chrome.saveIcon
  const [callDirection, setCallDirection] = React.useState<'outbound' | 'inbound'>('outbound')
  const [callPhoneNumber, setCallPhoneNumber] = React.useState('')
  const [callPhoneError, setCallPhoneError] = React.useState<string | null>(null)
  const [taskPriority, setTaskPriority] = React.useState<TaskPriorityValue>(null)
  const [seededTaskPriority, setSeededTaskPriority] = React.useState<number | null>(null)
  const callPhoneInvalidMessage = React.useMemo(
    () =>
      t(
        'customers.activities.errors.phoneInvalid',
        'Enter a valid phone number with country code (e.g. +1 212 555 1234)',
      ),
    [t],
  )
  const translateErrorMessage = React.useCallback(
    (message: string | undefined, fallback: string) => {
      const key = typeof message === 'string' ? message.trim() : ''
      return key ? t(key, key) : fallback
    },
    [t],
  )

  React.useEffect(() => {
    if (!open) return
    const raw = editData as (Record<string, unknown> & { customValues?: unknown; phoneNumber?: unknown; priority?: unknown }) | null | undefined
    const cv = (raw?.customValues && typeof raw.customValues === 'object' ? raw.customValues : null) as Record<string, unknown> | null
    setCallDirection(typeof cv?.callDirection === 'string' && cv.callDirection === 'inbound' ? 'inbound' : 'outbound')
    // Seed phone number from either top-level `phoneNumber` (newer write path)
    // or legacy `customValues.callPhoneNumber` so previously-saved calls still
    // round-trip on edit (#1808).
    const seededPhone =
      typeof raw?.phoneNumber === 'string' && raw.phoneNumber.trim().length > 0
        ? raw.phoneNumber
        : typeof cv?.callPhoneNumber === 'string'
          ? cv.callPhoneNumber
          : ''
    setCallPhoneNumber(seededPhone)
    setCallPhoneError(null)
    const seededPriority = readTaskPriorityNumber(raw)
    setSeededTaskPriority(seededPriority)
    setTaskPriority(seededPriority === null ? null : priorityFromNumber(seededPriority))
  }, [open, editData])

  // Reset per-type chip state when the user switches activity type in create mode.
  // In edit mode, the persisted customValues should win, so we skip the reset.
  React.useEffect(() => {
    if (!open || isEditing) return
    setCallDirection('outbound')
    setCallPhoneNumber('')
    setCallPhoneError(null)
    setTaskPriority(null)
    setSeededTaskPriority(null)
  }, [state.activityType, open, isEditing])

  const handleCallPhoneChange = React.useCallback((next: string | undefined) => {
    setCallPhoneNumber(next ?? '')
    setCallPhoneError(null)
  }, [])

  const formSnapshot = React.useMemo(() => JSON.stringify({
    activityType: state.activityType,
    title: state.title,
    date: state.date,
    startTime: state.startTime,
    duration: state.duration,
    allDay: state.allDay,
    description: state.description,
    location: state.location,
    reminderMinutes: state.reminderMinutes,
    participants: state.participants,
    linkedEntities: state.linkedEntities,
    recurrenceEnabled: state.recurrenceEnabled,
    recurrenceDays: state.recurrenceDays,
    recurrenceEndType: state.recurrenceEndType,
    recurrenceCount: state.recurrenceCount,
    recurrenceEndDate: state.recurrenceEndDate,
    guestPermissions: state.guestPermissions,
  }), [
    state.activityType, state.title, state.date, state.startTime, state.duration, state.allDay,
    state.description, state.location, state.reminderMinutes, state.participants,
    state.linkedEntities, state.recurrenceEnabled, state.recurrenceDays, state.recurrenceEndType,
    state.recurrenceCount, state.recurrenceEndDate, state.guestPermissions,
  ])
  const initialSnapshotRef = React.useRef<string | null>(null)
  const editedNullableFields = React.useRef(new Set<'allDay' | 'reminderMinutes'>())
  const scheduleEditedRef = React.useRef(false)
  React.useEffect(() => {
    editedNullableFields.current.clear()
    scheduleEditedRef.current = false
  }, [open, editData])
  const snapshotOpenKeyRef = React.useRef<string | null>(null)
  const snapshotSettleCountRef = React.useRef(0)
  const closeConfirmPendingRef = React.useRef(false)
  const openKey = open ? `${editData?.id ?? 'new'}:${initialActivityType ?? ''}` : null
  React.useEffect(() => {
    if (!open) {
      initialSnapshotRef.current = null
      snapshotOpenKeyRef.current = null
      snapshotSettleCountRef.current = 0
      return
    }
    if (snapshotOpenKeyRef.current !== openKey) {
      snapshotOpenKeyRef.current = openKey
      snapshotSettleCountRef.current = 0
      initialSnapshotRef.current = null
    }
    if (snapshotSettleCountRef.current < 2) {
      initialSnapshotRef.current = formSnapshot
      snapshotSettleCountRef.current += 1
    }
  }, [open, openKey, formSnapshot])

  const isDirty = React.useCallback(() => {
    if (initialSnapshotRef.current == null) return false
    return initialSnapshotRef.current !== formSnapshot
  }, [formSnapshot])
  const latestFormRef = React.useRef({ openKey, formSnapshot, callDirection, callPhoneNumber, taskPriority })
  React.useEffect(() => {
    latestFormRef.current = { openKey, formSnapshot, callDirection, callPhoneNumber, taskPriority }
  }, [openKey, formSnapshot, callDirection, callPhoneNumber, taskPriority])

  const guardedClose = React.useCallback(async () => {
    if (closeConfirmPendingRef.current) return
    if (!isDirty()) {
      onClose()
      return
    }
    closeConfirmPendingRef.current = true
    try {
      const ok = await confirm({
        title: t('customers.schedule.discardConfirm.title', 'Discard unsaved changes?'),
        description: t(
          'customers.schedule.discardConfirm.description',
          'You have unsaved edits in this activity. Save them first or continue to discard them.',
        ),
        confirmText: t('customers.schedule.discardConfirm.confirm', 'Discard'),
        cancelText: t('customers.schedule.discardConfirm.cancel', 'Keep editing'),
        variant: 'destructive',
      })
      if (ok) onClose()
    } finally {
      closeConfirmPendingRef.current = false
    }
  }, [confirm, isDirty, onClose, t])

  const mutationContextId = React.useMemo(
    () => `customer-activity:${entityType}:${entityId}`,
    [entityId, entityType],
  )
  const { runMutation, retryLastMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    resourceId: string
    entityType: 'company' | 'person' | 'deal'
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: mutationContextId,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })
  const mutationContext = React.useMemo(
    () => ({
      formId: mutationContextId,
      resourceKind:
        entityType === 'company'
          ? 'customers.company'
          : entityType === 'person'
            ? 'customers.person'
            : 'customers.deal',
      resourceId: entityId,
      entityType,
      retryLastMutation,
    }),
    [entityId, entityType, mutationContextId, retryLastMutation],
  )
  const runGuardedMutation = React.useCallback(
    async <T,>(
      operation: () => Promise<T>,
      mutationPayload?: Record<string, unknown>,
      onSuccess?: () => void | Promise<void>,
    ) =>
      runMutation({
        operation,
        isCurrent: isCurrentScope,
        mutationPayload,
        onSuccess,
        context: mutationContext,
      }),
    [isCurrentScope, mutationContext, runMutation],
  )

  // Conflict detection -- debounced check when date/time/duration changes
  React.useEffect(() => {
    if (!open || state.allDay || !state.date || !state.startTime) {
      state.setConflict(null)
      return
    }
    const timer = setTimeout(async () => {
      try {
        const offsetMinutes = scheduleOffsetMinutes(state.date, state.startTime)
        const params = new URLSearchParams({
          date: state.date,
          startTime: state.startTime,
          duration: String(state.duration),
        })
        if (editData?.id) {
          params.set('excludeId', editData.id)
        }
        if (offsetMinutes !== null) {
          params.set('timezoneOffsetMinutes', String(offsetMinutes))
        }
        const envelope = await readApiResultOrThrow<{
          ok: boolean
          result: {
            hasConflicts: boolean
            conflicts: Array<{ id: string; title: string | null; startTime: string; endTime: string; startsAt?: string; endsAt?: string; type: string }>
          }
        }>(`/api/customers/interactions/conflicts?${params.toString()}`)
        const data = envelope?.result
        if (data?.hasConflicts && Array.isArray(data.conflicts) && data.conflicts.length > 0) {
          const descriptions = data.conflicts
            .map((c) => {
              const start = (c.startsAt ? formatDisplayTime(c.startsAt, locale) : null) ?? c.startTime
              const end = (c.endsAt ? formatDisplayTime(c.endsAt, locale) : null) ?? c.endTime
              return `${start}–${end}: ${c.title ?? c.type}`
            })
            .join(', ')
          state.setConflict(
            t('customers.schedule.conflict.description', 'Overlaps with: {{items}}', { items: descriptions }),
          )
        } else {
          state.setConflict(null)
        }
      } catch {
        state.setConflict(null)
      }
    }, 500)
    return () => clearTimeout(timer)
  }, [editData?.id, open, state.date, state.startTime, state.duration, state.allDay, t, locale]) // eslint-disable-line react-hooks/exhaustive-deps

  const trimmedDate = state.date.trim()
  const trimmedStartTime = state.startTime.trim()
  const trimmedCallPhone = callPhoneNumber.trim()
  // Only calendar-bound types must be scheduled; a task may stay an undated
  // backlog item, so blocking its save on an empty date was wrong (#5941).
  const isDateMissing = isDateRequired(presentationType) && !trimmedDate
  const isTimeMissing = isTimeRequired(presentationType) && !state.allDay && !trimmedStartTime
  const recurrenceCountValue = parseRecurrenceCount(state.recurrenceCount)
  const recurrenceApplies = state.recurrenceEnabled && visibleFields.has('recurrence')
  const isRecurrenceCountInvalid =
    recurrenceApplies && state.recurrenceEndType === 'count' && recurrenceCountValue === null
  const recurrenceEndsBeforeStart =
    recurrenceApplies && isRecurrenceEndBeforeStart(state.recurrenceEndType, state.recurrenceEndDate, trimmedDate)
  const isSubmitDisabled =
    catalogPending ||
    state.saving ||
    !state.title.trim() ||
    isDateMissing ||
    isTimeMissing ||
    isRecurrenceCountInvalid ||
    recurrenceEndsBeforeStart

  const handleSave = React.useCallback(async () => {
    if (saveInFlightRef.current || catalogPending || !isCurrentScope()) return
    if (!state.title.trim()) return
    if (isDateMissing) {
      flash(t('customers.activities.errors.dateRequired', 'Date is required'), 'error')
      return
    }
    if (isTimeMissing) {
      flash(t('customers.activities.errors.timeRequired', 'Time is required'), 'error')
      return
    }
    if (isRecurrenceCountInvalid) {
      flash(t('customers.schedule.recurrence.errors.countInvalid', 'Enter a whole number of 1 or more.'), 'error')
      return
    }
    if (recurrenceEndsBeforeStart) {
      flash(t('customers.schedule.recurrence.errors.endBeforeStart', 'The series cannot end before its first date.'), 'error')
      return
    }
    let phoneNumberForPayload: string | undefined
    if (presentationType === 'call' && trimmedCallPhone) {
      const phoneValidation = validatePhoneNumber(trimmedCallPhone)
      if (!phoneValidation.valid) {
        setCallPhoneError(callPhoneInvalidMessage)
        flash(callPhoneInvalidMessage, 'error')
        return
      }
      phoneNumberForPayload = phoneValidation.normalized ?? trimmedCallPhone
      setCallPhoneError(null)
      if (phoneNumberForPayload !== callPhoneNumber) {
        setCallPhoneNumber(phoneNumberForPayload)
      }
    }
    saveInFlightRef.current = true
    state.setSaving(true)
    const submittedForm = { ...latestFormRef.current, callPhoneNumber: phoneNumberForPayload ?? callPhoneNumber }
    try {
      // An undated activity (a backlog task) has no moment to compute — sending
      // an explicit null clears `scheduled_at` instead of posting an
      // `Invalid Date` built from an empty date string (#5941).
      const timeForPayload = state.allDay ? '00:00' : trimmedStartTime
      // The fields are the wall clock of the configured display zone (see `scheduleWallTime`).
      const scheduledAt = trimmedDate
        ? (scheduleWallTimeToInstant(trimmedDate, timeForPayload || '00:00')?.toISOString() ?? null)
        : null

      const recurrenceRule = state.recurrenceEnabled
        ? buildRecurrenceRule(state.recurrenceDays, state.recurrenceEndType, recurrenceCountValue, state.recurrenceEndDate)
        : null

      const isSaveEdit = Boolean(editData?.id)
      const customValues: Record<string, unknown> = {}
      if (presentationType === 'call') {
        customValues.callDirection = callDirection
        if (phoneNumberForPayload) customValues.callPhoneNumber = phoneNumberForPayload
      }
      // On edit, pin the payload to the activity's own linked entity when the
      // caller provided one (`editData.entityId`) rather than the `entityId` prop,
      // which tracks the host page's currently-selected entity and can differ from
      // the activity's record on multi-entity pages like the deal detail view. This
      // dialog has no entity picker, so an edit must never silently re-link (#6050).
      const payloadEntityId = isSaveEdit && editData?.entityId ? editData.entityId : entityId
      const interactionType = keepsCustomType ? editData!.interactionType : state.activityType
      const isNote = presentationType === 'note'
      const preservesNoteDetails = isSaveEdit && isNote && interactionType === editData?.interactionType
      const hiddenFieldValue = isSaveEdit && (keepsCustomType || preservesNoteDetails) ? undefined : null
      const preservesSchedule = isSaveEdit && (
        (!typeChanged && !scheduleEditedRef.current)
        || ((keepsCustomType || preservesNoteDetails) && !visibleFields.has('date'))
      )
      const preserveNullableField = (field: 'allDay' | 'reminderMinutes') =>
        isSaveEdit && editData?.[field] === null && !editedNullableFields.current.has(field)
      const body = state.description.trim() || null
      const bodyChanged = !isSaveEdit || state.description !== (editData?.body ?? '')
      const linkedEntities = state.linkedEntities.map(({ id, type, label }) => ({ id, type, label }))
      const existingLinks = editData?.linkedEntities ?? []
      const preservesNoteLinks = preservesNoteDetails && linkedEntities.length === existingLinks.length
        && linkedEntities.every((link, index) => {
          const existing = existingLinks[index]
          return link.id === existing.id && link.type === existing.type && link.label === existing.label
        })
      const normalizedOrganizationId =
        typeof organizationId === 'string' && organizationId.trim().length > 0
          ? organizationId.trim()
          : null
      const payload = {
        ...(isSaveEdit ? { id: editData!.id } : {}),
        ...(!isSaveEdit && normalizedOrganizationId ? { organizationId: normalizedOrganizationId } : {}),
        entityId: payloadEntityId,
        dealId: preservesNoteDetails ? undefined : dealId,
        interactionType,
        title: state.title.trim(),
        body: !isNote || bodyChanged ? body : undefined,
        bodyFormat: isNote && bodyChanged ? (body === null ? null : state.markdownEnabled ? 'markdown' : 'text') : undefined,
        // The dialog has no status control, so an edit must leave the stored status
        // (and its `occurredAt`) alone instead of re-opening a completed activity (#6481).
        ...(isSaveEdit ? {} : { status: 'planned' }),
        date: preservesSchedule ? undefined : trimmedDate || null,
        time: preservesSchedule ? undefined : trimmedDate ? timeForPayload || null : null,
        phoneNumber: presentationType === 'call' ? phoneNumberForPayload : undefined,
        // Only tasks expose the priority control, so other types leave the column
        // untouched rather than clearing it on a type switch (#5943).
        priority: presentationType === 'task' ? buildTaskPriorityPayload(taskPriority, seededTaskPriority) : undefined,
        scheduledAt: preservesSchedule ? undefined : scheduledAt,
        durationMinutes: visibleFields.has('duration') ? (state.allDay ? null : state.duration) : hiddenFieldValue,
        location: visibleFields.has('location') ? (state.location.trim() || null) : hiddenFieldValue,
        allDay: preserveNullableField('allDay') ? undefined : visibleFields.has('allDay') ? state.allDay : hiddenFieldValue,
        recurrenceRule: visibleFields.has('recurrence') ? recurrenceRule : hiddenFieldValue,
        recurrenceEnd: visibleFields.has('recurrence') && state.recurrenceEndType === 'date' && state.recurrenceEndDate
          ? new Date(state.recurrenceEndDate).toISOString()
          : visibleFields.has('recurrence') ? null : hiddenFieldValue,
        participants: visibleFields.has('participants')
          ? state.participants.length > 0
            ? state.participants.map((p) => ({ userId: p.userId, name: p.name, email: p.email, status: p.status ?? 'pending' }))
            : null
          : hiddenFieldValue,
        guestPermissions: visibleFields.has('participants') ? (state.participants.length > 0 ? state.guestPermissions : null) : hiddenFieldValue,
        linkedEntities: preservesNoteLinks ? undefined : linkedEntities.length > 0 ? linkedEntities : null,
        reminderMinutes: preserveNullableField('reminderMinutes') ? undefined : visibleFields.has('reminder') ? state.reminderMinutes : hiddenFieldValue,
        ...(Object.keys(customValues).length > 0 ? { customValues } : {}),
      }
      await runGuardedActivityWrite(
        runGuardedMutation,
        () => {
          const call = () =>
            apiCallOrThrow('/api/customers/interactions', {
              method: isSaveEdit ? 'PUT' : 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload),
            })
          // Optimistic lock only applies to edits — a stale modal save against a
          // concurrently changed/deleted activity surfaces the conflict bar (#2055).
          return isSaveEdit
            ? withScopedApiRequestHeaders(buildOptimisticLockHeader(editData?.updatedAt), call)
            : call()
        },
        {
          operation: isSaveEdit ? 'updateActivity' : 'createActivity',
          interactionId: editData?.id ?? null,
          interactionType: payload.interactionType,
        },
        () => {
          if (!isCurrentScope()) return
          const latestForm = latestFormRef.current
          if (
            latestForm.openKey !== null
            && latestForm.openKey === submittedForm.openKey
            && latestForm.formSnapshot === submittedForm.formSnapshot
            && latestForm.callDirection === submittedForm.callDirection
            && latestForm.callPhoneNumber === submittedForm.callPhoneNumber
            && latestForm.taskPriority === submittedForm.taskPriority
          ) {
            onClose()
          }
          return onActivityCreated?.()
        },
        'ScheduleActivityDialog',
      )
      if (!isCurrentScope()) return
      flash(t('customers.schedule.saved', 'Activity scheduled'), 'success')
      onClose()
      // Delay data reload so the dialog can unmount cleanly and Radix restores body scroll
      requestAnimationFrame(() => { if (isCurrentScope()) onActivityCreated?.() })
    } catch (err) {
      if (!isCurrentScope()) return
      // An optimistic-lock 409 was already surfaced as the persistent conflict
      // bar by `runGuardedMutation` (useGuardedMutation → surfaceRecordConflict).
      // Do NOT additionally flash the raw `record_modified` code here — that
      // showed an untranslated toast on top of the localized bar (#2055 QA).
      if (extractOptimisticLockConflict(err)) {
        onClose()
        return
      }
      const { message, fieldErrors } = mapCrudServerErrorToFormErrors(err)
      const phoneFieldError = fieldErrors?.phoneNumber
      if (presentationType === 'call' && phoneFieldError) {
        const translatedPhoneError = translateErrorMessage(phoneFieldError, callPhoneInvalidMessage)
        setCallPhoneError(translatedPhoneError)
        flash(translatedPhoneError, 'error')
        return
      }
      flash(
        translateErrorMessage(message, t('customers.schedule.error', 'Failed to schedule activity')),
        'error',
      )
    } finally {
      saveInFlightRef.current = false
      state.setSaving(false)
    }
  }, [callDirection, callPhoneInvalidMessage, callPhoneNumber, catalogPending, isCurrentScope, keepsCustomType, isDateMissing, isRecurrenceCountInvalid, recurrenceEndsBeforeStart, isTimeMissing, presentationType, state.activityType, state.allDay, state.date, state.description, dealId, state.duration, editData, entityId, state.guestPermissions, state.linkedEntities, state.location, state.markdownEnabled, onActivityCreated, onClose, state.participants, recurrenceCountValue, state.recurrenceDays, state.recurrenceEnabled, state.recurrenceEndDate, state.recurrenceEndType, state.reminderMinutes, runGuardedMutation, seededTaskPriority, state.startTime, t, taskPriority, state.title, translateErrorMessage, trimmedCallPhone, trimmedDate, trimmedStartTime, typeChanged, visibleFields]) // eslint-disable-line react-hooks/exhaustive-deps

  const handleKeyDown = useDialogKeyHandler({ onConfirm: handleSave })

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) void guardedClose() }}>
      <DialogContent
        className="flex max-h-[90vh] flex-col overflow-hidden border-border p-0 shadow-xl sm:max-w-[760px] sm:rounded-xl [&>[data-dialog-close]]:hidden"
        onKeyDown={handleKeyDown}
        aria-describedby={undefined}
      >
        {ConfirmDialogElement}
        <VisuallyHidden>
          <DialogTitle>{isEditing ? t('customers.schedule.editTitle', 'Edit activity') : t(chrome.titleKey, chrome.titleFallback)}</DialogTitle>
        </VisuallyHidden>

        {/* Header */}
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border bg-background px-6 py-5">
          <div className="flex flex-col gap-1">
            <h2 className="text-lg font-semibold leading-tight tracking-tight text-foreground">
              {isEditing ? t('customers.schedule.editTitle', 'Edit activity') : t(chrome.titleKey, chrome.titleFallback)}
            </h2>
            <p className="text-sm text-muted-foreground">
              {t(chrome.subtitleKey, chrome.subtitleFallback)}
            </p>
            {entityName ? (
              <p className="mt-0.5 text-xs text-muted-foreground/80">
                {t('customers.schedule.context', 'On timeline: {{name}}', { name: entityName })}
                {companyName ? `, ${companyName}` : ''}
              </p>
            ) : null}
          </div>
          <IconButton type="button" variant="ghost" size="sm" onClick={() => { void guardedClose() }} className="flex size-9 shrink-0 items-center justify-center rounded-md border border-border bg-background" aria-label={t('customers.schedule.cancel', 'Cancel')}>
            <X className="size-4 text-muted-foreground" />
          </IconButton>
        </div>

        <div className="flex-1 overflow-y-auto">
        <div className="flex flex-col gap-4 bg-background p-6">

        {catalogPending && (
          <Alert status={catalog.status === 'error' ? 'error' : 'information'}>
            <AlertDescription>
              {t(catalog.status === 'error' ? 'customers.calendar.editor.catalogLoadFailed' : 'customers.calendar.editor.catalogLoading')}
            </AlertDescription>
            {catalog.status === 'error' && (
              <Button type="button" variant="outline" onClick={catalog.retry}>
                {t('customers.calendar.errors.retry')}
              </Button>
            )}
          </Alert>
        )}

        {!catalogPending && <>
        {/* Conflict warning */}
        {state.conflict && (
          <Alert status="warning" className="rounded-lg">
            <AlertTitle>
              {t('customers.schedule.conflict.title', 'Calendar conflict')}
            </AlertTitle>
            <AlertDescription>{state.conflict}</AlertDescription>
          </Alert>
        )}

        {/* Type tabs — large rectangular tiles per Figma */}
        <div className="grid grid-cols-4 gap-2">
          {TYPE_TABS.map(({ type, icon: Icon, labelKey, fallback }) => {
            const isActive = state.activityType === type
            return (
              <button
                key={type}
                type="button"
                onClick={() => { setTypeChanged(true); state.setActivityType(type) }}
                aria-pressed={isActive}
                className={cn(
                  'flex h-[80px] flex-col items-center justify-center gap-2 rounded-md border text-[14px] font-semibold transition-colors',
                  isActive
                    ? 'border-transparent bg-foreground text-background'
                    : 'border-border bg-card text-muted-foreground hover:border-foreground/40 hover:text-foreground',
                )}
              >
                <Icon className="size-[18px]" />
                {t(labelKey, fallback)}
              </button>
            )
          })}
        </div>

        {/* Title */}
        <div className="flex flex-col gap-1.5">
          <label className="text-overline font-semibold text-muted-foreground tracking-wider">
            {getFieldLabel(presentationType, 'title', t, 'customers.schedule.titleLabel', 'Title')}
            <span aria-hidden="true" className="ml-1 text-status-error-text">*</span>
          </label>
          <input
            type="text"
            value={state.title}
            aria-required="true"
            onChange={(e) => state.setTitle(e.target.value)}
            placeholder={
              presentationType === 'email'
                ? t('customers.schedule.subjectPlaceholder', 'Subject...')
                : t('customers.schedule.titlePlaceholder', 'Activity title...')
            }
            className="w-full rounded-md border border-border bg-background px-3 py-2.5 text-sm text-foreground outline-none focus:border-foreground"
            autoFocus
          />
        </div>

        {/* Date/Time/Duration — placed before per-type chip rows so the call/task
            workflows match Figma 829:50 / 790:280 (date row first, then status chips). */}
        <DateTimeFields
          visible={visibleFields}
          activityType={presentationType}
          date={state.date}
          setDate={(value) => { scheduleEditedRef.current = true; state.setDate(value) }}
          startTime={state.startTime}
          setStartTime={(value) => { scheduleEditedRef.current = true; state.setStartTime(value) }}
          duration={state.duration}
          setDuration={state.setDuration}
          allDay={state.allDay}
          setAllDay={(value) => { scheduleEditedRef.current = true; editedNullableFields.current.add('allDay'); state.setAllDay(value) }}
          recurrenceEnabled={state.recurrenceEnabled}
          setRecurrenceEnabled={state.setRecurrenceEnabled}
          recurrenceDays={state.recurrenceDays}
          toggleRecurrenceDay={state.toggleRecurrenceDay}
          recurrenceEndType={state.recurrenceEndType}
          setRecurrenceEndType={state.setRecurrenceEndType}
          recurrenceCount={state.recurrenceCount}
          setRecurrenceCount={state.setRecurrenceCount}
          recurrenceEndDate={state.recurrenceEndDate}
          setRecurrenceEndDate={state.setRecurrenceEndDate}
        />

        {/* Call: Direction chips */}
        {presentationType === 'call' && (
          <div className="flex flex-col gap-3">
            <div>
              <label className="text-overline font-semibold uppercase text-muted-foreground tracking-wider">
                {t('customers.schedule.call.directionLabel', 'Direction')}
              </label>
              <div className="mt-2 flex flex-wrap gap-2">
                {CALL_DIRECTIONS.map((opt) => {
                  const isActive = callDirection === opt.key
                  return (
                    <button
                      key={opt.key}
                      type="button"
                      aria-pressed={isActive}
                      onClick={() => setCallDirection(opt.key)}
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-sm font-medium transition-colors',
                        isActive
                          ? 'border-transparent bg-foreground text-background'
                          : 'border-border bg-card text-muted-foreground hover:border-foreground/40',
                      )}
                    >
                      <span className={cn('inline-block size-1.5 rounded-full', opt.dot)} aria-hidden />
                      {t(opt.labelKey, opt.labelFallback)}
                    </button>
                  )
                })}
              </div>
            </div>
          </div>
        )}

        {/* Task: Priority chips */}
        {presentationType === 'task' && (
          <div>
            <label className="text-overline font-semibold uppercase text-muted-foreground tracking-wider">
              {t('customers.schedule.task.priorityLabel', 'Priority')}
            </label>
            <div className="mt-2 flex flex-wrap gap-2">
              {TASK_PRIORITIES.map((opt) => {
                const isActive = taskPriority === opt.key
                return (
                  <button
                    key={opt.key ?? 'none'}
                    type="button"
                    aria-pressed={isActive}
                    onClick={() => setTaskPriority(opt.key)}
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-sm font-medium transition-colors',
                      isActive
                        ? 'border-transparent bg-foreground text-background'
                        : 'border-border bg-card text-muted-foreground hover:border-foreground/40',
                    )}
                  >
                    <span className={cn('inline-block size-1.5 rounded-full', opt.dot)} aria-hidden />
                    {t(opt.labelKey, opt.labelFallback)}
                  </button>
                )
              })}
            </div>
          </div>
        )}

        {/* Participants */}
        <ParticipantsField
          visible={visibleFields}
          activityType={presentationType}
          participants={state.participants}
          setParticipants={state.setParticipants}
          removeParticipant={state.removeParticipant}
          guestPermissions={state.guestPermissions}
          setGuestPermissions={state.setGuestPermissions}
        />

        {/* Location (or phone number for calls) */}
        {presentationType === 'call' ? (
          <div className="flex flex-col gap-1.5">
            <label htmlFor="schedule-call-phone" className="text-overline font-semibold uppercase text-muted-foreground tracking-wider">
              {t('customers.schedule.call.phoneLabel', 'Phone number')}
            </label>
            <PhoneNumberField
              id="schedule-call-phone"
              value={callPhoneNumber}
              onValueChange={handleCallPhoneChange}
              placeholder={t('customers.schedule.call.phonePlaceholder', '+1 555 000 0000')}
              externalError={callPhoneError}
              invalidLabel={callPhoneInvalidMessage}
              minDigits={7}
              defaultCountryIso2={defaultCountryIso2}
            />
          </div>
        ) : (
          <LocationField
            visible={visibleFields}
            activityType={presentationType}
            location={state.location}
            setLocation={state.setLocation}
          />
        )}

        {/* Linked Entities */}
        <LinkedEntitiesField
          visible={visibleFields}
          activityType={presentationType}
          linkedEntities={state.linkedEntities}
          setLinkedEntities={state.setLinkedEntities}
        />

        {/* Description */}
        <div>
          <label className="text-overline font-semibold uppercase text-muted-foreground tracking-wider">
            {getFieldLabel(presentationType, 'description', t, 'customers.schedule.description', 'Description')}
          </label>
          <div className="mt-[8px]">
            <SwitchableMarkdownInput
              value={state.description}
              onChange={state.setDescription}
              isMarkdownEnabled={state.markdownEnabled}
              // Email bodies are plain text from other mail clients, not Markdown; `<address>`
              // or `<url>` tokens in them break the MDX editor (#5903).
              disableMarkdown={presentationType === 'email'}
              // The plain textarea defaults to 3 hidden-overflow rows, which
              // would cut off quoted replies; give email bodies room and a scrollbar.
              rows={presentationType === 'email' ? 8 : undefined}
              textareaClassName={
                presentationType === 'email'
                  ? 'w-full resize-y overflow-y-auto rounded-lg border border-muted-foreground/20 bg-background px-3 py-2 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
                  : undefined
              }
              height={120}
              placeholder={t('customers.schedule.descriptionPlaceholder', 'Add details...')}
            />
          </div>
        </div>

        <FooterFields
          activityType={presentationType}
          reminderMinutes={state.reminderMinutes}
          setReminderMinutes={(value) => { editedNullableFields.current.add('reminderMinutes'); state.setReminderMinutes(value) }}
        />
        </>}

        </div>
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-end gap-2.5 border-t border-border bg-muted/50 px-6 py-4">
          <Button type="button" variant="outline" onClick={() => { void guardedClose() }} className="rounded-md border border-input bg-background px-5 py-3 text-sm font-semibold text-foreground">
            {t('customers.schedule.cancel', 'Cancel')}
          </Button>
          <Button type="button" onClick={handleSave} disabled={isSubmitDisabled} className="flex items-center gap-2 rounded-md bg-foreground px-5 py-3 text-sm font-semibold text-background hover:bg-foreground/90 disabled:opacity-50">
            <SaveIcon className="size-3.5" />
            {state.saving
              ? t('customers.schedule.saving', 'Saving...')
              : isEditing
                ? t('customers.schedule.update', 'Update activity')
                : t(chrome.saveKey, chrome.saveFallback)}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export type { ScheduleActivityEditData }

function buildRecurrenceRule(
  days: boolean[],
  endType: 'never' | 'count' | 'date',
  count: number | null,
  endDate: string,
): string {
  const dayNames = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU']
  const selectedDays = days.map((active, i) => (active ? dayNames[i] : null)).filter(Boolean)
  let rule = `FREQ=WEEKLY;BYDAY=${selectedDays.join(',')}`
  if (endType === 'count' && count !== null) rule += `;COUNT=${count}`
  if (endType === 'date' && endDate) rule += `;UNTIL=${endDate.replace(/-/g, '')}T235959Z`
  return rule
}
