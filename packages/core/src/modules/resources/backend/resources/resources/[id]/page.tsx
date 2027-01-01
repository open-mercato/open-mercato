"use client"

import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import * as React from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { FormHeader } from '@open-mercato/ui/backend/forms'
import { Button } from '@open-mercato/ui/primitives/button'
import { Tabs, TabsList, TabsTrigger } from '@open-mercato/ui/primitives/tabs'
import { apiCallOrThrow, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { collectCustomFieldValues } from '@open-mercato/ui/backend/utils/customFieldValues'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { updateCrud, deleteCrud } from '@open-mercato/ui/backend/utils/crud'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { ActivitiesSection, NotesSection, RecordNotFoundState, type SectionAction, type TagOption } from '@open-mercato/ui/backend/detail'
import { buildRecordInjectionContext, useSetCurrentRecordInjectionContext } from '@open-mercato/ui/backend/injection/recordContext'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { VersionHistoryAction } from '@open-mercato/ui/backend/version-history'
import { SendObjectMessageDialog } from '@open-mercato/ui/backend/messages'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { extractCustomFieldEntries } from '@open-mercato/shared/lib/crud/custom-fields-client'
import { createTranslatorWithFallback } from '@open-mercato/shared/lib/i18n/translate'
import { buildResourceScheduleItems } from '@open-mercato/core/modules/resources/lib/resourceSchedule'
import { RESOURCES_RESOURCE_FIELDSET_DEFAULT } from '@open-mercato/core/modules/resources/lib/resourceCustomFields'
import { normalizeCapacityInput } from '@open-mercato/core/modules/resources/lib/capacityUnits'
import type { AvailabilityScheduleItemBuilder } from '@open-mercato/core/modules/planner/components/AvailabilityRulesEditor'
import { DetailReadOnly } from '@open-mercato/ui/backend/detail/DetailReadOnly'
import { useResourcePermissions } from '../../../../components/useResourcePermissions'
import { ResourcesResourceForm, useResourcesResourceFormConfig } from '@open-mercato/core/modules/resources/components/ResourceCrudForm'
import { useModuleEnabled } from '@open-mercato/ui/backend/modules/useModuleEnabled'
import { renderDictionaryColor, renderDictionaryIcon, ICON_SUGGESTIONS } from '@open-mercato/core/modules/dictionaries/components/dictionaryAppearance'
import { createResourceNotesAdapter } from '@open-mercato/core/modules/resources/components/detail/notesAdapter'
import { createResourceActivitiesAdapter } from '@open-mercato/core/modules/resources/components/detail/activitiesAdapter'
import { useResourceActivityTypes } from '@open-mercato/core/modules/resources/components/detail/useResourceActivityTypes'
import type { DictionarySelectLabels } from '@open-mercato/core/modules/dictionaries/components/DictionaryEntrySelect'

const AvailabilityRulesEditor = React.lazy(async () => ({
  default: (await import('@open-mercato/core/modules/planner/components/AvailabilityRulesEditor')).AvailabilityRulesEditor,
}))

type ResourceRecord = {
  id: string
  name: string
  description?: string | null
  resourceTypeId: string | null
  capacity: number | null
  capacityUnitValue: string | null
  capacityUnitName: string | null
  capacityUnitColor: string | null
  capacityUnitIcon: string | null
  tags?: TagOption[] | null
  isActive: boolean
  appearanceIcon?: string | null
  appearanceColor?: string | null
  resource_type_id?: string | null
  capacity_unit_value?: string | null
  capacity_unit_name?: string | null
  capacity_unit_color?: string | null
  capacity_unit_icon?: string | null
  appearance_icon?: string | null
  appearance_color?: string | null
  is_active?: boolean
  availabilityRuleSetId?: string | null
  availability_rule_set_id?: string | null
  customFieldsetCode?: string | null
  custom_fieldset_code?: string | null
} & Record<string, unknown>

type ResourceResponse = {
  items: ResourceRecord[]
}

type ResourceDetailMutationContext = {
  formId: string
  resourceKind: string
  resourceId?: string
  data: Record<string, unknown> | null
  retryLastMutation: () => Promise<boolean>
}

function normalizeResourceRecord(record: ResourceRecord): ResourceRecord {
  return {
    ...record,
    resourceTypeId: record.resourceTypeId ?? record.resource_type_id ?? null,
    description: record.description ?? null,
    capacityUnitValue: record.capacityUnitValue ?? record.capacity_unit_value ?? null,
    capacityUnitName: record.capacityUnitName ?? record.capacity_unit_name ?? null,
    capacityUnitColor: record.capacityUnitColor ?? record.capacity_unit_color ?? null,
    capacityUnitIcon: record.capacityUnitIcon ?? record.capacity_unit_icon ?? null,
    appearanceIcon: record.appearanceIcon ?? record.appearance_icon ?? null,
    appearanceColor: record.appearanceColor ?? record.appearance_color ?? null,
    isActive: record.isActive ?? record.is_active ?? true,
    customFieldsetCode: record.customFieldsetCode ?? record.custom_fieldset_code ?? null,
  }
}

export default function ResourcesResourceDetailPage({ params }: { params?: { id?: string } }) {
  const resourceId = params?.id
  const t = useT()
  const detailTranslator = React.useMemo(() => createTranslatorWithFallback(t), [t])
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const [initialValues, setInitialValues] = React.useState<Record<string, unknown> | null>(null)
  const [isNotFound, setIsNotFound] = React.useState(false)
  // Capture the record (incl. its optimistic-lock `updatedAt`) exactly ONCE per
  // resource. The load effect's deps include identity-unstable values (`t`,
  // `resolveFieldsetCode`), so without this guard a re-render would re-fetch and
  // overwrite `initialValues.updatedAt` with a newer server value mid-edit —
  // silently defeating optimistic locking (a concurrent change would no longer be
  // detected) and making the conflict flaky.
  const loadedResourceIdRef = React.useRef<string | null>(null)
  const [tags, setTags] = React.useState<TagOption[]>([])
  const [activeTab, setActiveTab] = React.useState<'details' | 'availability'>('details')
  const [activeDetailTab, setActiveDetailTab] = React.useState<'notes' | 'activities'>('notes')
  const [sectionAction, setSectionAction] = React.useState<SectionAction | null>(null)
  const [availabilityRuleSetId, setAvailabilityRuleSetId] = React.useState<string | null>(null)
  const [selectedCapacityUnit, setSelectedCapacityUnit] = React.useState<{
    value: string
    label: string
    color?: string | null
    icon?: string | null
  } | null>(null)
  const flashShownRef = React.useRef(false)
  const { canManage, userId } = useResourcePermissions()
  const plannerEnabled = useModuleEnabled('planner') !== false
  const showDictionarySuggestions = useModuleEnabled('dictionaries') !== false
  const visibleTab = plannerEnabled ? activeTab : 'details'

  const availabilityMode = 'availability'
  const mutationContextId = React.useMemo(
    () => (resourceId ? `resources.resource:${resourceId}` : 'resources.resource:pending'),
    [resourceId],
  )
  const { runMutation, retryLastMutation } = useGuardedMutation<ResourceDetailMutationContext>({
    contextId: mutationContextId,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })
  const mutationContext = React.useMemo<ResourceDetailMutationContext>(
    () => ({
      formId: mutationContextId,
      resourceKind: 'resources.resource',
      resourceId,
      data: initialValues,
      retryLastMutation,
    }),
    [initialValues, mutationContextId, resourceId, retryLastMutation],
  )
  const runMutationWithContext = React.useCallback(
    async <T,>(operation: () => Promise<T>, mutationPayload?: Record<string, unknown>): Promise<T> => (
      runMutation({
        operation,
        mutationPayload,
        context: mutationContext,
      })
    ),
    [mutationContext, runMutation],
  )
  const notesAdapter = React.useMemo(
    () => createResourceNotesAdapter(detailTranslator, { runMutation: runMutationWithContext }),
    [detailTranslator, runMutationWithContext],
  )
  const activitiesAdapter = React.useMemo(
    () => createResourceActivitiesAdapter(detailTranslator, { runMutation: runMutationWithContext }),
    [detailTranslator, runMutationWithContext],
  )

  const activityTypeLabels = React.useMemo<DictionarySelectLabels>(() => ({
    placeholder: t('resources.resources.detail.activities.dictionary.placeholder', 'Select an activity type'),
    addLabel: t('resources.resources.detail.activities.dictionary.add', 'Add type'),
    addPrompt: t('resources.resources.detail.activities.dictionary.prompt', 'Name the type'),
    dialogTitle: t('resources.resources.detail.activities.dictionary.dialogTitle', 'Add activity type'),
    valueLabel: t('resources.resources.detail.activities.dictionary.valueLabel', 'Name'),
    valuePlaceholder: t('resources.resources.detail.activities.dictionary.valuePlaceholder', 'Name'),
    labelLabel: t('resources.resources.detail.activities.dictionary.labelLabel', 'Label'),
    labelPlaceholder: t('resources.resources.detail.activities.dictionary.labelPlaceholder', 'Display name shown in UI'),
    emptyError: t('resources.resources.detail.activities.dictionary.emptyError', 'Please enter a name'),
    cancelLabel: t('resources.resources.detail.activities.dictionary.cancel', 'Cancel'),
    saveLabel: t('resources.resources.detail.activities.dictionary.save', 'Save'),
    saveShortcutHint: t('resources.resources.detail.activities.dictionary.saveShortcut', '⌘/Ctrl + Enter'),
    errorLoad: t('resources.resources.detail.activities.dictionary.errorLoad', 'Failed to load options'),
    errorSave: t('resources.resources.detail.activities.dictionary.errorSave', 'Failed to save option'),
    loadingLabel: t('resources.resources.detail.activities.dictionary.loading', 'Loading…'),
    manageTitle: t('resources.resources.detail.activities.dictionary.manage', 'Manage dictionary'),
  }), [t])

  const {
    dictionariesEnabled,
    activityDictionaryId,
    activityTypeEntries,
    loadActivityOptions,
    createActivityOption,
  } = useResourceActivityTypes(t)

  const activityTypeMap = React.useMemo(
    () => new Map(activityTypeEntries.map((entry) => [entry.value, entry])),
    [activityTypeEntries],
  )

  const resolveActivityPresentation = React.useCallback(
    (activity: { activityType: string; appearanceIcon?: string | null; appearanceColor?: string | null }) => {
      const entry = activityTypeMap.get(activity.activityType)
      return {
        label: entry?.label ?? activity.activityType,
        icon: entry?.icon ?? activity.appearanceIcon ?? null,
        color: entry?.color ?? activity.appearanceColor ?? null,
      }
    },
    [activityTypeMap],
  )

  const manageActivityHref = React.useMemo(() => {
    if (!activityDictionaryId) return '/backend/config/dictionaries'
    return `/backend/config/dictionaries?dictionaryId=${encodeURIComponent(activityDictionaryId)}`
  }, [activityDictionaryId])

  const appearanceLabels = React.useMemo(() => ({
    colorLabel: t('resources.resources.detail.activities.appearance.colorLabel', 'Color'),
    colorHelp: t('resources.resources.detail.activities.appearance.colorHelp', 'Pick a highlight color for this entry.'),
    colorClearLabel: t('resources.resources.detail.activities.appearance.colorClear', 'Remove color'),
    iconLabel: t('resources.resources.detail.activities.appearance.iconLabel', 'Icon or emoji'),
    iconPlaceholder: t('resources.resources.detail.activities.appearance.iconPlaceholder', 'Type an emoji or pick one of the suggestions.'),
    iconPickerTriggerLabel: t('resources.resources.detail.activities.appearance.iconBrowse', 'Browse icons and emojis'),
    iconSearchPlaceholder: t('resources.resources.detail.activities.appearance.iconSearchPlaceholder', 'Search icons or emojis…'),
    iconSearchEmptyLabel: t('resources.resources.detail.activities.appearance.iconSearchEmpty', 'No icons match your search.'),
    iconSuggestionsLabel: t('resources.resources.detail.activities.appearance.iconSuggestions', 'Suggestions'),
    iconClearLabel: t('resources.resources.detail.activities.appearance.iconClear', 'Remove icon'),
    previewEmptyLabel: t('resources.resources.detail.activities.appearance.previewEmpty', 'No appearance selected'),
  }), [t])

  const renderCustomFields = React.useCallback((activity: { id?: string; customFields?: Array<{ key: string; label?: string | null; value: unknown }> }) => {
    const entries = Array.isArray(activity.customFields) ? activity.customFields : []
    if (!entries.length) return null
    const emptyLabel = t('resources.resources.detail.activities.customFields.empty', 'Not provided')
    return (
      <div className="grid gap-3 sm:grid-cols-2">
        {entries.map((entry, index) => {
          const label = entry.label ?? entry.key
          const value = entry.value
          const hasValue = !(value == null || value === '' || (Array.isArray(value) && value.length === 0))
          const content = hasValue
            ? Array.isArray(value)
              ? value.map((item) => String(item)).join(', ')
              : String(value)
            : emptyLabel
          return (
            <div
              key={`activity-${activity.id ?? 'row'}-custom-${index}`}
              className="rounded-md border border-border/70 bg-muted/30 px-3 py-2"
            >
              <div className="text-xs font-medium text-muted-foreground">{label}</div>
              <div className="mt-1 text-sm text-foreground">{content}</div>
            </div>
          )
        })}
      </div>
    )
  }, [t])

  React.useEffect(() => {
    if (!searchParams) return
    const tabParam = searchParams.get('tab')
    if (tabParam === 'availability' && plannerEnabled) {
      setActiveTab('availability')
    }
    const created = searchParams.get('created') === '1'
    if (created && !flashShownRef.current) {
      flashShownRef.current = true
      flash(
        plannerEnabled
          ? t('resources.resources.flash.createdAvailability', 'Saved. You can now set availability.')
          : t('resources.resources.flash.created', 'Resource created.'),
        'success',
      )
      const nextParams = new URLSearchParams(searchParams.toString())
      nextParams.delete('created')
      const nextQuery = nextParams.toString()
      const nextPath = resourceId
        ? `/backend/resources/resources/${encodeURIComponent(resourceId)}${nextQuery ? `?${nextQuery}` : ''}`
        : `/backend/resources/resources${nextQuery ? `?${nextQuery}` : ''}`
      router.replace(nextPath)
    }
  }, [plannerEnabled, resourceId, router, searchParams, t])

  const buildScheduleItems = React.useCallback<AvailabilityScheduleItemBuilder>(
    ({ availabilityRules, translate }) => buildResourceScheduleItems({
      availabilityRules,
      isAvailableByDefault: false,
      translate,
    }),
    [],
  )

  const tagLabels = React.useMemo(
    () => ({
      loading: t('resources.resources.tags.loading', 'Loading tags...'),
      placeholder: t('resources.resources.tags.placeholder', 'Type to add tags'),
      empty: t('resources.resources.tags.empty', 'No tags yet. Add labels to keep resources organized.'),
      loadError: t('resources.resources.tags.loadError', 'Failed to load tags.'),
      createError: t('resources.resources.tags.createError', 'Failed to create tag.'),
      updateError: t('resources.resources.tags.updateError', 'Failed to update tags.'),
      labelRequired: t('resources.resources.tags.labelRequired', 'Tag name is required.'),
      saveShortcut: t('resources.resources.tags.saveShortcut', 'Save Cmd+Enter / Ctrl+Enter'),
      cancelShortcut: t('resources.resources.tags.cancelShortcut', 'Cancel (Esc)'),
      edit: t('ui.forms.actions.edit', 'Edit'),
      cancel: t('ui.forms.actions.cancel', 'Cancel'),
      success: t('resources.resources.tags.success', 'Tags updated.'),
    }),
    [t],
  )

  const handleSubmit = React.useCallback(async (values: Record<string, unknown>) => {
    if (!resourceId) return
    const appearance = values.appearance && typeof values.appearance === 'object'
      ? values.appearance as { icon?: string | null; color?: string | null }
      : {}
    const { appearance: _appearance, ...rest } = values
    const customFieldsetCode = typeof values.customFieldsetCode === 'string' && values.customFieldsetCode.trim().length
      ? values.customFieldsetCode.trim()
      : RESOURCES_RESOURCE_FIELDSET_DEFAULT
    const payload: Record<string, unknown> = {
      ...rest,
      id: resourceId,
      resourceTypeId: values.resourceTypeId || null,
      capacity: normalizeCapacityInput(values.capacity),
      capacityUnitValue: values.capacityUnitValue ? String(values.capacityUnitValue) : null,
      appearanceIcon: appearance.icon ?? null,
      appearanceColor: appearance.color ?? null,
      isActive: values.isActive ?? true,
      customFieldsetCode,
      ...collectCustomFieldValues(values),
    }
    if (!payload.name || String(payload.name).trim().length === 0) {
      throw createCrudFormError(t('resources.resources.form.errors.nameRequired', 'Name is required.'))
    }
    await updateCrud('resources/resources', payload, {
      errorMessage: t('resources.resources.form.errors.update', 'Failed to update resource.'),
    })
    flash(t('resources.resources.form.flash.updated', 'Resource updated.'), 'success')
  }, [resourceId, t])

  const tabs = React.useMemo(() => ([
    { id: 'details', label: t('resources.resources.tabs.details', 'Details') },
    ...(plannerEnabled
      ? [{ id: 'availability', label: t('resources.resources.tabs.availability', 'Availability') }]
      : []),
  ]), [plannerEnabled, t])
  const detailTabs = React.useMemo(() => ([
    { id: 'notes' as const, label: t('resources.resources.detail.tabs.notes', 'Notes') },
    { id: 'activities' as const, label: t('resources.resources.detail.tabs.activities', 'Activities') },
  ]), [t])

  const loadTagOptions = React.useCallback(
    async (query?: string): Promise<TagOption[]> => {
      const params = new URLSearchParams({ pageSize: '100' })
      if (query) params.set('search', query)
      const payload = await readApiResultOrThrow<Record<string, unknown>>(
        `/api/resources/tags?${params.toString()}`,
        undefined,
        { errorMessage: t('resources.resources.tags.loadError', 'Failed to load tags.') },
      )
      const items = Array.isArray(payload?.items) ? payload.items : []
      return items
        .map((item: unknown): TagOption | null => {
          if (!item || typeof item !== 'object') return null
          const raw = item as { id?: unknown; tagId?: unknown; label?: unknown; slug?: unknown; color?: unknown }
          const rawId =
            typeof raw.id === 'string'
              ? raw.id
              : typeof raw.tagId === 'string'
                ? raw.tagId
                : null
          if (!rawId) return null
          const labelValue =
            (typeof raw.label === 'string' && raw.label.trim().length && raw.label.trim()) ||
            (typeof raw.slug === 'string' && raw.slug.trim().length && raw.slug.trim()) ||
            rawId
          const color = typeof raw.color === 'string' && raw.color.trim().length ? raw.color.trim() : null
          return { id: rawId, label: labelValue, color }
        })
        .filter((entry): entry is TagOption => entry !== null)
    },
    [t],
  )

  const createTag = React.useCallback(
    async (label: string): Promise<TagOption> => {
      const trimmed = label.trim()
      if (!trimmed.length) {
        throw new Error(t('resources.resources.tags.labelRequired', 'Tag name is required.'))
      }
      const requestBody = { label: trimmed }
      const response = await runMutationWithContext(
        () => apiCallOrThrow<Record<string, unknown>>(
          '/api/resources/tags',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(requestBody),
          },
          { errorMessage: t('resources.resources.tags.createError', 'Failed to create tag.') },
        ),
        { operation: 'createTag', label: trimmed },
      )
      const payload = response.result ?? {}
      const id =
        typeof payload?.id === 'string'
          ? payload.id
          : typeof payload?.tagId === 'string'
            ? payload.tagId
            : ''
      if (!id) throw new Error(t('resources.resources.tags.createError', 'Failed to create tag.'))
      const color = typeof payload?.color === 'string' && payload.color.trim().length
        ? payload.color.trim()
        : null
      return { id, label: trimmed, color }
    },
    [runMutationWithContext, t],
  )

  const assignTag = React.useCallback(async (tagId: string) => {
    if (!resourceId) return
    const requestBody = { tagId, resourceId }
    await runMutationWithContext(
      () => apiCallOrThrow(
        '/api/resources/resources/tags/assign',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(requestBody),
        },
        { errorMessage: t('resources.resources.tags.updateError', 'Failed to update tags.') },
      ),
      { operation: 'assignTag', resourceId, tagId },
    )
  }, [resourceId, runMutationWithContext, t])

  const unassignTag = React.useCallback(async (tagId: string) => {
    if (!resourceId) return
    const requestBody = { tagId, resourceId }
    await runMutationWithContext(
      () => apiCallOrThrow(
        '/api/resources/resources/tags/unassign',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(requestBody),
        },
        { errorMessage: t('resources.resources.tags.updateError', 'Failed to update tags.') },
      ),
      { operation: 'unassignTag', resourceId, tagId },
    )
  }, [resourceId, runMutationWithContext, t])

  const handleTagsSave = React.useCallback(
    async ({ next, added, removed }: { next: TagOption[]; added: TagOption[]; removed: TagOption[] }) => {
      if (!resourceId) return
      const results = await Promise.allSettled([
        ...added.map((tag) => assignTag(tag.id)),
        ...removed.map((tag) => unassignTag(tag.id)),
      ])
      const failure = results.find((result) => result.status === 'rejected')
      if (failure?.status === 'rejected') {
        // Keep successful changes visible even if the reconciliation read also fails.
        setTags((current) => [
          ...current.filter((tag) => !removed.some((removedTag, i) => removedTag.id === tag.id && results[added.length + i].status === 'fulfilled')),
          ...added.filter((_, i) => results[i].status === 'fulfilled'),
        ])
        const params = new URLSearchParams({ ids: resourceId, pageSize: '1' })
        const record = await readApiResultOrThrow<ResourceResponse>(`/api/resources/resources?${params}`)
        const persistedTags = record?.items?.[0]?.tags
        if (Array.isArray(persistedTags)) setTags(persistedTags)
        throw failure.reason
      }
      setTags(next)
      flash(t('resources.resources.tags.success', 'Tags updated.'), 'success')
    },
    [assignTag, resourceId, t, unassignTag],
  )

  const tagsSection = React.useMemo(
    () => ({
      title: t('resources.resources.tags.title', 'Tags'),
      tags,
      onChange: setTags,
      loadOptions: loadTagOptions,
      createTag,
      onSave: handleTagsSave,
      labels: tagLabels,
    }),
    [createTag, handleTagsSave, loadTagOptions, t, tagLabels, tags],
  )

  const formConfig = useResourcesResourceFormConfig({
    tagsSection,
    selectedResourceTypeId:
      typeof initialValues?.resourceTypeId === 'string' ? initialValues.resourceTypeId : null,
    selectedCapacityUnit:
      typeof initialValues?.capacityUnitValue === 'string' && initialValues.capacityUnitValue.length > 0
        ? selectedCapacityUnit
        : null,
  })
  const { resourceTypesLoaded, resolveFieldsetCode } = formConfig

  React.useEffect(() => {
    if (!resourceId || !resourceTypesLoaded) return
    // Load once per resource — never re-fetch (and thereby refresh the captured
    // optimistic-lock token) on subsequent re-renders. See loadedResourceIdRef.
    if (loadedResourceIdRef.current === resourceId) return
    setIsNotFound(false)
    let cancelled = false
    async function loadResource() {
      try {
        const params = new URLSearchParams()
        params.set('page', '1')
        params.set('pageSize', '1')
        if (resourceId) params.set('ids', resourceId)
        const record = await readApiResultOrThrow<ResourceResponse>(`/api/resources/resources?${params.toString()}`)
        const resourceRaw = Array.isArray(record?.items) ? record.items[0] : null
        const resource = resourceRaw ? normalizeResourceRecord(resourceRaw) : null
        if (!resource) {
          if (!cancelled) setIsNotFound(true)
          return
        }
        if (!cancelled) {
          loadedResourceIdRef.current = resourceId ?? null
          const customValues = extractCustomFieldEntries(resource)
          setTags(Array.isArray(resource.tags) ? resource.tags : [])
          setAvailabilityRuleSetId(
            typeof resource.availabilityRuleSetId === 'string'
              ? resource.availabilityRuleSetId
              : typeof resource.availability_rule_set_id === 'string'
                ? resource.availability_rule_set_id
                : null,
          )
          setSelectedCapacityUnit(
            typeof resource.capacityUnitValue === 'string' && resource.capacityUnitValue.length > 0
              ? {
                  value: resource.capacityUnitValue,
                  label:
                    typeof resource.capacityUnitName === 'string' && resource.capacityUnitName.length > 0
                      ? resource.capacityUnitName
                      : resource.capacityUnitValue,
                  color: typeof resource.capacityUnitColor === 'string' ? resource.capacityUnitColor : null,
                  icon: typeof resource.capacityUnitIcon === 'string' ? resource.capacityUnitIcon : null,
                }
              : null,
          )
          setInitialValues({
            id: resource.id,
            name: resource.name,
            description: resource.description ?? '',
            resourceTypeId: resource.resourceTypeId || '',
            capacity: resource.capacity ?? '',
            capacityUnitValue: resource.capacityUnitValue ?? '',
            appearance: { icon: resource.appearanceIcon ?? null, color: resource.appearanceColor ?? null },
            isActive: resource.isActive ?? true,
            updatedAt:
              typeof resource.updatedAt === 'string'
                ? resource.updatedAt
                : typeof resource.updated_at === 'string'
                  ? resource.updated_at
                  : null,
            customFieldsetCode:
              typeof resource.customFieldsetCode === 'string' && resource.customFieldsetCode.trim().length
                ? resource.customFieldsetCode.trim()
                : resource.resourceTypeId
                  ? resolveFieldsetCode(resource.resourceTypeId)
                  : RESOURCES_RESOURCE_FIELDSET_DEFAULT,
            ...customValues,
          })
        }
      } catch (error) {
        reportTelemetryError(error, { module: 'resources', code: 'resources.detail_failed' })
        const message = error instanceof Error ? error.message : t('resources.resources.form.errors.load', 'Failed to load resource.')
        flash(message, 'error')
      }
    }
    loadResource()
    return () => { cancelled = true }
  }, [resourceId, resourceTypesLoaded, resolveFieldsetCode, t])

  const handleDelete = React.useCallback(async () => {
    if (!resourceId) return
    const resourceOptimisticLockHeader = buildOptimisticLockHeader(
      typeof initialValues?.updatedAt === 'string' ? initialValues.updatedAt : null,
    )
    const deleteResource = () => deleteCrud('resources/resources', resourceId, {
      errorMessage: t('resources.resources.form.errors.delete', 'Failed to delete resource.'),
    })
    await runMutationWithContext(
      () => Object.keys(resourceOptimisticLockHeader).length > 0
        ? withScopedApiRequestHeaders(resourceOptimisticLockHeader, deleteResource)
        : deleteResource(),
      { operation: 'deleteResource', id: resourceId, updatedAt: initialValues?.updatedAt ?? null },
    )
    flash(t('resources.resources.form.flash.deleted', 'Resource deleted.'), 'success')
    router.push('/backend/resources/resources')
  }, [initialValues?.updatedAt, resourceId, router, runMutationWithContext, t])

  const handleRulesetChange = React.useCallback(async (nextId: string | null) => {
    if (!resourceId) return
    const updateSchedule = () => updateCrud('resources/resources', { id: resourceId, availabilityRuleSetId: nextId }, {
      errorMessage: t('resources.resources.availability.ruleset.updateError', 'Failed to update schedule.'),
    })
    const resourceOptimisticLockHeader = buildOptimisticLockHeader(
      typeof initialValues?.updatedAt === 'string' ? initialValues.updatedAt : null,
    )
    const response = await runMutationWithContext(
      () => Object.keys(resourceOptimisticLockHeader).length > 0
        ? withScopedApiRequestHeaders(resourceOptimisticLockHeader, updateSchedule)
        : updateSchedule(),
      { operation: 'updateAvailabilityRuleSet', id: resourceId, availabilityRuleSetId: nextId },
    )
    const updatedAt = response?.result?.updatedAt
    if (typeof updatedAt === 'string') {
      // Advance the token only for our own save. A background refetch could hide concurrent edits.
      setInitialValues((current) =>
        current?.id === resourceId && current.updatedAt === initialValues?.updatedAt ? { ...current, updatedAt } : current,
      )
    }
    setAvailabilityRuleSetId(nextId)
    flash(t('resources.resources.availability.ruleset.updateSuccess', 'Schedule updated.'), 'success')
  }, [initialValues?.updatedAt, resourceId, runMutationWithContext, t])

  const resourceTitle =
    typeof initialValues?.name === 'string' && initialValues.name.trim().length > 0
      ? initialValues.name.trim()
      : t('resources.resources.detail.untitled', 'Unnamed resource')

  // Publish page-load record context to the AppShell-owned `backend:record:current`
  // mount so the enterprise record_locks widget resolves `resources.resource` + id
  // explicitly. The resourceKind mirrors the VersionHistoryAction config / ResourceCrudForm
  // `versionHistory` so the held lock matches the save-time conflict surface for the resource.
  useSetCurrentRecordInjectionContext(
    buildRecordInjectionContext({
      resourceKind: 'resources.resource',
      resourceId: resourceId || null,
      updatedAt: typeof initialValues?.updatedAt === 'string' ? initialValues.updatedAt : null,
      data: initialValues,
      path: pathname,
    }),
  )

  if (isNotFound) {
    return (
      <Page>
        <PageBody>
          <RecordNotFoundState
            label={t('resources.resources.form.errors.notFound', 'Resource not found.')}
            backHref="/backend/resources/resources"
            backLabel={t('resources.resources.detail.back', 'Back to resources')}
          />
        </PageBody>
      </Page>
    )
  }

  return (
    <Page>
      <PageBody>
        <DetailReadOnly readOnly={!canManage}>
          <div className="space-y-6">
          <FormHeader
            mode="detail"
            backHref="/backend/resources/resources"
            backLabel={t('resources.resources.detail.back', 'Back to resources')}
            utilityActions={(
              <>
                {resourceId ? (
                  <SendObjectMessageDialog
                    object={{
                      entityModule: 'resources',
                      entityType: 'resource',
                      entityId: resourceId,
                      previewData: {
                        title: resourceTitle,
                      },
                    }}
                    viewHref={`/backend/resources/resources/${resourceId}`}
                  />
                ) : null}
                <VersionHistoryAction
                  config={resourceId ? { resourceKind: 'resources.resource', resourceId, includeRelated: true } : null}
                  t={t}
                />
              </>
            )}
            title={resourceTitle}
            subtitle={t('resources.resources.detail.subtitle', 'Resource profile and activity')}
          />

          <Tabs
            value={visibleTab}
            onValueChange={(value) => setActiveTab(value as 'details' | 'availability')}
            variant="underline"
          >
            <TabsList
              className="w-full flex-wrap"
              aria-label={t('resources.resources.tabs.label', 'Resource sections')}
            >
              {tabs.map((tab) => (
                <TabsTrigger key={tab.id} value={tab.id}>
                  {tab.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>

          {visibleTab === 'details' ? (
            <>
              <div className="rounded-lg border bg-card p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <Tabs
                    value={activeDetailTab}
                    onValueChange={(value) => setActiveDetailTab(value as 'notes' | 'activities')}
                    variant="underline"
                  >
                    <TabsList className="h-auto flex-wrap border-b-0">
                      {detailTabs.map((tab) => (
                        <TabsTrigger key={tab.id} value={tab.id}>
                          {tab.label}
                        </TabsTrigger>
                      ))}
                    </TabsList>
                  </Tabs>
                  {canManage && sectionAction ? (
                    <Button
                      type="button"
                      size="sm"
                      disabled={sectionAction.disabled}
                      onClick={() => sectionAction.onClick()}
                    >
                      {sectionAction.icon ?? null}
                      {sectionAction.label}
                    </Button>
                  ) : null}
                </div>
                {activeDetailTab === 'notes' ? (
                  <NotesSection
                    entityId={resourceId ?? null}
                    emptyLabel={t('resources.resources.detail.notes.empty', 'No notes yet.')}
                    viewerUserId={userId}
                    viewerName={null}
                    viewerEmail={null}
                    addActionLabel={t('resources.resources.detail.notes.add', 'Add note')}
                    emptyState={{
                      title: t('resources.resources.detail.notes.emptyTitle', 'Keep everyone in the loop'),
                      actionLabel: t('resources.resources.detail.notes.emptyAction', 'Add a note'),
                    }}
                    onActionChange={setSectionAction}
                    translator={detailTranslator}
                    labelPrefix="resources.resources.detail.notes"
                    inlineLabelPrefix="resources.resources.detail.inline"
                    dataAdapter={notesAdapter}
                    renderIcon={renderDictionaryIcon}
                    renderColor={renderDictionaryColor}
                    iconSuggestions={showDictionarySuggestions ? ICON_SUGGESTIONS : []}
                  />
                ) : null}
                {activeDetailTab === 'activities' ? (
                  <ActivitiesSection
                    entityId={resourceId ?? null}
                    addActionLabel={t('resources.resources.detail.activities.add', 'Log activity')}
                    emptyState={{
                      title: t('resources.resources.detail.activities.emptyTitle', 'No activities yet'),
                      actionLabel: t('resources.resources.detail.activities.emptyAction', 'Add an activity'),
                    }}
                    onActionChange={setSectionAction}
                    dataAdapter={activitiesAdapter}
                    activityTypeLabels={activityTypeLabels}
                    loadActivityOptions={loadActivityOptions}
                    createActivityOption={createActivityOption}
                    resolveActivityPresentation={resolveActivityPresentation}
                    renderCustomFields={renderCustomFields}
                    labelPrefix="resources.resources.detail.activities"
                    renderIcon={renderDictionaryIcon}
                    renderColor={renderDictionaryColor}
                    appearanceLabels={appearanceLabels}
                    manageHref={manageActivityHref}
                    showManageLink={dictionariesEnabled !== false}
                    customFieldEntityIds={['resources:resources_resource_activity']}
                  />
                ) : null}
              </div>

              <div>
                <h2 className="mb-4 text-sm font-semibold text-muted-foreground">
                  {t('resources.resources.detail.formTitle', 'Resource settings')}
                </h2>
                <ResourcesResourceForm
                  embedded
                  title={t('resources.resources.form.editTitle', 'Edit resource')}
                  backHref="/backend/resources/resources"
                  cancelHref="/backend/resources/resources"
                  successRedirect="/backend/resources/resources"
                  formConfig={formConfig}
                  initialValues={initialValues ?? undefined}
                  optimisticLockUpdatedAt={
                    typeof initialValues?.updatedAt === 'string'
                      ? initialValues.updatedAt
                      : null
                  }
                  onSubmit={handleSubmit}
                  readOnly={!canManage}
                  onDelete={canManage ? handleDelete : undefined}
                  isLoading={!initialValues}
                  loadingMessage={t('resources.resources.form.loading', 'Loading resource...')}
                />
              </div>
            </>
          ) : (
            <React.Suspense fallback={null}>
              <AvailabilityRulesEditor
                subjectType="resource"
                subjectId={resourceId ?? ''}
                labelPrefix="resources.resources"
                mode={availabilityMode}
                rulesetId={availabilityRuleSetId}
                readOnly={!canManage}
                onRulesetChange={canManage ? handleRulesetChange : undefined}
                buildScheduleItems={buildScheduleItems}
              />
            </React.Suspense>
          )}
          </div>
        </DetailReadOnly>
      </PageBody>
    </Page>
  )
}
