"use client"

import * as React from 'react'
import { Calendar, X } from 'lucide-react'
import { VisuallyHidden } from '@radix-ui/react-visually-hidden'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { LoadingMessage } from '@open-mercato/ui/backend/detail'
import { extractOptimisticLockConflict } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useCurrentOrganization } from '@open-mercato/ui/backend/BackendChromeProvider'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { CrudForm, type CrudFormGroup, type CrudFormGroupComponentProps } from '@open-mercato/ui/backend/CrudForm'
import { InjectionSpot, useInjectionWidgets } from '@open-mercato/ui/backend/injection/InjectionSpot'
import { projectCalendarCustomValues, useCalendarCustomFields, validateCalendarCustomValues } from './editor/useCalendarCustomFields'
import { collectCustomFieldValues } from '@open-mercato/ui/backend/utils/customFieldValues'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Dialog, DialogContent, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { calendarDayEndInstant, calendarDayStartInstant, calendarWallTimeToInstant, calendarTimezoneOptions, defaultCalendarTimezone, isCalendarTimezone } from '../../lib/calendar/timezone'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { useDialogKeyHandler } from '@open-mercato/ui/hooks/useDialogKeyHandler'
import { E } from '#generated/entities.ids.generated'
import {
  buildRecurrenceRule,
  buildInteractionPayload,
  computeDurationMinutes,
  createDefaultFormState,
  parseItemToFormState,
  parseLinkedEntities,
  resolveSavedOwnerUserId,
  type EditorFormState,
} from '../../lib/calendar/editorPayload'
import type { ConflictScope } from '../../lib/calendar/preferences'
import { renderDictionaryIcon } from '@open-mercato/core/modules/dictionaries/components/dictionaryAppearance'
import { normalizeCustomFieldSubmitValue } from '../detail/customFieldUtils'
import type { CalendarItem } from './types'
import { EDITOR_SCROLL_EVENT, Field } from './editor/inputs'
import { SegmentGroup } from './editor/SegmentGroup'
import { RelatedToField } from './editor/RelatedToField'
import { resolveDraftConflictRange, useConflictProbe, useEditorLabelResolution } from './editor/hooks'
import { useStaffAvailability } from './useStaffAvailability'
import { findStaffAvailabilityConflicts, formatStaffAvailabilityConflict } from '../../lib/calendar/staffAvailability'
import { EventTypePanel } from './editor/EventTypePanel'
import { eventTypeConfig, eventTypeOptions, isSelectableEventType, selectedEventType, useEventTypeCatalog } from './editor/useEventTypeCatalog'
import type { ScopedCalendarEventType } from '../../lib/calendar/eventTypeResolver'
import { extensionPoints } from '../../extension-points'

export interface CalendarEventEditorProps {
  open: boolean
  mode: 'create' | 'edit'
  item?: CalendarItem | null
  defaultDate?: Date
  defaultRange?: { start: Date; end: Date } | null
  /** @deprecated Event-type labels are loaded from the scoped catalog. */
  typeLabels?: Record<string, string>
  typeIcons?: Record<string, string | null>
  conflictScope?: ConflictScope
  currentUserId?: string | null
  resourcesEnabled?: boolean
  staffEnabled?: boolean
  onOpenChange(open: boolean): void
  onSaved(): void
}

const FORM_ID = 'customers-calendar-event-editor'
const INTERACTION_INJECTION_SPOT = `crud-form:${E.customers.customer_interaction.replace(/:/g, '.')}`

// CrudForm values carry the flattened EditorFormState keys (seeded via
// initialValues) plus cf_* custom-field keys managed by CrudForm itself.
function formStateOfValues(values: Record<string, unknown>): EditorFormState {
  return values as unknown as EditorFormState
}

function customFieldInitialValues(item: CalendarItem): Record<string, unknown> {
  const customValues = (item.raw as Record<string, unknown>).customValues
  if (!customValues || typeof customValues !== 'object' || Array.isArray(customValues)) return {}
  return Object.fromEntries(
    Object.entries(customValues as Record<string, unknown>).map(([key, value]) => [`cf_${key}`, value]),
  )
}

function typeChangeDiscardFields(error: unknown): string[] | null {
  if (!error || typeof error !== 'object') return null
  const details = error as { status?: unknown; code?: unknown; fields?: unknown }
  if (details.status !== 409 || details.code !== 'calendar_type_change_confirmation_required') return null
  if (!Array.isArray(details.fields) || details.fields.length === 0 ||
    !details.fields.every((field) => typeof field === 'string' && field.length > 0)) return null
  return details.fields
}

type EditorBodyProps = Pick<CrudFormGroupComponentProps, 'values' | 'errors' | 'setValue'> & {
  open: boolean
  isEdit: boolean
  item?: CalendarItem | null
  conflictScope: ConflictScope
  currentUserId: string | null
  resourcesEnabled: boolean
  staffEnabled: boolean
  saving: boolean
  catalogItems: readonly ScopedCalendarEventType[]
  catalogReady: boolean
  catalogError: boolean
  customFieldsError: boolean
  onRetryCatalog(): void
  onSelectedTypeChange(key: string): void
}

function CatalogStatusAlert({ error, customFieldsError, onRetry }: { error: boolean; customFieldsError?: boolean; onRetry(): void }) {
  const t = useT()
  return (
    <Alert status={error ? 'error' : 'information'} className="rounded-lg lg:col-span-2">
      <AlertDescription>
        {customFieldsError
          ? t('customers.calendar.editor.customFieldsLoadFailed')
          : error
            ? t('customers.calendar.editor.catalogLoadFailed')
            : t('customers.calendar.editor.catalogLoading')}
      </AlertDescription>
      {error ? (
        <Button type="button" variant="outline" onClick={onRetry}>
          {t('customers.calendar.errors.retry')}
        </Button>
      ) : null}
    </Alert>
  )
}

const TimezoneField = React.memo(function TimezoneField({
  value,
  error,
  disabled,
  onChange,
}: {
  value: string | null | undefined
  error?: string
  disabled: boolean
  onChange(timezone: string): void
}) {
  const t = useT()
  const [open, setOpen] = React.useState(false)
  const timezone = value ?? defaultCalendarTimezone()
  const options = React.useMemo(() => open ? calendarTimezoneOptions(timezone) : [timezone], [open, timezone])
  const items = React.useMemo(
    () => options.map((timezone) => <SelectItem key={timezone} value={timezone}>{timezone}</SelectItem>),
    [options],
  )
  return (
    <Field label={t('customers.calendar.editor.timezone', 'Time zone')} error={error}>
      <Select value={timezone} onValueChange={onChange} disabled={disabled} open={open} onOpenChange={setOpen}>
        <SelectTrigger aria-label={t('customers.calendar.editor.timezone', 'Time zone')}><SelectValue /></SelectTrigger>
        <SelectContent>{items}</SelectContent>
      </Select>
    </Field>
  )
})

const TypeSwitcher = React.memo(SegmentGroup) as typeof SegmentGroup
const MemoRelatedToField = React.memo(RelatedToField)

// CrudForm re-invokes the group renderer on every one of its own renders;
// memoizing on the form state identities skips the ones that change neither
// the values nor the errors.
const EditorBody = React.memo(function EditorBody({
  values,
  errors,
  setValue,
  open,
  isEdit,
  item,
  conflictScope,
  currentUserId,
  resourcesEnabled,
  staffEnabled,
  saving,
  catalogItems,
  catalogReady,
  catalogError,
  customFieldsError,
  onRetryCatalog,
  onSelectedTypeChange,
}: EditorBodyProps) {
  const t = useT()
  const activeOrgId = useCurrentOrganization()?.id ?? null
  const form = formStateOfValues(values)
  const selectedType = form.category ?? form.kind
  const definition = selectedEventType(catalogItems, selectedType)
  const config = eventTypeConfig(definition)

  const update = React.useCallback(
    (patch: Partial<EditorFormState>) => {
      for (const [key, value] of Object.entries(patch)) setValue(key, value)
    },
    [setValue],
  )

  const updateTimezone = React.useCallback((timezone: string) => setValue('timezone', timezone), [setValue])
  const selectType = React.useCallback((type: string) => {
    const nextDefinition = selectedEventType(catalogItems, type)
    update({ kind: nextDefinition.behavior.baseKind, category: type })
    onSelectedTypeChange(type)
  }, [catalogItems, update, onSelectedTypeChange])
  const updateRelatedTo = React.useCallback((relatedTo: EditorFormState['relatedTo']) => update({ relatedTo }), [update])
  const updateDeal = React.useCallback(
    (deal: { id: string; label: string } | null) => update({ dealId: deal?.id ?? null, dealLabel: deal?.label ?? null }),
    [update],
  )
  const deal = React.useMemo(
    () => form.dealId ? { id: form.dealId, label: form.dealLabel } : null,
    [form.dealId, form.dealLabel],
  )
  const capabilities = React.useMemo(() => ({ resourcesEnabled, staffEnabled }), [resourcesEnabled, staffEnabled])

  // Probe against the owner the interaction will actually be SAVED with so the
  // editor warning matches the grid's post-save conflict rings: tasks own via
  // their assignee, other kinds stay ownerless on create / keep the existing
  // owner on edit (conflicts then come from shared participants).
  const draftOwnerUserId = resolveSavedOwnerUserId(config, form, isEdit, item?.ownerUserId ?? null)
  // Self-exclude by the underlying interaction id (raw.id): findEditorConflictItems
  // drops candidates by raw.id, and every expanded occurrence of a recurring series
  // shares it — so the edited record never conflicts with itself.
  const draftResources = resourcesEnabled && definition.behavior.fields.resources
    ? form.resources
    : parseLinkedEntities(isEdit ? item?.raw.linkedEntities : undefined).resources
  const draftRange = React.useMemo(
    () => resolveDraftConflictRange(form, config),
    [form.date, form.timezone, form.startTime, form.endDate, form.endTime, form.allDay, config.hasAllDay, config.hasEnd], // eslint-disable-line react-hooks/exhaustive-deps
  )
  const conflict = useConflictProbe(open, form, config, isEdit && item ? item.raw.id : null, draftOwnerUserId, conflictScope, currentUserId, draftResources, draftRange)
  const eventOrganization = item?.raw.organizationId
  const organizationId = isEdit && typeof eventOrganization === 'string' ? eventOrganization : activeOrgId
  const staffAvailabilityRequest = React.useMemo(() => open && draftRange && organizationId ? {
    range: config.hasAllDay && form.allDay
      ? { from: draftRange.from, to: new Date(draftRange.to.getTime() + 1) }
      : draftRange,
    organizationId,
  } : null, [open, draftRange, organizationId, config.hasAllDay, form.allDay])
  const draftPeople = new Map<string, string>()
  if (draftOwnerUserId) {
    draftPeople.set(draftOwnerUserId, draftOwnerUserId === form.assigneeUserId ? form.assigneeName ?? '' : '')
  }
  if (config.people && config.people !== 'assignee') {
    for (const person of form.participants) {
      if (person.userId && !person.isCustomer && !draftPeople.get(person.userId)) {
        draftPeople.set(person.userId, person.name || person.email || '')
      }
    }
  }
  const staffAvailability = useStaffAvailability({
    userIds: [...draftPeople.keys()],
    range: form.status === 'canceled' ? null : staffAvailabilityRequest?.range ?? null,
    organizationId,
    debounceMs: 500,
  })
  const staffConflicts = staffAvailabilityRequest
    ? findStaffAvailabilityConflicts(
      staffAvailability,
      staffAvailabilityRequest.range,
      organizationId,
      Array.from(draftPeople, ([userId, label]) => ({ userId, label })),
    )
    : []

  const typeOptions = React.useMemo(
    () => eventTypeOptions(catalogItems, selectedType, t),
    [catalogItems, selectedType, t],
  )
  const typeSwitcherOptions = React.useMemo(
    () =>
      typeOptions.map((option) => ({
        value: option.value,
        label: option.label,
        icon: renderDictionaryIcon(option.icon, 'h-4 w-4'),
      })),
    [typeOptions],
  )

  const titleLabel = form.kind === 'email'
    ? t('customers.calendar.editor.titleLabel.email', 'Subject')
    : form.kind === 'note'
      ? t('customers.calendar.editor.titleLabel.note', 'Note')
      : t('customers.calendar.editor.titleLabel.generic', 'Title')

  return (
    <div className="grid w-full grid-cols-1 items-start gap-4 lg:grid-cols-2 lg:gap-x-6">
      {conflict || staffConflicts.length ? (
        <Alert status="warning" className="rounded-lg lg:col-span-2">
          <AlertTitle>{t('customers.calendar.editor.conflictTitle', 'Calendar conflict')}</AlertTitle>
          <AlertDescription className="space-y-1">
            {conflict ? <p>{conflict}</p> : null}
            {staffConflicts.map((staffConflict) => (
              <p key={JSON.stringify([staffConflict.userId, staffConflict.kind, staffConflict.reason])}>
                {formatStaffAvailabilityConflict(staffConflict, t)}
              </p>
            ))}
          </AlertDescription>
        </Alert>
      ) : null}
      {!catalogReady ? (
        <CatalogStatusAlert error={catalogError || customFieldsError} customFieldsError={customFieldsError && !catalogError} onRetry={onRetryCatalog} />
      ) : null}
      {catalogReady && (definition.historical || catalogItems.some((item) => item.key === selectedType && !item.selectable)) ? (
        <Alert status="warning" className="rounded-lg lg:col-span-2">
          <AlertDescription>{t('customers.calendar.editor.historicalType')}</AlertDescription>
        </Alert>
      ) : null}
      <div className="w-full lg:col-span-2">
        <TypeSwitcher<string>
          ariaLabel={t('customers.calendar.editor.typeSwitcher', 'Event type')}
          value={selectedType}
          onChange={selectType}
          disabled={!catalogReady}
          options={typeSwitcherOptions}
        />
      </div>
      <Field label={titleLabel} error={errors.title} className="lg:col-span-2">
        <Input
          type="text"
          value={form.title}
          onChange={(event) => update({ title: event.target.value })}
          placeholder={t('customers.calendar.editor.titlePlaceholder', 'Add a title…')}
          aria-label={titleLabel}
          autoFocus
          size="lg"
        />
      </Field>
      <TimezoneField value={form.timezone} error={errors.timezone} disabled={saving} onChange={updateTimezone} />
      <div className="lg:col-span-2">
        <Field label={t('customers.calendar.editor.relatedTo', 'Related to')} error={errors.relatedTo}>
          <MemoRelatedToField
            label={t('customers.calendar.editor.relatedTo', 'Related to')}
            value={form.relatedTo}
            deal={deal}
            onChange={updateRelatedTo}
            onDealChange={updateDeal}
            error={errors.relatedTo}
          />
        </Field>
      </div>
      <div className="lg:col-span-2">
        <EventTypePanel
          definition={definition}
          panelKey={definition.panelKey}
          mode={isEdit ? 'edit' : 'create'}
          values={values}
          errors={errors}
          disabled={saving}
          capabilities={capabilities}
          staffAvailability={staffAvailabilityRequest}
          setValue={setValue}
        />
      </div>
      <Field label={t('customers.calendar.editor.description', 'Description')} className="lg:col-span-2">
        <Textarea
          value={form.description}
          onChange={(event) => update({ description: event.target.value })}
          placeholder={t('customers.calendar.editor.descriptionPlaceholder', 'Add details…')}
          aria-label={t('customers.calendar.editor.description', 'Description')}
          className="h-20 resize-none"
        />
      </Field>
    </div>
  )
})

export function CalendarEventEditor({
  open,
  mode,
  item,
  defaultDate,
  defaultRange,
  conflictScope,
  currentUserId,
  resourcesEnabled,
  staffEnabled,
  onOpenChange,
  onSaved,
}: CalendarEventEditorProps) {
  const t = useT()
  const activeOrgId = useCurrentOrganization()?.id ?? null
  const [saving, setSaving] = React.useState(false)
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const dirtyRef = React.useRef(false)
  const closeConfirmPendingRef = React.useRef(false)
  const [closePromptOpen, setClosePromptOpen] = React.useState(false)
  // The shared confirm answers Cmd/Ctrl+Enter with its confirm action, which
  // here discards the draft — on the very shortcut that saves the form. The
  // shortcut is swallowed while the prompt is up; the buttons and Escape (keep
  // editing) still answer it. Owned by an effect so the listener is removed
  // even when the editor unmounts with the prompt still open.
  React.useEffect(() => {
    if (!closePromptOpen) return
    const swallowSubmitShortcut = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return
      event.preventDefault()
      event.stopImmediatePropagation()
    }
    window.addEventListener('keydown', swallowSubmitShortcut, true)
    return () => window.removeEventListener('keydown', swallowSubmitShortcut, true)
  }, [closePromptOpen])
  const requestClose = React.useCallback(async () => {
    if (saving || closeConfirmPendingRef.current) return
    if (dirtyRef.current) {
      closeConfirmPendingRef.current = true
      setClosePromptOpen(true)
      try {
        const confirmed = await confirm({
          title: t('ui.forms.unsavedChangesTitle', 'Discard unsaved changes?'),
          description: t('ui.forms.unsavedChangesDescription', 'Your edits will be lost if you leave now.'),
          confirmText: t('ui.forms.unsavedChangesDiscard', 'Discard changes'),
          cancelText: t('ui.forms.unsavedChangesKeep', 'Keep editing'),
          variant: 'destructive',
        })
        if (!confirmed) return
      } finally {
        closeConfirmPendingRef.current = false
        setClosePromptOpen(false)
      }
    }
    onOpenChange(false)
  }, [confirm, onOpenChange, saving, t])
  const handleDirtyChange = React.useCallback((dirty: boolean) => { dirtyRef.current = dirty }, [])
  React.useEffect(() => { if (!open) dirtyRef.current = false }, [open])
  const isEdit = mode === 'edit' && Boolean(item?.id)
  const catalog = useEventTypeCatalog(open)
  const { items: catalogItems, status: catalogStatus, retry: retryCatalog } = catalog
  const [selectedTypeKey, setSelectedTypeKey] = React.useState(() => isEdit && item ? item.interactionType : 'meeting')
  const catalogDisplayable = catalog.status === 'ready' || catalog.status === 'stale'

  // CrudForm reads initialValues once, so every dialog open gets a fresh form
  // instance keyed by the open sequence + edited record.
  const [{ open: wasOpen, openSeq }, setOpening] = React.useState({ open, openSeq: 0 })
  if (open !== wasOpen) setOpening({ open, openSeq: open ? openSeq + 1 : openSeq })

  // The type a new event starts with is decided once per dialog opening, from the first
  // catalog that opening can display. The catalog revalidates in the background while the
  // form is editable: deriving the fallback from every refresh would change the form key,
  // remount the keyed CrudForm and drop the draft. A type the refresh made unavailable is
  // handled in place instead, by the disabled save and the type picker.
  const createTypePinKey = `${mode}:${openSeq}`
  const [pinnedCreateType, setPinnedCreateType] = React.useState<{
    pinKey: string
    type: ScopedCalendarEventType | null
  } | null>(null)
  const createTypePinned = pinnedCreateType?.pinKey === createTypePinKey
  const createTypeForThisOpening = createTypePinned
    ? pinnedCreateType.type
    : !isEdit && catalogDisplayable && !isSelectableEventType(catalogItems, 'meeting')
      ? catalogItems.find((entry) => entry.selectable && !entry.historical) ?? null
      : null
  if (!isEdit && catalogDisplayable && !createTypePinned) {
    setPinnedCreateType({ pinKey: createTypePinKey, type: createTypeForThisOpening })
  }
  const autoSelectedCreateType = isEdit ? null : createTypeForThisOpening
  const formKey = `${mode}:${item?.id ?? 'new'}:${openSeq}:${autoSelectedCreateType?.key ?? 'default'}`
  const labelScopeKey = JSON.stringify([formKey, activeOrgId])
  const [resolvedLabels, setResolvedLabels] = React.useState<{
    scopeKey: string
    relatedTo?: EditorFormState['relatedTo']
    deal?: { id: string; label: string }
    assignee?: { id: string; name: string }
  } | null>(null)
  const updateInitialLabels = React.useCallback((patch: Partial<EditorFormState>, id: string) => {
    setResolvedLabels((previous) => ({
      ...(previous?.scopeKey === labelScopeKey ? previous : {}),
      scopeKey: labelScopeKey,
      ...(patch.relatedTo && { relatedTo: patch.relatedTo }),
      ...(patch.dealLabel && { deal: { id, label: patch.dealLabel } }),
      ...(patch.assigneeName && { assignee: { id, name: patch.assigneeName } }),
    }))
  }, [labelScopeKey])

  const initialValues = React.useMemo<Record<string, unknown>>(() => {
    if (isEdit && item) {
      const labels = resolvedLabels?.scopeKey === labelScopeKey ? resolvedLabels : null
      return {
        ...parseItemToFormState(item),
        ...customFieldInitialValues(item),
        ...(labels?.relatedTo && labels.relatedTo.id === item.entityId && { relatedTo: labels.relatedTo }),
        ...(labels?.deal && labels.deal.id === item.dealId && { dealLabel: labels.deal.label }),
        ...(labels?.assignee && labels.assignee.id === item.ownerUserId && { assigneeName: labels.assignee.name }),
        id: item.id,
        updatedAt: item.updatedAt ?? undefined,
      }
    }
    const defaults = createDefaultFormState(defaultDate ?? null, undefined, defaultRange ?? null)
    if (!autoSelectedCreateType) return { ...defaults }
    return {
      ...defaults,
      kind: autoSelectedCreateType.behavior.baseKind,
      category: autoSelectedCreateType.key,
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- openSeq re-seeds defaults per dialog open
  }, [isEdit, item, defaultDate, defaultRange, openSeq, autoSelectedCreateType, labelScopeKey, resolvedLabels])
  useEditorLabelResolution(open, formStateOfValues(initialValues), updateInitialLabels)
  const initialTypeKey = String(initialValues.category ?? initialValues.kind ?? 'meeting')
  React.useEffect(() => { setSelectedTypeKey(initialTypeKey) }, [initialTypeKey, formKey])
  const selectedDefinition = selectedEventType(catalog.items, selectedTypeKey)
  const customFields = useCalendarCustomFields(open, E.customers.customer_interaction, selectedDefinition.behavior.customFieldsetIds)
  const injectionWidgets = useInjectionWidgets(INTERACTION_INJECTION_SPOT)
  const afterSaveHandlers = React.useRef(new Set<(id: string) => Promise<void>>())
  const registerAfterSave = React.useCallback((handler: (id: string) => Promise<void>) => {
    afterSaveHandlers.current.add(handler)
    return () => { afterSaveHandlers.current.delete(handler) }
  }, [])
  const editorWidgetContext = React.useMemo(
    () => ({ recordId: isEdit ? item?.id : null, registerAfterSave }),
    [isEdit, item?.id, registerAfterSave],
  )
  const showEditorWidgets = open && (selectedDefinition.behavior.baseKind === 'meeting' || selectedDefinition.behavior.baseKind === 'event')
  const editorSpotId = extensionPoints.hosts.calendarEditor.spotId
  const editorWidgets = useInjectionWidgets(showEditorWidgets ? editorSpotId : null, { context: editorWidgetContext, triggerOnLoad: true })
  const editorWidgetsLoading = showEditorWidgets && editorWidgets.loading
  const canCreateType = isSelectableEventType(catalog.items, selectedTypeKey)
  // Mount the form only once everything that shapes its fields has loaded, so
  // the dialog does not paint a short form and then grow when the selected
  // type's fields and the custom-field group arrive.
  const formReady = catalogDisplayable && customFields.status !== 'loading'
  const { status: customFieldsStatus, retry: retryCustomFields } = customFields
  const customFieldsFailed = customFieldsStatus === 'stale' || customFieldsStatus === 'error'
  const retryFailedReads = React.useCallback(() => {
    if (catalogStatus !== 'ready') retryCatalog()
    if (customFieldsStatus !== 'ready') retryCustomFields()
  }, [catalogStatus, customFieldsStatus, retryCatalog, retryCustomFields])

  const handleSubmit = React.useCallback(
    async (values: Record<string, unknown>) => {
      const form = formStateOfValues(values)
      if (catalogStatus !== 'ready' || customFields.status !== 'ready' || injectionWidgets.loading || injectionWidgets.error || editorWidgetsLoading) {
        throw createCrudFormError(t('customers.calendar.editor.catalogLoadFailed'))
      }
      const definition = selectedEventType(catalogItems, form.category ?? form.kind)
      const selectedKey = form.category ?? form.kind
      if ((mode === 'create' || selectedKey !== initialTypeKey) &&
        !isSelectableEventType(catalogItems, selectedKey)) {
        throw createCrudFormError(t('customers.calendar.editor.typeUnavailable'))
      }
      const config = eventTypeConfig(definition)
      const fieldErrors: Record<string, string> = {}
      const timezone = form.timezone ?? defaultCalendarTimezone()
      const startTime = form.allDay && config.hasAllDay ? '00:00' : form.startTime
      if (!isCalendarTimezone(timezone)) fieldErrors.timezone = t('customers.calendar.editor.validation.timezoneInvalid', 'Choose a valid time zone')
      else if (!(form.allDay && config.hasAllDay ? calendarDayStartInstant(form.date, timezone) : calendarWallTimeToInstant(form.date, startTime, timezone))) {
        fieldErrors[form.allDay && config.hasAllDay ? 'date' : 'startTime'] = t('customers.calendar.editor.validation.timezoneGap', 'This local time does not exist in the selected time zone')
      }
      if (config.hasEnd && !form.allDay && isCalendarTimezone(timezone) && !calendarWallTimeToInstant(form.endDate, form.endTime, timezone)) {
        fieldErrors.ends = t('customers.calendar.editor.validation.timezoneGap', 'This local time does not exist in the selected time zone')
      }
      if (config.hasRepeat && form.repeatFreq !== 'none' && isCalendarTimezone(timezone) && form.repeatEndType === 'date' && form.repeatUntilDate && !calendarDayEndInstant(form.repeatUntilDate, timezone)) {
        fieldErrors.repeatUntilDate = t('customers.calendar.editor.validation.timezoneGap', 'This local time does not exist in the selected time zone')
      }
      if (!form.title.trim()) {
        fieldErrors.title = t('customers.calendar.editor.validation.titleRequired', 'Title is required')
      }
      if ((selectedKey === 'email' || (isEdit && initialTypeKey === 'email')) && !form.relatedTo) {
        fieldErrors.relatedTo = t('customers.calendar.editor.validation.relatedToRequired', 'Select a person or company to link this event')
      }
      if (!fieldErrors.ends && !fieldErrors.startTime && !fieldErrors.date && config.hasEnd && !form.allDay && computeDurationMinutes(form) === null) {
        fieldErrors.ends = t('customers.calendar.editor.validation.endsBeforeStarts', 'End must be after start')
      }
      // A task must be assigned to a team member — surface the requirement inline
      // instead of letting the save fail with no visible reason (#3747 feedback).
      if (config.people === 'assignee' && staffEnabled !== false && !form.assigneeUserId) {
        fieldErrors.assignee = t('customers.calendar.editor.validation.assigneeRequired', 'Assign this task to a team member')
      }
      if (Object.keys(fieldErrors).length > 0) {
        throw createCrudFormError(Object.values(fieldErrors)[0], fieldErrors)
      }
      const customValidation = validateCalendarCustomValues(values, customFields.definitions)
      if (!customValidation.ok) {
        const translatedErrors = Object.fromEntries(Object.entries(customValidation.fieldErrors).map(([key, message]) => [key, t(message, message)]))
        throw createCrudFormError(Object.values(translatedErrors)[0], translatedErrors)
      }
      setSaving(true)
      try {
        const payload = buildInteractionPayload({ ...form, timezone }, {
          config,
          mode,
          id: item?.id,
          resourcesEnabled: resourcesEnabled === true,
          staffEnabled: staffEnabled !== false,
        })
        payload.enforceSelectableType = true
        const applicable = definition.behavior.fields
        const time = form.allDay && applicable.allDay ? '00:00' : form.startTime
        payload.time = time
        payload.scheduledAt = (form.allDay && applicable.allDay ? calendarDayStartInstant(form.date, timezone) : calendarWallTimeToInstant(form.date, time, timezone))!.toISOString()
        payload.timezone = timezone
        payload.allDay = applicable.allDay ? form.allDay : null
        if (isEdit && item && selectedKey === initialTypeKey) {
          if (item.raw.timezone == null && timezone === initialValues.timezone) delete payload.timezone
          if (item.raw.allDay == null && form.allDay === initialValues.allDay) delete payload.allDay
        }
        payload.durationMinutes = applicable.endTime && !(form.allDay && applicable.allDay) ? computeDurationMinutes(form) : null
        payload.location = applicable.location === 'none' ? null : form.location.trim() || null
        const recurrenceRule = applicable.recurrence ? buildRecurrenceRule(form) : null
        payload.recurrenceRule = recurrenceRule
        payload.recurrenceEnd = recurrenceRule && form.repeatEndType === 'date' && form.repeatUntilDate
          ? calendarDayEndInstant(form.repeatUntilDate, timezone)!.toISOString()
          : null
        payload.participants = applicable.people !== 'none' && applicable.people !== 'assignee' && form.participants.length
          ? form.participants.map((participant) => ({
              userId: participant.userId,
              name: participant.name,
              email: participant.email,
              status: participant.isCustomer ? 'customer' : 'pending',
              ...(participant.role ? { role: participant.role } : {}),
              ...(participant.rsvpStatus ? { rsvpStatus: participant.rsvpStatus } : {}),
            }))
          : null
        if (applicable.people === 'assignee' && staffEnabled !== false) payload.ownerUserId = form.assigneeUserId ?? null
        else delete payload.ownerUserId
        if (applicable.priority) payload.priority = form.priority === 'low' ? 10 : form.priority === 'high' ? 90 : 50
        else delete payload.priority
        if (!applicable.resources) delete payload.linkedEntities
        const custom = collectCustomFieldValues(projectCalendarCustomValues(values, customFields.definitions), {
          transform: (value) => normalizeCustomFieldSubmitValue(value),
        })
        for (const [key, value] of Object.entries(custom)) payload[`cf_${key}`] = value
        // CrudForm supplies the optimistic-lock header (auto-derived from
        // initialValues.updatedAt) via scoped request headers around onSubmit.
        const submitInteraction = (confirmDiscardInapplicableValues: boolean) => apiCallOrThrow<{ id: string }>('/api/customers/interactions', {
          method: isEdit ? 'PUT' : 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(confirmDiscardInapplicableValues
            ? { ...payload, confirmDiscardInapplicableValues: true }
            : payload),
        })
        let saved
        try {
          saved = await submitInteraction(false)
        } catch (error) {
          const fields = typeChangeDiscardFields(error)
          if (!fields) throw error
          const approved = await confirm({
            title: t('customers.calendar.editor.discardTitle'),
            text: `${t('customers.calendar.editor.discardDescription')} ${t('customers.calendar.editor.discardFields')} ${fields.map((field) => {
              const definition = customFields.allDefinitions.find((entry) => `cf_${entry.key}` === field)
              if (definition?.label) return definition.label
              const labelKeys: Record<string, string> = {
                location: 'customers.calendar.editor.location',
                participants: 'customers.calendar.editor.attendees',
                linkedEntities: 'customers.calendar.editor.resources',
                allDay: 'customers.calendar.editor.allDay',
                durationMinutes: 'customers.calendar.editor.dates.ends',
                priority: 'customers.calendar.editor.priority.label',
                recurrenceRule: 'customers.calendar.editor.repeat.label',
                recurrenceEnd: 'customers.calendar.editor.repeat.ends',
              }
              return t(labelKeys[field] ?? 'customers.calendar.editor.discardUnknownField')
            }).join(', ')}`,
            confirmText: t('customers.calendar.editor.discardConfirm'),
            cancelText: t('customers.calendar.editor.cancel'),
            variant: 'destructive',
          })
          if (!approved) return
          saved = await submitInteraction(true)
        }
        const savedId = saved?.result?.id ?? item?.id
        if (savedId) {
          await Promise.allSettled(Array.from(afterSaveHandlers.current, (handler) => handler(savedId)))
        }
        flash(t('customers.calendar.editor.saved', 'Event saved'), 'success')
        onOpenChange(false)
        requestAnimationFrame(() => { onSaved() })
      } catch (err) {
        // Surface an optimistic-lock 409 as the persistent conflict bar and
        // close — the bar renders at page level, behind the dialog overlay.
        if (extractOptimisticLockConflict(err)) {
          surfaceRecordConflict(err, t)
          onOpenChange(false)
          return
        }
        throw err
      } finally {
        setSaving(false)
      }
    },
    [catalogItems, catalogStatus, customFields.status, customFields.definitions, customFields.allDefinitions, injectionWidgets.loading, injectionWidgets.error, editorWidgetsLoading, confirm, initialTypeKey, initialValues.allDay, initialValues.timezone, isEdit, item, mode, onOpenChange, onSaved, resourcesEnabled, staffEnabled, t],
  )

  const groups = React.useMemo<CrudFormGroup[]>(
    () => [
      {
        id: 'details',
        bare: true,
        component: (ctx) => (
          <>
            <EditorBody
              values={ctx.values}
              errors={ctx.errors}
              setValue={ctx.setValue}
              open={open}
              isEdit={isEdit}
              item={item}
              conflictScope={conflictScope ?? 'all'}
              currentUserId={currentUserId ?? null}
              resourcesEnabled={resourcesEnabled === true}
              staffEnabled={staffEnabled !== false}
              saving={saving}
              catalogItems={catalogItems}
              catalogReady={catalogStatus === 'ready' && !customFieldsFailed}
              catalogError={catalogStatus === 'error' || catalogStatus === 'stale'}
              customFieldsError={customFieldsFailed}
              onRetryCatalog={retryFailedReads}
              onSelectedTypeChange={setSelectedTypeKey}
            />
            {showEditorWidgets ? (
              <InjectionSpot spotId={editorSpotId} context={editorWidgetContext} disabled={saving} widgetsOverride={editorWidgets.widgets} />
            ) : null}
          </>
        ),
      },
      ...(customFields.fields.length ? [{ id: 'customFields', title: t('entities.customFields.title'), fields: customFields.fields.map((field) => field.id) }] : []),
    ],
    [open, isEdit, item, conflictScope, currentUserId, resourcesEnabled, staffEnabled, saving, catalogItems, catalogStatus, customFieldsFailed, retryFailedReads, customFields.fields, showEditorWidgets, editorSpotId, editorWidgetContext, editorWidgets.widgets, t],
  )

  const handleKeyDown = useDialogKeyHandler({
    onCancel: () => { void requestClose() },
    onConfirm: () => {
      const formElement = document.getElementById(FORM_ID)
      if (formElement instanceof HTMLFormElement) formElement.requestSubmit()
    },
    disabled: saving || customFields.status !== 'ready' || injectionWidgets.loading || !!injectionWidgets.error || catalog.status !== 'ready' || (mode === 'create' && !canCreateType),
  })

  const dialogTitle = isEdit ? t('customers.calendar.editor.title.edit', 'Edit event') : t('customers.calendar.editor.title.create', 'New event')

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => { if (nextOpen) onOpenChange(true); else void requestClose() }}>
      <DialogContent
        onKeyDown={handleKeyDown}
        // Only dismiss on a genuine click OUTSIDE the whole editor. Radix
        // relays a click inside the dialog (but outside an open DS
        // DatePicker/Select popover) up to the dialog as an "interact
        // outside" event when it dismisses that popover — without this guard
        // it would tear down the entire editor. Keep it open when the target
        // is inside the dialog body or inside any portalled popover. The
        // shared confirm renders as a native modal `<dialog>` on top of the
        // editor; answering it is not an outside click either, otherwise it
        // would re-request the close it is asking about.
        onInteractOutside={(event) => {
          const target = event.detail.originalEvent.target as HTMLElement | null
          if (target?.closest('[data-dialog-content]') || target?.closest('[data-radix-popper-content-wrapper]') || target?.closest('dialog')) {
            event.preventDefault()
          }
        }}
        aria-describedby={undefined}
        dismissible={false}
        className="flex h-dvh max-h-dvh w-screen max-w-none flex-col gap-0 overflow-clip rounded-none border-0 bg-background p-0 shadow-xl sm:h-auto sm:max-h-[calc(100dvh-4rem)] sm:w-full sm:max-w-lg sm:rounded-2xl sm:border-0 lg:max-w-3xl"
      >
        <VisuallyHidden>
          <DialogTitle>{dialogTitle}</DialogTitle>
        </VisuallyHidden>
        <div className="flex shrink-0 items-center gap-3 border-b border-border bg-background py-4 pl-5 pr-4">
          <Calendar aria-hidden className="size-6 shrink-0 text-foreground" strokeWidth={1.75} />
          <p className="min-w-0 flex-1 text-sm font-medium leading-5 text-foreground">{dialogTitle}</p>
          <IconButton
            variant="ghost"
            size="sm"
            onClick={() => { void requestClose() }}
            aria-label={t('customers.calendar.editor.close', 'Close')}
            className="shrink-0 text-muted-foreground"
          >
            <X aria-hidden className="size-5" />
          </IconButton>
        </div>
        <div
          data-error-scroll-container
          className="min-h-0 flex-1 overflow-y-auto"
          onScroll={() => {
            // Tell the DS date/time fields to close their (controlled) popover
            // so a portalled popover doesn't float over the form or drift away
            // from its field while scrolling (#3747 feedback). Radix ignores
            // synthetic dismiss events, so the fields drive their own `open`.
            document.dispatchEvent(new CustomEvent(EDITOR_SCROLL_EVENT))
          }}
        >
          <div className="px-4 py-4 sm:px-6 sm:py-5">
            {formReady ? (
              <CrudForm<Record<string, unknown>>
                key={formKey}
                formId={FORM_ID}
                embedded
                trackDirtyWhenEmbedded
                onDirtyChange={handleDirtyChange}
                hideFooterActions
                customFieldsManageMode="page"
                fields={customFields.fields}
                groups={groups}
                initialValues={initialValues}
                injectionSpotId={INTERACTION_INJECTION_SPOT}
                onSubmit={handleSubmit}
              />
            ) : catalog.status === 'error' ? (
              <CatalogStatusAlert error onRetry={catalog.retry} />
            ) : (
              <div className="flex min-h-80 items-center justify-center">
                <LoadingMessage label={t('customers.calendar.editor.catalogLoading')} />
              </div>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center justify-end gap-3 border-t border-border bg-background px-5 py-4">
          <Button
            type="button"
            variant="outline"
            onClick={() => { void requestClose() }}
          >
            {t('customers.calendar.editor.cancel', 'Cancel')}
          </Button>
          <Button
            type="submit"
            form={FORM_ID}
            disabled={saving || customFields.status !== 'ready' || injectionWidgets.loading || !!injectionWidgets.error || editorWidgetsLoading || catalog.status !== 'ready' || (mode === 'create' && !canCreateType)}
          >
            {saving ? t('customers.calendar.editor.saving', 'Saving…') : t('customers.calendar.editor.save', 'Save event')}
          </Button>
        </div>
      </DialogContent>
      {ConfirmDialogElement}
    </Dialog>
  )
}
