"use client"

import * as React from 'react'
import { z } from 'zod'
import { cn } from '@open-mercato/shared/lib/utils'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { Avatar } from '@open-mercato/ui/primitives/avatar'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { ErrorMessage } from '@open-mercato/ui/backend/detail/ErrorMessage'
import type { EditorParticipant } from '../../../lib/calendar/editorPayload'
import { composeAccessibleName } from '../../../lib/calendar/labels'
import { getStaffAvailabilityWindows, type StaffAvailabilityWindow } from '../../../lib/calendar/staffAvailability'
import type { CalendarRange } from '../types'
import { useStaffAvailability } from '../useStaffAvailability'
import { useCurrentOrganization } from '@open-mercato/ui/backend/BackendChromeProvider'
import { searchPeopleOptions } from './lookups'
import { useEditorScopeKey } from './scopedEditorCache'
import { CONTROL_BORDER, DROPDOWN_PANEL_CLASS, PersonChip, UppercaseBadge, useDropdownDismiss } from './inputs'

// Mirrors the server-side guest rule in `interactionParticipantSchema`: a
// participant with no user record is addressable only by a routable email.
const guestEmailSchema = z.string().email().max(320)

function normalizeEmail(email: string | null | undefined): string | null {
  const normalized = email?.trim().toLowerCase()
  return normalized ? normalized : null
}

export type PeopleFieldAvailability = { range: CalendarRange; organizationId: string }

function availabilityLabel(
  windows: readonly StaffAvailabilityWindow[] | undefined,
  range: CalendarRange,
  t: ReturnType<typeof useT>,
): string | null {
  if (!windows) return null
  const matchingKinds = new Set(windows
    .filter((window) => window.start < range.to.getTime() && window.end > range.from.getTime())
    .map((window) => window.kind))
  if (matchingKinds.has('leave')) return t('customers.calendar.availability.picker.leave', 'On leave')
  if (matchingKinds.has('unavailable')) return t('customers.calendar.availability.picker.unavailable', 'Unavailable')
  if (matchingKinds.has('tentative')) return t('customers.calendar.availability.picker.tentative', 'Pending leave')
  return t('customers.calendar.availability.picker.available', 'Available')
}

export function PeopleField({
  mode,
  placeholder,
  ariaLabel,
  value,
  onChange,
  includeCustomers,
  includeStaff = true,
  staffAvailability,
  onCreatePersonForGuest,
  disabled,
}: {
  mode: 'multi' | 'single'
  placeholder: string
  ariaLabel: string
  value: EditorParticipant[]
  onChange(next: EditorParticipant[]): void
  includeCustomers: boolean
  /** Pass false when the staff module is not loaded — customer-only options. */
  includeStaff?: boolean
  staffAvailability?: PeopleFieldAvailability | null
  onCreatePersonForGuest?: (participant: EditorParticipant, index: number) => void
  disabled?: boolean
}) {
  const t = useT()
  const activeOrgId = useCurrentOrganization()?.id ?? null
  const scopeKey = useEditorScopeKey()
  const listboxId = React.useId()
  const [query, setQuery] = React.useState('')
  const [open, setOpen] = React.useState(false)
  const [lookup, setLookup] = React.useState<{
    scopeKey: string
    result: Awaited<ReturnType<typeof searchPeopleOptions>>
  } | null>(null)
  const result = lookup?.scopeKey === scopeKey ? lookup.result : null
  const { options = [], staffLoadFailed = false, customerLoadFailed = false } = result ?? {}
  const loading = open && !result
  const close = React.useCallback(() => setOpen(false), [])
  const rootRef = useDropdownDismiss(open, close)

  React.useEffect(() => {
    setLookup(null)
    if (!open) return
    const controller = new AbortController()
    const timer = window.setTimeout(async () => {
      try {
        const result = await searchPeopleOptions(query.trim(), {
          includeCustomers,
          includeStaff,
          activeOrgId,
          signal: controller.signal,
        })
        if (controller.signal.aborted) return
        setLookup({ scopeKey, result })
      } catch (error) {
        if (controller.signal.aborted) return
        reportTelemetryError(error, { module: 'customers', code: 'customers.calendar_people_lookup_failed' })
        setLookup({ scopeKey, result: { options: [], staffLoadFailed: includeStaff, customerLoadFailed: includeCustomers } })
      }
    }, 250)
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [scopeKey, activeOrgId, open, query, includeCustomers, includeStaff])

  const selectedIds = new Set(value.map((participant) => participant.userId))
  const visibleOptions = options.filter((option) => !selectedIds.has(option.userId))
  const availability = useStaffAvailability({
    userIds: visibleOptions.flatMap((option) => option.isCustomer ? [] : [option.userId]),
    range: includeStaff && open && !loading ? staffAvailability?.range ?? null : null,
    organizationId: staffAvailability?.organizationId,
    debounceMs: 150,
  })

  // An external guest has no record to search for, so a typed address that
  // matches nothing is the only way to invite one (#5115). Multi mode only —
  // the single-mode field is the task assignee, which becomes `ownerUserId` and
  // must resolve to a real staff user.
  const typedEmail = normalizeEmail(query)
  const selectedEmails = new Set(
    value.map((participant) => normalizeEmail(participant.email)).filter((email): email is string => email !== null),
  )
  const guestEmail =
    mode === 'multi' &&
    typedEmail !== null &&
    guestEmailSchema.safeParse(typedEmail).success &&
    !selectedEmails.has(typedEmail) &&
    !options.some((option) => normalizeEmail(option.email) === typedEmail)
      ? typedEmail
      : null
  const guestLabel = guestEmail
    ? t('customers.calendar.editor.addGuest', 'Invite {email} as a guest', { email: guestEmail })
    : ''

  const customerBadge = (
    <UppercaseBadge className="bg-status-info-bg text-status-info-text">
      {t('customers.calendar.editor.customerBadge', 'Customer')}
    </UppercaseBadge>
  )

  const guestBadge = (
    <UppercaseBadge className="bg-muted text-muted-foreground">
      {t('customers.calendar.editor.guestBadge', 'Guest')}
    </UppercaseBadge>
  )

  return (
    <div
      ref={rootRef}
      className="relative w-full"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false)
      }}
    >
      <div
        className={cn(
          'flex w-full flex-wrap content-center items-center gap-2 rounded-md bg-background px-2.5 py-2',
          'min-h-14',
          CONTROL_BORDER,
        )}
      >
        {value.map((participant, index) => (
          <PersonChip
            key={participant.userId ?? participant.email ?? index}
            name={participant.name}
            badge={participant.isCustomer
              ? customerBadge
              : participant.userId
                ? undefined
                : (
                  <span className="inline-flex items-center gap-1">
                    {guestBadge}
                    {onCreatePersonForGuest && participant.email && !disabled ? (
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation()
                          onCreatePersonForGuest(participant, index)
                        }}
                        className="rounded px-1 text-overline font-medium text-primary underline-offset-2 hover:underline"
                      >
                        {t('customers.calendar.editor.createPerson', 'Create person')}
                      </button>
                    ) : null}
                  </span>
                )}
            onRemove={() => onChange(value.filter((_, entryIndex) => entryIndex !== index))}
            removeLabel={t('customers.calendar.editor.removePerson', 'Remove {name}', { name: participant.name })}
            disabled={disabled}
          />
        ))}
        <Input
          type="text"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onFocus={() => setOpen(true)}
          placeholder={placeholder}
          aria-label={ariaLabel}
          role="combobox"
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          aria-autocomplete="list"
          disabled={disabled}
          className="min-w-36 flex-1 border-0 bg-transparent px-0 shadow-none hover:bg-transparent focus-within:border-transparent focus-within:shadow-none"
          inputClassName="text-sm text-foreground placeholder:text-muted-foreground"
        />
      </div>
      {open ? (
        <div className={DROPDOWN_PANEL_CLASS}>
          {!loading && staffLoadFailed ? (
            <ErrorMessage label={t('customers.assignableStaff.loadError')} />
          ) : null}
          {!loading && customerLoadFailed ? (
            <ErrorMessage label={t('customers.people.list.error.load')} />
          ) : null}
          {loading ? (
            <p role="status" className="px-2 py-3 text-center text-xs text-muted-foreground">
              {t('customers.calendar.editor.searching', 'Searching…')}
            </p>
          ) : null}
          {!loading && !staffLoadFailed && !customerLoadFailed && visibleOptions.length === 0 && !guestEmail ? (
            <p role="status" className="px-2 py-3 text-center text-xs text-muted-foreground">
              {t('customers.calendar.editor.noResults', 'No results')}
            </p>
          ) : null}
          <div id={listboxId} role="listbox" aria-label={ariaLabel} aria-busy={loading}>
            {!loading && guestEmail ? (
              <Button
                type="button"
                variant="ghost"
                role="option"
                aria-selected={false}
                aria-label={guestLabel}
                title={guestLabel}
                onClick={() => {
                  const participant: EditorParticipant = { name: guestEmail, email: guestEmail, isCustomer: false }
                  onChange([...value, participant])
                  setQuery('')
                }}
                className="h-auto w-full justify-start gap-2 whitespace-normal px-2 py-1.5 text-left text-sm font-normal text-foreground"
              >
                <Avatar size="xs" label={guestEmail} />
                <span className="min-w-0 flex-1 truncate">{guestLabel}</span>
                {guestBadge}
              </Button>
            ) : null}
            {!loading
              ? visibleOptions.map((option) => {
                const hint = !option.isCustomer && staffAvailability ? availabilityLabel(
                  getStaffAvailabilityWindows(availability, staffAvailability.organizationId, option.userId),
                  staffAvailability.range,
                  t,
                ) : null
                return (
                  <Button
                    key={`${option.isCustomer ? 'customer' : 'staff'}:${option.userId}`}
                    type="button"
                    variant="ghost"
                    role="option"
                    aria-selected={false}
                    aria-label={composeAccessibleName([
                      option.name,
                      option.email,
                      option.isCustomer ? t('customers.calendar.editor.customerBadge', 'Customer') : null,
                      hint,
                    ])}
                    title={composeAccessibleName([option.name, option.email, hint])}
                    onClick={() => {
                      const participant: EditorParticipant = {
                        userId: option.userId,
                        name: option.name,
                        email: option.email ?? undefined,
                        isCustomer: option.isCustomer,
                      }
                      onChange(mode === 'single' ? [participant] : [...value, participant])
                      setQuery('')
                      if (mode === 'single') setOpen(false)
                    }}
                    className="h-auto w-full justify-start gap-2 whitespace-normal px-2 py-1.5 text-left text-sm font-normal text-foreground"
                  >
                    <Avatar size="xs" label={option.name} />
                    <span className="min-w-0 flex-1 truncate">
                      {option.name}
                      {option.email ? <span className="ml-1.5 text-xs text-muted-foreground">{option.email}</span> : null}
                    </span>
                    {hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
                    {option.isCustomer ? customerBadge : null}
                  </Button>
                )
              })
              : null}
          </div>
        </div>
      ) : null}
    </div>
  )
}
