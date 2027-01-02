"use client"

import * as React from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Tabs, TabsList, TabsTrigger } from '@open-mercato/ui/primitives/tabs'
import { Input } from '@open-mercato/ui/primitives/input'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { ComboboxInput } from '@open-mercato/ui/backend/inputs'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCall, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { showRecordConflict, surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { raiseCrudError } from '@open-mercato/ui/backend/utils/serverErrors'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { invalidateCustomFieldDefs, useCustomFieldDefs } from '@open-mercato/ui/backend/utils/customFieldDefs'
import { Save, Plus, X } from 'lucide-react'
import { parseSelectedOrganizationCookie, parseSelectedTenantCookie } from '@open-mercato/core/modules/directory/utils/scopeCookies'
import { readRequestOrganizationScope } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useSupportedLocales, useT } from '@open-mercato/shared/lib/i18n/context'
import { defaultLocale, locales as shippedLocales } from '@open-mercato/shared/lib/i18n/config'
import { ISO_639_1, isValidIso639, getIso639Label } from '@open-mercato/shared/lib/i18n/iso639'
import { formatEntityLabel, buildEntityListUrl, getRecordLabel, resolveBaseValue } from '../lib/helpers'
import { resolveFieldList } from '../lib/resolve-field-list'
import type { ResolvedField } from '../lib/resolve-field-list'


const FIELD_DEFINITION_TYPE = 'entities:custom_field_def'
const TRANSLATION_MUTATION_CONTEXT_ID = 'translations.entity-translations'
const SUPPORTED_LOCALES_MUTATION_CONTEXT_ID = 'translations.supported-locales'

type TranslationManagerProps = {
  entityType?: string
  recordId?: string
  baseValues?: Record<string, unknown>
  translatableFields?: string[]
  mode?: 'standalone' | 'embedded'
  compact?: boolean
}

type EntityOption = { entityId: string; label?: string; source?: string }

type TranslationsResponse = {
  entityType: string
  entityId: string
  translations: Record<string, Record<string, unknown>>
  editorVersion?: string
  hasHiddenFields?: boolean
  createdAt?: string
  updatedAt?: string
}

type TranslationLocales = {
  /** The tenant's stored selection: which locales content can be translated into. */
  locales: string[]
  /** Which of those the admin UI itself can be rendered in. Resolved on the server. */
  servable: string[]
}

function readTranslationRequestScopeKey(): string {
  const cookies = typeof document === 'undefined' ? null : document.cookie
  return JSON.stringify([
    parseSelectedTenantCookie(cookies),
    parseSelectedOrganizationCookie(cookies),
    readRequestOrganizationScope() !== null,
  ])
}

function useDefaultTranslationLocales(): string[] {
  const supportedLocales = useSupportedLocales()
  return React.useMemo(
    () => supportedLocales.filter((locale) => shippedLocales.includes(locale)),
    [supportedLocales],
  )
}

function useTranslationLocales() {
  const defaultLocales = useDefaultTranslationLocales()
  return useQuery<TranslationLocales>({
    queryKey: ['translation-locales'],
    queryFn: async () => {
      const res = await apiCall<TranslationLocales>('/api/translations/locales')
      const fallback = { locales: [...defaultLocales], servable: [...defaultLocales] }
      if (!res.ok) return fallback
      const locales = Array.isArray(res.result?.locales) && res.result.locales.length > 0
        ? res.result.locales
        : [...defaultLocales]
      const servable = Array.isArray(res.result?.servable) && res.result.servable.length > 0
        ? res.result.servable
        : [...defaultLocales]
      return { locales, servable }
    },
    staleTime: 60_000,
  })
}

function readTranslationFields(data: TranslationsResponse | null | undefined) {
  const parsed: Record<string, Record<string, string>> = {}
  for (const [locale, fields] of Object.entries(data?.translations ?? {})) {
    parsed[locale] = Object.fromEntries(Object.entries(fields).map(([key, val]) =>
      [key, typeof val === 'string' ? val : ''],
    ))
  }
  return parsed
}

export function TranslationManager({
  entityType: propEntityType,
  recordId: propRecordId,
  baseValues: propBaseValues,
  translatableFields: propTranslatableFields,
  mode = 'standalone',
  compact = false,
}: TranslationManagerProps) {
  const t = useT()
  const queryClient = useQueryClient()
  const scopeVersion = useOrganizationScopeVersion()
  const isEmbedded = mode === 'embedded'
  const [openedScopeKey] = React.useState(readTranslationRequestScopeKey)
  const hasEditorScopeChanged = () => isEmbedded && readTranslationRequestScopeKey() !== openedScopeKey
  const scopeChangedMessage = t(
    'translations.manager.errors.organizationChanged',
    'The organization selection changed. Close and reopen the translation editor to continue.',
  )
  const assertEditorScope = () => {
    if (hasEditorScopeChanged()) throw new Error(scopeChangedMessage)
  }

  const [{ selectedEntityType, selectedRecordId }, setSelection] = React.useState({
    selectedEntityType: propEntityType ?? '',
    selectedRecordId: propRecordId ?? '',
  })
  const [activeLocale, setActiveLocale] = React.useState('')
  const [editedTranslations, setEditedTranslations] = React.useState<Record<string, Record<string, string>>>({})
  const editedTranslationsRef = React.useRef<Record<string, Record<string, string>>>({})
  const [hasUserEdited, setHasUserEdited] = React.useState(false)
  const hasUserEditedRef = React.useRef(false)
  const saveInFlightRef = React.useRef(false)

  const entityType = isEmbedded ? (propEntityType ?? '') : selectedEntityType
  const recordId = isEmbedded ? (propRecordId ?? '') : selectedRecordId

  const { data: localeData } = useTranslationLocales()
  const defaultLocales = useDefaultTranslationLocales()
  // Memoized: `locales` feeds effect dependency lists below, and a fresh array
  // on every render while the query is still loading would re-fire them.
  const locales = React.useMemo(() => localeData?.locales ?? [...defaultLocales], [localeData, defaultLocales])

  React.useEffect(() => {
    if (locales.length > 0 && (!activeLocale || !locales.includes(activeLocale))) {
      setActiveLocale(locales[0])
    }
  }, [locales, activeLocale])

  React.useEffect(() => {
    if (isEmbedded) setSelection({
      selectedEntityType: propEntityType ?? '',
      selectedRecordId: propRecordId ?? '',
    })
  }, [isEmbedded, propEntityType, propRecordId])

  const { data: entities, isLoading: loadingEntities, error: entitiesError } = useQuery<{ items: EntityOption[] }>({
    queryKey: ['entities-list', scopeVersion],
    enabled: !isEmbedded,
    queryFn: async () =>
      readApiResultOrThrow('/api/entities/entities', undefined, {
        errorMessage: t('translations.manager.errors.loadEntities', 'Failed to load entities'),
      }),
  })

  const entitySuggestions = React.useMemo(
    () =>
      (entities?.items || []).map((item) => ({
        value: item.entityId,
        label: formatEntityLabel(item.entityId, item.label),
        description: item.entityId,
      })),
    [entities],
  )

  const resolveEntityLabel = React.useCallback(
    (value: string) => {
      const match = entities?.items?.find((e) => e.entityId === value)
      return match ? formatEntityLabel(match.entityId, match.label) : formatEntityLabel(value)
    },
    [entities],
  )

  const listUrl = React.useMemo(() => entityType ? buildEntityListUrl(entityType) : null, [entityType])

  const loadRecordSuggestions = React.useCallback(
    async (query?: string) => {
      if (!entityType || !listUrl) return []
      const url = `${listUrl}?pageSize=20${query ? `&search=${encodeURIComponent(query)}` : ''}`
      const res = await apiCall<{ items: Array<Record<string, unknown>> }>(url)
      if (!res.ok) return []
      const items = res.result?.items ?? []
      return items.map((item) => ({
        value: String(item.id ?? ''),
        label: getRecordLabel(item),
      }))
    },
    [entityType, listUrl],
  )

  const { data: recordData } = useQuery<Record<string, unknown> | null>({
    queryKey: ['translation-record-data', entityType, recordId, listUrl, scopeVersion],
    enabled: !isEmbedded && !!entityType && !!recordId && !!listUrl,
    queryFn: async () => {
      const res = await apiCall<{ items: Array<Record<string, unknown>> }>(
        // Some APIs filter by `id` (catalog), others by `ids` (resources) — send both so the one recognized by the target route's buildFilters is applied
        `${listUrl}?id=${encodeURIComponent(recordId)}&ids=${encodeURIComponent(recordId)}&pageSize=1`,
      )
      if (!res.ok) return null
      const items = res.result?.items
      return Array.isArray(items) && items.length > 0 ? items[0] : null
    },
  })

  const baseValues = isEmbedded ? (propBaseValues ?? {}) : (recordData ?? {})

  const resolveRecordLabel = React.useCallback(
    (value: string) => {
      if (recordData) return getRecordLabel(recordData)
      return value
    },
    [recordData],
  )

  const { data: fieldDefs = [], isLoading: loadingFieldDefs } = useCustomFieldDefs(entityType ? [entityType] : [], {
    enabled: !!entityType,
  })

  const fieldList = React.useMemo(
    () => resolveFieldList(entityType, propTranslatableFields, fieldDefs as Array<{ key: string; kind: string; label?: string }>, baseValues),
    [entityType, propTranslatableFields, fieldDefs, baseValues],
  )

  const {
    data: translationData,
    isLoading: loadingTranslation,
    isError: translationError,
    refetch: refetchTranslation,
  } = useQuery<TranslationsResponse | null>({
    queryKey: ['entity-translation', entityType, recordId, scopeVersion, isEmbedded ? openedScopeKey : null],
    enabled: !!entityType && !!recordId,
    queryFn: async () => {
      assertEditorScope()
      const res = await apiCall<TranslationsResponse>(
        `/api/translations/${encodeURIComponent(entityType)}/${encodeURIComponent(recordId)}`,
      )
      if (!res.ok) {
        if (res.response?.status === 404) return null
        throw new Error(t('translations.manager.errors.loadTranslation', 'Failed to load translations'))
      }
      return res.result ?? null
    },
  })

  // Freeze the version and values together while a draft is dirty. Background
  // refetches may observe a newer row before the operator clicks Save.
  const persistedRef = React.useRef<TranslationsResponse | null>(null)
  const draftKey = JSON.stringify([entityType, recordId, scopeVersion])
  const draftKeyRef = React.useRef<string | null>(draftKey)
  React.useEffect(() => () => { draftKeyRef.current = null }, [draftKey])

  React.useEffect(() => {
    if (draftKeyRef.current !== draftKey) {
      draftKeyRef.current = draftKey
      hasUserEditedRef.current = false
      setHasUserEdited(false)
    }
    if (hasUserEditedRef.current) return
    persistedRef.current = translationData ?? null
    const parsed = readTranslationFields(translationData)
    editedTranslationsRef.current = parsed
    setEditedTranslations(parsed)
  }, [draftKey, translationData, hasUserEdited])

  const { runMutation, retryLastMutation } = useGuardedMutation<{
    formId: string
    entityType: string
    recordId: string
    resourceKind: string
    resourceId: string
    data: TranslationsResponse | null
    retryLastMutation: () => Promise<boolean>
  }>({ contextId: TRANSLATION_MUTATION_CONTEXT_ID })

  const retryInEditorScope = async () => {
    if (!hasEditorScopeChanged()) {
      const succeeded = await retryLastMutation()
      if (succeeded || !hasEditorScopeChanged()) return succeeded
    }
    flash(scopeChangedMessage, 'error')
    return false
  }

  const refreshDraftOnConflict = (message: string) => {
    const isCurrentEditor = () => draftKeyRef.current === draftKey && !hasEditorScopeChanged()
    if (!isCurrentEditor()) return
    const original = persistedRef.current
    void refetchTranslation().then((refreshed) => {
      if (!isCurrentEditor() || persistedRef.current !== original) return
      if (refreshed.isError) {
        showEditorConflict(message)
        return
      }
      const current = refreshed.data ?? null
      const next = readTranslationFields(current)
      let dirty = false
      for (const [locale, fields] of Object.entries(editedTranslationsRef.current)) {
        for (const [key, draft] of Object.entries(fields)) {
          const originalValue = original?.translations[locale]?.[key] ?? ''
          if (draft === originalValue || draft.trim() === originalValue) continue
          const serverValue = next[locale]?.[key] ?? ''
          if (draft === serverValue || draft.trim() === serverValue) continue
          const localeFields = next[locale] ??= {}
          localeFields[key] = draft
          dirty = true
        }
      }
      persistedRef.current = current
      editedTranslationsRef.current = next
      hasUserEditedRef.current = dirty
      setEditedTranslations(next)
      setHasUserEdited(dirty)
    })
  }

  const showEditorConflict = (message: string) => {
    showRecordConflict({
      message,
      currentUpdatedAt: null,
      onRefresh: () => refreshDraftOnConflict(message),
    })
  }

  const mutation = useMutation({
    mutationFn: async () => {
      if (!entityType || !recordId) {
        throw new Error(t('translations.manager.errors.selectRecord', 'Select an entity and record before saving'))
      }
      const persisted = persistedRef.current
      const body: Record<string, Record<string, string | null>> = {}
      let removed = false
      let updated = false
      for (const [locale, fields] of Object.entries(editedTranslationsRef.current)) {
        const localeFields: Record<string, string | null> = {}
        for (const [key, val] of Object.entries(fields)) {
          const original = persisted?.translations?.[locale]?.[key]
          if (val === (original ?? '')) {
            if (typeof original === 'string' || original === null) localeFields[key] = original
          } else if (val.trim()) {
            localeFields[key] = val.trim()
            if (val.trim() !== original) updated = true
          } else if (typeof original === 'string' && original.length > 0) {
            removed = true
          }
        }
        if (Object.keys(localeFields).length > 0) body[locale] = localeFields
      }
      if (!removed && !updated) {
        throw new Error(t('translations.manager.errors.nothingToSave', 'Nothing to save — enter a translation first'))
      }
      const deleteRecord = removed && Object.keys(body).length === 0 && !persisted?.hasHiddenFields
      assertEditorScope()
      const submittedDraft = editedTranslationsRef.current
      const isCurrentDraft = () => draftKeyRef.current === draftKey &&
        editedTranslationsRef.current === submittedDraft && !hasEditorScopeChanged()
      return runMutation({
        isCurrent: isCurrentDraft,
        onSuccess: async () => {
          if (entityType === FIELD_DEFINITION_TYPE) {
            void invalidateCustomFieldDefs(queryClient, recordId.slice(0, recordId.lastIndexOf(':')))
          }
          if (!isCurrentDraft()) return
          const refreshed = await refetchTranslation()
          if (!isCurrentDraft()) return
          // The write committed even if this GET failed. A clean editor can
          // adopt the new baseline when the operator retries the failed read.
          if (!refreshed.isError) persistedRef.current = refreshed.data ?? null
          hasUserEditedRef.current = false
          setHasUserEdited(false)
          flash(removed && !updated
            ? t('translations.manager.flash.removed', 'Translations removed')
            : t('translations.manager.flash.saved', 'Translations saved'), 'success')
        },
        operation: async () => {
          const res = await withScopedApiRequestHeaders(
            buildOptimisticLockHeader(persisted?.updatedAt),
            () => {
              assertEditorScope()
              return apiCall(
                `/api/translations/${encodeURIComponent(entityType)}/${encodeURIComponent(recordId)}`,
                {
                  method: deleteRecord ? 'DELETE' : 'PUT',
                  headers: {
                    'content-type': 'application/json',
                    'x-om-translation-editor-version': persisted?.editorVersion ?? 'absent',
                  },
                  ...(deleteRecord ? {} : { body: JSON.stringify(body) }),
                },
              )
            },
          )
          if (!res.ok) {
            await raiseCrudError(res.response, t('translations.manager.errors.save', 'Failed to save translations'))
          }
          return true
        },
        context: {
          formId: TRANSLATION_MUTATION_CONTEXT_ID,
          entityType,
          recordId,
          resourceKind: 'translation',
          resourceId: recordId,
          data: translationData ?? null,
          retryLastMutation: isEmbedded ? retryInEditorScope : retryLastMutation,
        },
        mutationPayload: body,
      })
    },
    onError: (err: unknown) => {
      if (hasEditorScopeChanged()) {
        flash(scopeChangedMessage, 'error')
        return
      }
      const conflictMessage = t(
        'ui.forms.flash.recordModified',
        'This record was modified by someone else. Refresh and try again.',
      )
      if (surfaceRecordConflict(err, t, {
        onRefresh: draftKeyRef.current === draftKey ? () => refreshDraftOnConflict(conflictMessage) : undefined,
      })) return
      const message = err instanceof Error ? err.message : t('translations.manager.errors.save', 'Failed to save translations')
      if (err instanceof Error && 'status' in err && err.status === 409 &&
        'code' in err && err.code === 'translation_editor_conflict') {
        if (draftKeyRef.current === draftKey) showEditorConflict(message)
        return
      }
      flash(message, 'error')
    },
  })

  const saveTranslations = React.useCallback(() => {
    if (saveInFlightRef.current || !hasUserEditedRef.current || !entityType || !recordId || loadingTranslation || translationError) return
    saveInFlightRef.current = true
    mutation.mutate(undefined, {
      onSettled: () => { saveInFlightRef.current = false },
    })
  }, [entityType, recordId, loadingTranslation, translationError, mutation])

  const updateFieldValue = (locale: string, fieldKey: string, value: string) => {
    const next = {
      ...editedTranslationsRef.current,
      [locale]: {
        ...editedTranslationsRef.current[locale],
        [fieldKey]: value,
      },
    }
    const hasChanges = Object.entries(next).some(([lang, fields]) =>
      Object.entries(fields).some(([key, draft]) => {
        const stored = persistedRef.current?.translations?.[lang]?.[key]
        return draft !== (stored ?? '') && draft.trim() !== (stored ?? '')
      }),
    )
    hasUserEditedRef.current = hasChanges
    setHasUserEdited(hasChanges)
    editedTranslationsRef.current = next
    setEditedTranslations(next)
  }

  const getBaseValue = (fieldKey: string): string => resolveBaseValue(baseValues, fieldKey)

  const renderRecordPicker = () => {
    if (isEmbedded) return null

    return (
      <div className="space-y-2">
        <label className="text-xs text-muted-foreground">
          {t('translations.manager.selectRecord', 'Select record')}
        </label>
        <ComboboxInput
          value={selectedRecordId}
          onChange={(next) => {
            setSelection((current) => current.selectedEntityType !== entityType || current.selectedRecordId === next
              ? current
              : { ...current, selectedRecordId: next })
          }}
          placeholder={t('translations.manager.searchRecords', 'Search records...')}
          loadSuggestions={loadRecordSuggestions}
          resolveLabel={resolveRecordLabel}
          allowCustomValues
          disabled={!entityType}
        />
      </div>
    )
  }

  const renderLocaleTabs = () => (
    <Tabs variant="underline" value={activeLocale} onValueChange={setActiveLocale}>
      <TabsList>
        {locales.map((locale) => (
          <TabsTrigger key={locale} value={locale}>
            {locale.toUpperCase()}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  )

  const renderFieldTable = () => {
    if (!entityType || !recordId) {
      return (
        <div className="rounded border bg-background/80 p-4 text-sm text-muted-foreground">
          {t('translations.manager.selectFirst', 'Select an entity and record to manage translations.')}
        </div>
      )
    }
    if (loadingTranslation || loadingFieldDefs) {
      return (
        <LoadingMessage
          label={t('translations.manager.loadingTranslations', 'Loading translations...')}
          className="border-0 bg-transparent p-4"
        />
      )
    }
    if (translationError) {
      if (hasEditorScopeChanged()) return <ErrorMessage label={scopeChangedMessage} />
      return (
        <ErrorMessage
          label={t('translations.manager.errors.loadTranslation', 'Failed to load translations')}
          action={(
            <Button type="button" variant="outline" size="sm" onClick={() => void refetchTranslation()}>
              {t('translations.manager.actions.retry', 'Retry')}
            </Button>
          )}
        />
      )
    }
    if (!fieldList.length) {
      return (
        <div className="rounded border bg-background/80 p-4 text-sm text-muted-foreground">
          {t('translations.manager.noFields', 'No translatable fields found for this entity type.')}
        </div>
      )
    }

    const localeTranslations = editedTranslations[activeLocale] ?? {}
    const activeLocaleLabel = activeLocale.toUpperCase()
    const translationLabel = `${t('translations.manager.fields.translation', 'Translation')} (${activeLocaleLabel})`

    return (
      <div className="min-w-0">
        <table className="block w-full table-fixed text-sm sm:table">
          <thead className="sr-only sm:not-sr-only sm:table-header-group">
            <tr className="text-xs uppercase tracking-wide text-muted-foreground">
              <th className="w-1/4 px-3 py-2 text-left">
                {t('translations.manager.fields.field', 'Field')}
              </th>
              {!compact && (
                <th className="px-3 py-2 text-left">
                  {t('translations.manager.fields.baseValue', 'Base value')}
                </th>
              )}
              <th className="w-1/2 px-3 py-2 text-left">
                {translationLabel}
              </th>
            </tr>
          </thead>
          <tbody className="block sm:table-row-group">
            {fieldList.map((field) => {
              const baseVal = field.baseValue ?? getBaseValue(field.key)
              const translatedVal = localeTranslations[field.key] ?? ''
              const isPropertyTranslation = entityType === FIELD_DEFINITION_TYPE || entityType === 'dictionaries:dictionary_entry'
              const fieldLabel = isPropertyTranslation && field.key === 'label'
                ? t('translations.manager.fields.label', 'Label')
                : isPropertyTranslation && field.key === 'description'
                  ? t('translations.manager.fields.description', 'Description')
                  : field.label
              const inputLabel = t(
                'translations.manager.fields.translationInputLabel',
                '{{field}} translation ({{locale}})',
                { field: fieldLabel, locale: activeLocaleLabel },
              )

              return (
                <tr key={field.key} className="block border-t py-2 sm:table-row sm:py-0">
                  <td className="block break-words px-3 py-1 text-xs font-medium text-muted-foreground sm:table-cell sm:py-2 sm:align-top">
                    {fieldLabel}
                  </td>
                  {!compact && (
                    <td className="block break-words px-3 py-1 text-xs text-muted-foreground sm:table-cell sm:py-2 sm:align-top">
                      {baseVal ? (
                        <span className="line-clamp-3">{baseVal}</span>
                      ) : (
                        <span className="text-muted-foreground/50">-</span>
                      )}
                    </td>
                  )}
                  <td className="block px-3 py-1 sm:table-cell sm:py-2 sm:align-top">
                    {field.multiline ? (
                      <Textarea
                        aria-label={inputLabel}
                        rows={3}
                        disabled={mutation.isPending}
                        value={translatedVal}
                        onChange={(e) => updateFieldValue(activeLocale, field.key, e.target.value)}
                        placeholder={baseVal || field.label}
                      />
                    ) : (
                      <Input
                        aria-label={inputLabel}
                        disabled={mutation.isPending}
                        value={translatedVal}
                        onChange={(e) => updateFieldValue(activeLocale, field.key, e.target.value)}
                        placeholder={baseVal || field.label}
                      />
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    )
  }

  React.useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault()
        saveTranslations()
      }
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [saveTranslations])

  if (compact) {
    return (
      <div className="space-y-3">
        {renderLocaleTabs()}
        {renderFieldTable()}
        <div className="flex justify-end">
          <Button
            type="button"
            size="sm"
            onClick={saveTranslations}
            disabled={!hasUserEdited || mutation.isPending || loadingTranslation || translationError || !entityType || !recordId}
            data-testid="translations-save"
          >
            <Save className="mr-2 h-3 w-3" />
            {mutation.isPending
              ? t('translations.manager.actions.saving', 'Saving...')
              : t('translations.manager.actions.save', 'Save translations')}
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 rounded-lg border bg-card p-4 shadow-sm">
        <div className="space-y-2">
          <h2 className="text-xl font-semibold">{t('translations.manager.title', 'Translations')}</h2>
          <p className="text-sm text-muted-foreground">
            {t('translations.manager.description', 'Manage translations for entity records across supported locales.')}
          </p>
        </div>

        {!isEmbedded && (
          <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
            <div className="flex-1 space-y-3">
              <div>
                <label className="text-xs text-muted-foreground">
                  {t('translations.manager.selectEntity', 'Choose entity')}
                </label>
                <div className="mt-1">
                  <ComboboxInput
                    value={selectedEntityType}
                    onChange={(next) => {
                      setSelection((current) => current.selectedEntityType === next
                        ? current
                        : { selectedEntityType: next, selectedRecordId: '' })
                    }}
                    placeholder={t('translations.manager.placeholder', 'Select an entity')}
                    suggestions={entitySuggestions}
                    resolveLabel={resolveEntityLabel}
                    disabled={loadingEntities || !!entitiesError}
                  />
                </div>
                {entitiesError && (
                  <p className="mt-1 text-xs text-destructive">
                    {t('translations.manager.errors.loadEntities', 'Failed to load entities')}
                  </p>
                )}
              </div>
              {renderRecordPicker()}
            </div>
          </div>
        )}

        <div className="rounded-lg border bg-background/80 p-4">
          {renderLocaleTabs()}
          <div className="mt-3">
            {renderFieldTable()}
          </div>
        </div>

        <div className="flex justify-end">
          <Button
            type="button"
            onClick={saveTranslations}
            disabled={!hasUserEdited || mutation.isPending || loadingTranslation || translationError || loadingEntities || !!entitiesError || !entityType || !recordId}
            data-testid="translations-save"
          >
            <Save className="mr-2 h-4 w-4" />
            {mutation.isPending
              ? t('translations.manager.actions.saving', 'Saving...')
              : t('translations.manager.actions.save', 'Save translations')}
          </Button>
        </div>
      </div>
    </div>
  )
}

export function LocaleManager() {
  const t = useT()
  const queryClient = useQueryClient()
  const { data: localeData, isLoading } = useTranslationLocales()
  const locales = React.useMemo(() => localeData?.locales ?? [], [localeData])
  const servable = React.useMemo(() => localeData?.servable ?? [], [localeData])
  const [newLocale, setNewLocale] = React.useState('')

  const { runMutation, retryLastMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    retryLastMutation: () => Promise<boolean>
  }>({ contextId: SUPPORTED_LOCALES_MUTATION_CONTEXT_ID })

  const mutation = useMutation({
    mutationFn: async (updatedLocales: string[]) => {
      // optimistic-lock-exempt: single-row tenant supported-locales settings list — no per-record version / concurrent record edit
      return runMutation({
        operation: async () => {
          const res = await apiCall<{ locales: string[] }>('/api/translations/locales', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ locales: updatedLocales }),
          })
          if (!res.ok) throw new Error('Failed to save locales')
          return res.result?.locales ?? updatedLocales
        },
        context: {
          formId: SUPPORTED_LOCALES_MUTATION_CONTEXT_ID,
          resourceKind: 'translation-locales',
          retryLastMutation,
        },
        mutationPayload: { locales: updatedLocales },
      })
    },
    onSuccess: (result) => {
      // The PUT response carries the stored selection only, so `servable` has to
      // come from the cached entry. With no entry to read, defaulting it to `[]`
      // would mark every chip "Content only" — including the shipped locales —
      // which is the one answer that is definitely wrong. Refetch instead.
      const previous = queryClient.getQueryData<TranslationLocales>(['translation-locales'])
      if (previous) {
        queryClient.setQueryData<TranslationLocales>(['translation-locales'], { ...previous, locales: result })
      } else {
        void queryClient.invalidateQueries({ queryKey: ['translation-locales'] })
      }
      flash(t('translations.locales.flash.saved', 'Locales updated'), 'success')
    },
    onError: () => {
      flash(t('translations.locales.flash.error', 'Failed to update locales'), 'error')
    },
  })

  // A locale the app has no dictionary for can be translated into, but the admin
  // UI can never be shown in it — `resolveSupportedLocalesForRequest` intersects
  // the selection with what the app serves. Saying so at the point of action is
  // what keeps the successful-looking add honest.
  const contentOnlyLabel = t('translations.locales.contentOnly', 'Content only')
  const isServable = React.useCallback(
    (code: string) => servable.includes(code.toLowerCase()),
    [servable],
  )

  const availableLocales = React.useMemo(
    () => ISO_639_1.filter((entry) => !locales.includes(entry.code)).map((entry) => ({
      value: entry.code,
      label: isServable(entry.code)
        ? `${entry.code.toUpperCase()} — ${entry.label}`
        : `${entry.code.toUpperCase()} — ${entry.label} (${contentOnlyLabel})`,
    })),
    [locales, isServable, contentOnlyLabel],
  )

  // `resolveSupportedLocalesForRequest` keeps `defaultLocale` in the served set
  // whatever the stored selection says, so a tenant whose saved list omits it
  // still gets it in the language switcher. Rendering the raw selection here
  // would leave this screen and the switcher disagreeing about what is served.
  const chips = React.useMemo(
    () => (locales.includes(defaultLocale) ? locales : [defaultLocale, ...locales]),
    [locales],
  )

  const addLocale = () => {
    const code = newLocale.toLowerCase().trim()
    if (!code || !isValidIso639(code) || locales.includes(code)) return
    mutation.mutate([...locales, code])
    setNewLocale('')
  }

  const removeLocale = (locale: string) => {
    if (locales.length <= 1) return
    // The default locale stays servable whatever the selection says
    // (`resolveSupportedLocalesForRequest` re-adds it), so letting it be removed
    // here would leave the chip list claiming something untrue.
    if (locale === defaultLocale) return
    mutation.mutate(locales.filter((l) => l !== locale))
  }

  if (isLoading) {
    return <LoadingMessage label={t('translations.locales.loading', 'Loading locales...')} className="border-0 bg-transparent p-4" />
  }

  return (
    <div className="flex flex-col gap-3 rounded-lg border bg-card p-4 shadow-sm">
      <div className="space-y-1">
        <h3 className="text-lg font-semibold">{t('translations.locales.title', 'Supported locales')}</h3>
        <p className="text-sm text-muted-foreground">
          {t('translations.locales.description', 'Which languages content can be translated into. A language the application ships an interface for is also offered in the admin language switcher; the rest are available for content only.')}
        </p>
      </div>

      <div className="flex flex-wrap gap-2">
        {chips.map((locale) => {
          const localeLabel = getIso639Label(locale) ?? locale.toUpperCase()
          const isDefault = locale === defaultLocale
          const isStored = locales.includes(locale)
          const removeLabel = t('translations.locales.remove', 'Remove {{locale}}', { locale: localeLabel })
          const defaultLabel = t(
            'translations.locales.alwaysServed',
            '{{locale}} is the default language and is always served, so it cannot be removed.',
            { locale: localeLabel },
          )
          return (
            <span
              key={locale}
              className="inline-flex items-center gap-1.5 rounded-full border bg-muted/50 px-3 py-1 text-sm font-medium"
              title={isStored ? (getIso639Label(locale) ?? locale) : defaultLabel}
            >
              {locale.toUpperCase()}{getIso639Label(locale) ? ` — ${getIso639Label(locale)}` : ''}
              {!isServable(locale) && (
                <Badge variant="outline" size="sm" title={t('translations.locales.contentOnlyHint', 'The application ships no interface for this language, so it is available for content translations only.')}>
                  {contentOnlyLabel}
                </Badge>
              )}
              {isStored && locales.length > 1 && (
                <IconButton
                  variant="ghost"
                  size="xs"
                  fullRadius
                  aria-label={isDefault ? defaultLabel : removeLabel}
                  title={isDefault ? defaultLabel : removeLabel}
                  onClick={() => removeLocale(locale)}
                  disabled={mutation.isPending || isDefault}
                >
                  <X className="h-3 w-3" />
                </IconButton>
              )}
            </span>
          )
        })}
      </div>

      <div className="flex gap-2 items-center">
        <div className="max-w-[240px] flex-1">
          <ComboboxInput
            value={newLocale}
            onChange={setNewLocale}
            placeholder={t('translations.locales.addPlaceholder', 'e.g. fr, it, ja...')}
            suggestions={availableLocales}
            resolveLabel={(value) => {
              const label = getIso639Label(value)
              const base = label ? `${value.toUpperCase()} — ${label}` : value.toUpperCase()
              return isServable(value) ? base : `${base} (${contentOnlyLabel})`
            }}
          />
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={addLocale}
          disabled={mutation.isPending || !newLocale.trim() || !isValidIso639(newLocale) || locales.includes(newLocale.toLowerCase().trim())}
        >
          <Plus className="mr-1 h-3 w-3" />
          {t('translations.locales.add', 'Add')}
        </Button>
      </div>
    </div>
  )
}
