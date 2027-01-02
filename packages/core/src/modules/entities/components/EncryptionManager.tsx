"use client"

import * as React from 'react'
import { useQuery, useMutation } from '@tanstack/react-query'
import { Button } from '@open-mercato/ui/primitives/button'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCall, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { raiseCrudError } from '@open-mercato/ui/backend/utils/serverErrors'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useInFlightGuard } from '@open-mercato/ui/hooks/useInFlightGuard'
import { useCustomFieldDefs, type CustomFieldDefDto } from '@open-mercato/ui/backend/utils/customFieldDefs'
import { Plus, Save, Trash2 } from 'lucide-react'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE } from '@open-mercato/shared/lib/auth/organizationScope'

type EntityOption = { entityId: string; label?: string; source?: string }
type FieldOption = { value: string; label: string }

type EncryptionFieldRow = {
  id: string
  field: string
  hashField?: string | null
}

type EncryptionMapResponse = {
  entityId: string
  fields?: Array<{ field: string; hashField?: string | null }>
  isActive?: boolean
  mandatoryFields?: string[]
  locked?: boolean
  updatedAt?: string | null
}

type CanonicalOption = { value: string; label?: string }

const EMPTY_FIELD_DEFS: CustomFieldDefDto[] = []
const EMPTY_ENTITY_FIELDS_BY_ID: Record<string, string[]> = {}

export type EncryptionManagerProps = {
  entityFieldsById?: Record<string, string[]>
}

function normalizeToken(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-z0-9]/gi, '')
    .toLowerCase()
}

function canonicalizeFieldName(raw: string, options: CanonicalOption[]): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (!trimmed) return ''
  const normalized = normalizeToken(trimmed)
  for (const option of options) {
    const optionValue = typeof option.value === 'string' ? option.value.trim() : ''
    if (optionValue && normalizeToken(optionValue) === normalized) return optionValue
    if (option.label && normalizeToken(option.label) === normalized) return optionValue
  }
  return trimmed
}

function normalizeFieldRows(raw: EncryptionMapResponse | undefined, options: CanonicalOption[]): EncryptionFieldRow[] {
  const rows = Array.isArray(raw?.fields) ? raw!.fields : []
  return rows.map((entry, idx) => ({
    id: `${entry.field}-${idx}`,
    field: canonicalizeFieldName(entry.field, options),
    hashField: entry.hashField ? canonicalizeFieldName(entry.hashField, options) : null,
  }))
}

function areFieldRowsEqual(a: EncryptionFieldRow[], b: EncryptionFieldRow[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  return a.every((row, idx) => {
    const other = b[idx]
    return !!other && row.id === other.id && row.field === other.field && (row.hashField ?? null) === (other.hashField ?? null)
  })
}

function buildRowId(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID()
  return `row-${Math.random().toString(36).slice(2)}`
}

export function EncryptionManager({ entityFieldsById = EMPTY_ENTITY_FIELDS_BY_ID }: EncryptionManagerProps = {}) {
  const t = useT()
  const scopeVersion = useOrganizationScopeVersion()
  const [selectedEntityId, setSelectedEntityId] = React.useState('')
  const [fields, setFields] = React.useState<EncryptionFieldRow[]>([])
  const [isActive, setIsActive] = React.useState(true)
  const [hasUserEdited, setHasUserEdited] = React.useState(false)
  const baseFieldOptions = React.useMemo<FieldOption[]>(() => {
    if (!selectedEntityId) return []
    const rawFields = Object.prototype.hasOwnProperty.call(entityFieldsById, selectedEntityId)
      ? entityFieldsById[selectedEntityId]
      : undefined
    if (!rawFields?.length) return []

    const options: FieldOption[] = []
    for (const raw of rawFields) {
      if (typeof raw !== 'string' || !raw.trim()) continue
      const value = raw.trim()
      if (options.some((opt) => opt.value === value)) continue
      const label = value
        .split('_')
        .map((segment) => (segment ? `${segment[0].toUpperCase()}${segment.slice(1)}` : ''))
        .join(' ')
        .trim() || value
      options.push({ value, label })
    }
    return options
  }, [entityFieldsById, selectedEntityId])
  const { data: rawFieldDefs, isLoading: loadingFieldDefs } = useCustomFieldDefs(selectedEntityId ? [selectedEntityId] : [], {
    enabled: !!selectedEntityId,
  })
  const fieldDefs = rawFieldDefs ?? EMPTY_FIELD_DEFS
  const canonicalOptions = React.useMemo<CanonicalOption[]>(() => {
    const options: CanonicalOption[] = []
    for (const option of baseFieldOptions) {
      if (!option.value) continue
      if (options.some((opt) => opt.value === option.value)) continue
      options.push(option)
    }
    for (const def of fieldDefs) {
      const key = typeof def.key === 'string' ? def.key.trim() : ''
      if (!key || options.some((opt) => opt.value === key)) continue
      const label = typeof def.label === 'string' ? def.label : undefined
      options.push({ value: key, label })
    }
    return options
  }, [baseFieldOptions, fieldDefs])
  const fieldOptions = React.useMemo(() => {
    const entries = new Map<string, string>()
    for (const option of baseFieldOptions) {
      if (!option.value || entries.has(option.value)) continue
      entries.set(option.value, option.label || option.value)
    }
    for (const def of fieldDefs) {
      const key = typeof def.key === 'string' ? def.key.trim() : ''
      if (!key || entries.has(key)) continue
      const label = typeof def.label === 'string' && def.label.trim().length ? def.label : key
      entries.set(key, label)
    }
    for (const row of fields) {
      const main = row.field?.trim()
      if (main && !entries.has(main)) entries.set(main, main)
      const hash = row.hashField?.trim()
      if (hash && !entries.has(hash)) entries.set(hash, hash)
    }
    return Array.from(entries.entries()).map(([value, label]) => ({ value, label }))
  }, [baseFieldOptions, fieldDefs, fields])

  const { data: entities, isLoading: loadingEntities, error: entitiesError } = useQuery<{ items: EntityOption[] }>({
    queryKey: ['entities-list', scopeVersion],
    queryFn: async () =>
      readApiResultOrThrow('/api/entities/entities', undefined, {
        errorMessage: t('entities.encryption.errors.loadEntities', 'Failed to load entities'),
      }),
  })

  React.useEffect(() => {
    if (!selectedEntityId && entities?.items?.length) {
      const first = entities.items[0]
      setSelectedEntityId(first.entityId)
    }
  }, [entities, selectedEntityId])

  const {
    data: map,
    isLoading: loadingMap,
    isError: mapError,
    refetch: refetchMap,
  } = useQuery<EncryptionMapResponse>({
    queryKey: ['encryption-map', selectedEntityId, scopeVersion],
    enabled: !!selectedEntityId,
    queryFn: async () =>
      readApiResultOrThrow(`/api/entities/encryption?entityId=${encodeURIComponent(selectedEntityId)}`, undefined, {
        errorMessage: t('entities.encryption.errors.loadMap', 'Failed to load encryption map'),
      }),
  })

  const mapSignature = React.useMemo(() => JSON.stringify(map ?? null), [map])
  const lastMapSignatureRef = React.useRef<string | null>(null)

  React.useEffect(() => {
    const signature = mapSignature
    const isSameMap = signature === lastMapSignatureRef.current
    if (isSameMap && hasUserEdited) return
    if (!map) {
      setFields((prev) => (prev.length ? [] : prev))
      setIsActive((prev) => (prev === true ? prev : true))
      setHasUserEdited(false)
      lastMapSignatureRef.current = signature
      return
    }
    const nextFields = normalizeFieldRows(map, canonicalOptions)
    setFields((prev) => (areFieldRowsEqual(prev, nextFields) ? prev : nextFields))
    const nextIsActive = map?.isActive !== false
    setIsActive((prev) => (prev === nextIsActive ? prev : nextIsActive))
    setHasUserEdited(false)
    lastMapSignatureRef.current = signature
  }, [mapSignature, map, canonicalOptions, hasUserEdited])

  const { runMutation } = useGuardedMutation({ contextId: 'entities.encryption-map' })

  const mutation = useMutation({
    mutationFn: async () => {
      const trimmed = fields
        .map((row) => ({
          field: canonicalizeFieldName(row.field, canonicalOptions).trim(),
          hashField: row.hashField ? canonicalizeFieldName(row.hashField, canonicalOptions).trim() : '',
        }))
        .filter((row) => row.field.length > 0)
        .map((row) => ({
          field: row.field,
          hashField: row.hashField ? row.hashField : null,
        }))
      if (!selectedEntityId) {
        throw new Error(t('entities.encryption.errors.selectEntity', 'Select an entity before saving'))
      }
      if (!trimmed.length) {
        throw new Error(t('entities.encryption.errors.noFields', 'Add at least one field to encrypt'))
      }
      const payload = { entityId: selectedEntityId, fields: trimmed, isActive: isMapLocked ? true : isActive }
      // Route the write through the guarded mutation helper so global injection
      // modules (mutation guard, record-lock conflict handling) can run, and send
      // the loaded map's version so a stale tab cannot silently overwrite a newer
      // encryption configuration (the server rejects mismatches with a 409).
      return runMutation({
        operation: async () => {
          const res = await withScopedApiRequestHeaders(
            buildOptimisticLockHeader(map?.updatedAt ?? null),
            () => apiCall('/api/entities/encryption', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload),
            }),
          )
          if (!res.ok) {
            await raiseCrudError(res.response, t('entities.encryption.errors.save', 'Failed to save encryption map'))
          }
          return true
        },
        context: {},
        mutationPayload: payload,
      })
    },
    onSuccess: async () => {
      flash(t('entities.encryption.flash.saved', 'Encryption map saved'), 'success')
      await refetchMap()
    },
    onError: (err: unknown) => {
      if (surfaceRecordConflict(err, t, { onRefresh: () => { void refetchMap() } })) return
      if (typeof err === 'object' && err !== null && 'code' in err && err.code === ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE) {
        flash(t('entities.encryption.errors.organizationRequired'), 'error')
        return
      }
      const message = err instanceof Error && err.message
        ? err.message
        : t('entities.encryption.errors.save', 'Failed to save encryption map')
      flash(message, 'error')
    },
  })

  const saveGuard = useInFlightGuard()
  const handleSave = () => {
    void saveGuard.run(() => mutation.mutateAsync()).catch(() => undefined)
  }

  const mandatoryFieldSet = React.useMemo(() => {
    const raw = Array.isArray(map?.mandatoryFields) ? map.mandatoryFields : []
    return new Set(raw.map((field) => normalizeToken(field)))
  }, [map?.mandatoryFields])
  const isMapLocked = Boolean(map?.locked) || mandatoryFieldSet.size > 0
  const isMandatoryField = React.useCallback(
    (field: string) => mandatoryFieldSet.has(normalizeToken(field)),
    [mandatoryFieldSet],
  )

  const addField = () => {
    setHasUserEdited(true)
    setFields((prev) => [...prev, { id: buildRowId(), field: '', hashField: null }])
  }

  const updateField = (id: string, patch: Partial<EncryptionFieldRow>) => {
    setHasUserEdited(true)
    setFields((prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)))
  }

  const removeField = (id: string) => {
    setHasUserEdited(true)
    setFields((prev) => prev.filter((row) => row.id !== id || isMandatoryField(row.field)))
  }

  const renderFields = () => {
    if (loadingMap || loadingFieldDefs) {
      return (
        <LoadingMessage
          label={t('entities.encryption.loading', 'Loading encryption map…')}
          className="border-0 bg-transparent p-4"
        />
      )
    }
    if (mapError) {
      return (
        <ErrorMessage
          label={t('entities.encryption.errors.loadMap', 'Failed to load encryption map')}
          action={(
            <Button type="button" variant="outline" size="sm" onClick={() => void refetchMap()}>
              {t('entities.encryption.actions.retry', 'Retry')}
            </Button>
          )}
        />
      )
    }
    if (!fields.length) {
      return (
        <div className="rounded border bg-background/80 p-4 text-sm text-muted-foreground">
          {t('entities.encryption.empty', 'No fields are encrypted yet. Add the first one below.')}
        </div>
      )
    }
    const withFallbackOption = (value?: string | null) => {
      if (value && !fieldOptions.some((opt) => opt.value === value)) {
        return [...fieldOptions, { value, label: value }]
      }
      return fieldOptions
    }
    return (
      <div className="overflow-x-auto">
        <table className="w-full min-w-[720px] text-sm">
          <thead>
            <tr className="text-xs uppercase tracking-wide text-muted-foreground">
              <th className="px-3 py-2 text-left">
                {t('entities.encryption.fields.field', 'Field name')}
              </th>
              <th className="px-3 py-2 text-left">
                {t('entities.encryption.fields.hash', 'Hash field (optional)')}
              </th>
              <th className="px-3 py-2 text-right">
                {t('entities.encryption.fields.actions', 'Actions')}
              </th>
            </tr>
          </thead>
          <tbody>
            {fields.map((row) => {
              const fieldOpts = withFallbackOption(row.field)
              const hashOpts = withFallbackOption(row.hashField)
              const lockedRow = isMandatoryField(row.field)
              return (
                <tr key={row.id} className="border-t">
                  <td className="px-3 py-2 align-top">
                    <Select
                      value={row.field || undefined}
                      onValueChange={(value) => updateField(row.id, { field: value ?? '' })}
                      disabled={lockedRow}
                    >
                      <SelectTrigger>
                        <SelectValue placeholder={t('entities.encryption.fields.selectField', 'Select field')} />
                      </SelectTrigger>
                      <SelectContent>
                        {fieldOpts.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {lockedRow ? (
                      <p className="mt-1 text-overline text-muted-foreground">
                        {t('entities.encryption.fields.mandatoryHint', 'Required by module security policy and cannot be removed.')}
                      </p>
                    ) : null}
                  </td>
                  <td className="px-3 py-2 align-top">
                    <Select
                      value={row.hashField || undefined}
                      onValueChange={(value) => updateField(row.id, { hashField: value || null })}
                      disabled={lockedRow && Boolean(row.hashField)}
                    >
                      <SelectTrigger>
                        <SelectValue placeholder={t('entities.encryption.fields.selectHash', 'Select hash field (optional)')} />
                      </SelectTrigger>
                      <SelectContent>
                        {hashOpts.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <p className="mt-1 text-overline text-muted-foreground">
                      {t('entities.encryption.fields.hashHint', 'Use when lookups must stay deterministic (e.g., login by email).')}
                    </p>
                  </td>
                  <td className="px-3 py-2 align-top text-right">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-9 w-9 px-0"
                      aria-label={t('entities.encryption.actions.remove', 'Remove')}
                      disabled={lockedRow}
                      onClick={() => removeField(row.id)}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 rounded-lg border bg-card p-4 shadow-sm">
        <div className="space-y-2">
          <h2 className="text-xl font-semibold">{t('entities.encryption.title', 'Encryption')}</h2>
          <p className="text-sm text-muted-foreground">
            {t('entities.encryption.description', 'Manage which entity fields are encrypted with tenant keys and optional hash columns.')}
          </p>
        </div>
        <div className="flex flex-col gap-4 sm:flex-row sm:items-end">
          <div className="flex-1 space-y-3">
            <div>
              <label className="text-xs text-muted-foreground">
                {t('entities.encryption.selectEntity', 'Choose entity')}
              </label>
              <Select
                value={selectedEntityId || undefined}
                onValueChange={(value) => setSelectedEntityId(value ?? '')}
                disabled={loadingEntities || !!entitiesError}
              >
                <SelectTrigger className="mt-1">
                  <SelectValue placeholder={t('entities.encryption.placeholder', 'Select an entity')} />
                </SelectTrigger>
                <SelectContent>
                  {(entities?.items || []).map((item) => (
                    <SelectItem key={item.entityId} value={item.entityId}>
                      {item.label || item.entityId} {item.source === 'custom' ? `(${t('entities.encryption.source.custom', 'custom')})` : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {entitiesError ? (
                <p className="mt-1 text-xs text-status-error-text">
                  {t('entities.encryption.errors.loadEntities', 'Failed to load entities')}
                </p>
              ) : (
                <p className="mt-1 text-xs text-muted-foreground">
                  {t('entities.encryption.entityHint', 'Maps apply per tenant/organization. Use field names from your entities.')}
                </p>
              )}
            </div>
            <div className="inline-flex items-center gap-2 text-sm">
              <Checkbox
                id="entities-encryption-active"
                checked={isMapLocked ? true : isActive}
                disabled={isMapLocked}
                onCheckedChange={(checked) => {
                  if (!isMapLocked) setIsActive(checked === true)
                }}
              />
              <label htmlFor="entities-encryption-active">
                {t('entities.encryption.active', 'Encryption enabled for this entity')}
              </label>
            </div>
            {isMapLocked ? (
              <p className="text-xs text-muted-foreground">
                {t('entities.encryption.lockedHint', 'Module-declared encryption is required for this entity and cannot be turned off.')}
              </p>
            ) : null}
          </div>
        </div>
        <div className="rounded-lg border bg-background/80 p-4">
          <div className="mb-3 flex items-center justify-between">
            <div>
              <h3 className="text-sm font-medium">{t('entities.encryption.fields.title', 'Encrypted fields')}</h3>
              <p className="text-xs text-muted-foreground">
                {t('entities.encryption.fields.subtitle', 'List the attributes that should be encrypted with the tenant key.')}
              </p>
            </div>
            <Button type="button" variant="outline" size="sm" onClick={addField}>
              <Plus className="mr-2 h-4 w-4" />
              {t('entities.encryption.actions.add', 'Add field')}
            </Button>
          </div>
          {renderFields()}
        </div>
        <div className="flex justify-end">
          <Button
            type="button"
            onClick={handleSave}
            disabled={mutation.isPending || loadingEntities || !!entitiesError || !selectedEntityId}
          >
            <Save className="mr-2 h-4 w-4" />
            {mutation.isPending
              ? t('entities.encryption.actions.saving', 'Saving…')
              : t('entities.encryption.actions.save', 'Save encryption map')}
          </Button>
        </div>
      </div>
    </div>
  )
}
