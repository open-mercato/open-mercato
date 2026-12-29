"use client"

import * as React from 'react'
import { calendarDayEndInstant, calendarDayStartInstant, calendarWallTimeToInstant } from '../../../lib/calendar/timezone'
import { endOfDay } from 'date-fns/endOfDay'
import { startOfDay } from 'date-fns/startOfDay'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { computeDurationMinutes, type EditorFormState, type EditorKindConfig } from '../../../lib/calendar/editorPayload'
import { findEditorConflicts } from '../../../lib/calendar/conflicts'
import type { ConflictScope } from '../../../lib/calendar/preferences'
import { calendarDisplayStatus, mapInteractionToCalendarItem } from '../../../lib/calendar/mapItem'
import { participantActorKey } from '../../../lib/calendar/participantIdentity'
import { expandOccurrences } from '../../../lib/calendar/recurrence'
import { getFetchWindow } from '../../../lib/calendar/range'
import type { CalendarItem, CalendarRange } from '../types'
import { fetchCalendarCandidates } from '../useCalendarItems'
import { useCurrentOrganization } from '@open-mercato/ui/backend/BackendChromeProvider'
import { formatDisplayTime } from '@open-mercato/ui/primitives/date-format'
import { fetchDealById, fetchRelatedEntityById, findStaffMemberName } from './lookups'

// Edit-mode prefill stores ids only (parseItemToFormState is pure); resolve the
// human labels for the related entity, the deal chip and the task assignee.
export function useEditorLabelResolution(
  open: boolean,
  form: EditorFormState,
  update: (patch: Partial<EditorFormState>, id: string) => void,
): void {
  const activeOrgId = useCurrentOrganization()?.id ?? null
  const relatedId = form.relatedTo?.kind === 'unknown' && !form.relatedTo.label ? form.relatedTo.id : null
  const dealId = !form.dealLabel ? form.dealId : null
  const assigneeId = !form.assigneeName ? form.assigneeUserId : null

  React.useEffect(() => {
    if (!open || !relatedId) return
    const controller = new AbortController()
    const { signal } = controller
    void fetchRelatedEntityById(relatedId, signal).catch(() => null).then((resolved) => {
      if (signal.aborted) return
      const relatedTo = resolved?.id === relatedId
        ? { id: relatedId, kind: resolved.kind, label: resolved.label }
        : { id: relatedId, kind: 'unknown' as const, label: relatedId }
      update({ relatedTo }, relatedId)
    })
    return () => controller.abort()
  }, [activeOrgId, open, relatedId, update])

  React.useEffect(() => {
    if (!open || !dealId) return
    const controller = new AbortController()
    const { signal } = controller
    void fetchDealById(dealId, signal).catch(() => null).then((deal) => {
      if (!signal.aborted && deal?.id === dealId) update({ dealLabel: deal.label }, dealId)
    })
    return () => controller.abort()
  }, [activeOrgId, open, dealId, update])

  React.useEffect(() => {
    if (!open || !assigneeId) return
    const controller = new AbortController()
    const { signal } = controller
    void findStaffMemberName(assigneeId, signal, activeOrgId).catch(() => null).then((name) => {
      if (!signal.aborted && name) update({ assigneeName: name }, assigneeId)
    })
    return () => controller.abort()
  }, [activeOrgId, open, assigneeId, update])
}

const NO_DRAFT_RESOURCES: ReadonlyArray<{ id: string; label: string }> = []

function formatClock(date: Date): string {
  return formatDisplayTime(date) ?? ''
}

export function resolveDraftConflictRange(
  form: EditorFormState,
  config: EditorKindConfig,
): CalendarRange | null {
  if (!form.date) return null
  if (config.hasAllDay && form.allDay) {
    const day = form.timezone ? calendarDayStartInstant(form.date, form.timezone) : new Date(`${form.date}T00:00:00`)
    if (!day || Number.isNaN(day.getTime())) return null
    const lastDate = config.hasEnd && form.endDate > form.date ? form.endDate : form.date
    const end = form.timezone ? calendarDayEndInstant(lastDate, form.timezone) : endOfDay(new Date(`${lastDate}T00:00:00`))
    return end ? { from: form.timezone ? day : startOfDay(day), to: end } : null
  }
  if (!form.startTime) return null
  const start = form.timezone
    ? calendarWallTimeToInstant(form.date, form.startTime, form.timezone)
    : new Date(`${form.date}T${form.startTime}:00`)
  if (!start || Number.isNaN(start.getTime())) return null
  const durationMinutes = config.hasEnd ? computeDurationMinutes(form) ?? 30 : 30
  return { from: start, to: new Date(start.getTime() + durationMinutes * 60_000) }
}

// Debounced save-time conflict probe. Detection uses the SAME `findConflicts`
// logic the grid uses (overlap + shared owner/participant/resource) against a freshly
// fetched ±1-day window, so the editor warning is always consistent with the
// conflict badges/rings the user sees on the calendar. The warning is
// informational and never blocks saving.
export function useConflictProbe(
  open: boolean,
  form: EditorFormState,
  config: EditorKindConfig,
  excludeId: string | null,
  draftOwnerUserId: string | null,
  scope: ConflictScope,
  currentUserId: string | null,
  draftResources: ReadonlyArray<{ id: string; label: string }> = NO_DRAFT_RESOURCES,
  providedRange?: CalendarRange | null,
): string | null {
  const t = useT()
  const [conflict, setConflict] = React.useState<string | null>(null)
  const resourcesKey = draftResources.map((resource) => resource.id).join(',')
  // Keys on the canonical actor key, not the raw userId — an external guest has
  // no userId, so a userId-only key never changes when guests are added or
  // removed and the probe would keep reporting the previous attendee set.
  const participantsKey = form.participants
    .map((participant) => participantActorKey(participant) ?? '')
    .join(',')
  React.useEffect(() => {
    const range = providedRange === undefined ? resolveDraftConflictRange(form, config) : providedRange
    if (!open || !range) {
      setConflict(null)
      return
    }
    const { from: start, to: end } = range
    // The same padded window + recurrence expansion the grid uses, so the probe
    // sees the exact candidate set behind the grid's conflict badges/rings. The
    // window pads ±1 day around the FULL draft span so multi-day drafts still
    // catch neighbours near their end, not just their start day.
    const dayStart = startOfDay(start)
    dayStart.setDate(dayStart.getDate() - 1)
    const dayEnd = endOfDay(end)
    dayEnd.setDate(dayEnd.getDate() + 1)
    const fetchWindow = getFetchWindow({ from: dayStart, to: dayEnd })
    const controller = new AbortController()
    let active = true
    const timer = setTimeout(async () => {
      try {
        const { payloads } = await fetchCalendarCandidates(fetchWindow, controller.signal)
        if (!active) return
        const others: CalendarItem[] = []
        for (const payload of payloads) {
          const item = mapInteractionToCalendarItem(payload, {})
          if (!item) continue
          others.push(...expandOccurrences(item, fetchWindow))
        }
        const conflicts = findEditorConflicts(
          {
            start,
            end,
            ownerUserId: draftOwnerUserId,
            participants: form.participants.map((participant) => ({ userId: participant.userId, name: participant.name })),
            status: calendarDisplayStatus(form.status),
            resources: [...draftResources],
            ownerLabel: draftOwnerUserId && draftOwnerUserId === form.assigneeUserId ? form.assigneeName : null,
          },
          others,
          excludeId,
          { scope, currentUserId },
        )
        if (!active) return
        if (conflicts.length === 0) {
          setConflict(null)
          return
        }
        // Name who and what is double-booked: an overlap alone does not tell the
        // user which attendee or room to change.
        const summary = conflicts
          .map(({ item, shared }) => {
            const names = shared.map((subject) => subject.label).filter(Boolean)
            const entry = `${formatClock(item.start)}–${formatClock(item.end)}: ${item.title || t('customers.calendar.grid.untitled', 'Untitled')}`
            return names.length ? `${entry} (${names.join(', ')})` : entry
          })
          .join(', ')
        setConflict(summary ? t('customers.calendar.editor.conflictWarning', 'Overlaps with: {items}', { items: summary }) : null)
      } catch {
        if (active) setConflict(null)
      }
    }, 500)
    return () => {
      active = false
      clearTimeout(timer)
      controller.abort()
    }
    // Re-probe when schedule-relevant inputs change (time window, all-day, attendees, owner, status, scope).
  }, [open, form.date, form.timezone, form.startTime, form.endDate, form.endTime, form.allDay, form.status, participantsKey, resourcesKey, config.hasAllDay, config.hasEnd, providedRange, excludeId, draftOwnerUserId, scope, currentUserId, t]) // eslint-disable-line react-hooks/exhaustive-deps
  return conflict
}
