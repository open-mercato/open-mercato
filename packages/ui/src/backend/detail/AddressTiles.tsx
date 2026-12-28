"use client"

import * as React from 'react'
import { useEffectiveDetailReadOnly } from './DetailReadOnly'
import { Loader2, Pencil, Plus, Trash2, X } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { TabEmptyState } from '@open-mercato/ui/backend/detail'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { normalizeCoordinateInput, validateCoordinateInput } from '@open-mercato/shared/lib/location/coordinates'
import { AddressView, type AddressFormatStrategy } from './addressFormat'
import AddressEditor, { type AddressTypeOption, type AddressTypesAdapter } from './AddressEditor'
import { AddressCustomFieldEditor, useAddressCustomValueDraft, type AddressTileCustomFields } from './AddressCustomFields'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@open-mercato/ui/primitives/dialog'

export type Translator = (
  key: string,
  fallback?: string,
  params?: Record<string, string | number>,
) => string

export type AddressInput = {
  name?: string | null
  recipientName?: string | null
  phone?: string | null
  purpose?: string | null
  companyName?: string | null
  addressLine1: string
  addressLine2?: string | null
  buildingNumber?: string | null
  flatNumber?: string | null
  city?: string | null
  region?: string | null
  postalCode?: string | null
  country?: string | null
  latitude?: number | null
  longitude?: number | null
  isPrimary?: boolean
  customValues?: Record<string, unknown>
}

export type AddressValue = AddressInput & {
  id: string
  purpose?: string | null
  companyName?: string | null
  latitude?: number | null
  longitude?: number | null
}

type AddressTilesProps<C = unknown> = {
  addresses: AddressValue[]
  onCreate: (payload: AddressInput) => Promise<void> | void
  onUpdate?: (id: string, payload: AddressInput) => Promise<void> | void
  onDelete?: (id: string) => Promise<void> | void
  t: Translator
  emptyLabel: string
  isSubmitting?: boolean
  readOnly?: boolean
  gridClassName?: string
  hideAddButton?: boolean
  onAddActionChange?: (action: { openCreateForm: () => void; addDisabled: boolean } | null) => void
  emptyStateTitle?: string
  emptyStateActionLabel?: string
  labelPrefix?: string
  showCoordinateFields?: boolean
  showRecipientNameField?: boolean
  showPhoneField?: boolean
  addressTypesAdapter?: AddressTypesAdapter<C>
  addressTypesContext?: C
  loadFormat?: (context?: C) => Promise<AddressFormatStrategy>
  formatContext?: C
  customFields?: AddressTileCustomFields
}

type DraftAddressState = {
  name: string
  recipientName: string
  phone: string
  purpose: string
  companyName: string
  addressLine1: string
  addressLine2: string
  buildingNumber: string
  flatNumber: string
  city: string
  region: string
  postalCode: string
  country: string
  latitude: string
  longitude: string
  isPrimary: boolean
}

type DraftFieldKey = keyof DraftAddressState

type AddressValidationDetail = {
  path?: Array<string | number>
  code?: string
  message?: string
  minimum?: number
  maximum?: number
  type?: string
}

const defaultDraft: DraftAddressState = {
  name: '',
  recipientName: '',
  phone: '',
  purpose: '',
  companyName: '',
  addressLine1: '',
  addressLine2: '',
  buildingNumber: '',
  flatNumber: '',
  city: '',
  region: '',
  postalCode: '',
  country: '',
  latitude: '',
  longitude: '',
  isPrimary: false,
}

const serverFieldMap: Record<string, DraftFieldKey> = {
  name: 'name',
  recipientName: 'recipientName',
  phone: 'phone',
  purpose: 'purpose',
  companyName: 'companyName',
  addressLine1: 'addressLine1',
  addressLine2: 'addressLine2',
  buildingNumber: 'buildingNumber',
  flatNumber: 'flatNumber',
  city: 'city',
  region: 'region',
  postalCode: 'postalCode',
  country: 'country',
  latitude: 'latitude',
  longitude: 'longitude',
  isPrimary: 'isPrimary',
}

function normalizeOptional(value: string): string | undefined {
  const trimmed = value.trim()
  return trimmed.length ? trimmed : undefined
}

function extractValidationDetails(error: unknown): AddressValidationDetail[] {
  if (!error || typeof error !== 'object') return []
  const candidate = (error as { details?: unknown }).details
  if (!Array.isArray(candidate)) return []
  return candidate
    .map((entry) => (entry && typeof entry === 'object' ? (entry as AddressValidationDetail) : null))
    .filter((entry): entry is AddressValidationDetail => entry !== null)
}

function resolveFieldMessage(detail: AddressValidationDetail, fieldLabel: string, t: Translator, prefix: string): string {
  const label = (suffix: string, fallback: string) => t(`${prefix}.${suffix}`, fallback)
  switch (detail.code) {
    case 'invalid_type':
      return label('validation.invalid', 'Invalid value for {{field}}').replace('{{field}}', fieldLabel)
    case 'too_small':
      if (detail.minimum === 1 && detail.type === 'string') {
        return label('validation.required', '{{field}} is required').replace('{{field}}', fieldLabel)
      }
      return label('validation.generic', 'Invalid value for {{field}}').replace('{{field}}', fieldLabel)
    case 'too_big':
      if (typeof detail.maximum === 'number') {
        return label('validation.tooLong', '{{field}} is too long').replace('{{field}}', fieldLabel)
          .replace('{{max}}', `${detail.maximum}`)
      }
      return label('validation.generic', 'Invalid value for {{field}}').replace('{{field}}', fieldLabel)
    default:
      return label('validation.generic', 'Invalid value for {{field}}').replace('{{field}}', fieldLabel)
  }
}

export function AddressTiles<C = unknown>({
  addresses,
  onCreate,
  onUpdate,
  onDelete,
  t,
  emptyLabel,
  isSubmitting = false,
  readOnly: readOnlyProp = false,
  gridClassName = 'grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-2 sm:gap-4',
  hideAddButton = false,
  onAddActionChange,
  emptyStateTitle,
  emptyStateActionLabel,
  labelPrefix = 'customers.people.detail.addresses',
  showCoordinateFields = false,
  showRecipientNameField = false,
  showPhoneField = false,
  addressTypesAdapter,
  addressTypesContext,
  loadFormat,
  formatContext,
  customFields,
}: AddressTilesProps<C>) {
  const readOnly = useEffectiveDetailReadOnly(readOnlyProp)
  const scopeVersion = useOrganizationScopeVersion()
  const [isFormOpen, setIsFormOpen] = React.useState(false)
  const [editingId, setEditingId] = React.useState<string | null>(null)
  const [draft, setDraft] = React.useState<DraftAddressState>(defaultDraft)
  const [saving, setSaving] = React.useState(false)
  const [deletingId, setDeletingId] = React.useState<string | null>(null)
  const [generalError, setGeneralError] = React.useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = React.useState<Partial<Record<DraftFieldKey, string>>>({})
  const [format, setFormat] = React.useState<AddressFormatStrategy>('line_first')
  const [formatLoading, setFormatLoading] = React.useState(false)
  const [addressTypes, setAddressTypes] = React.useState<AddressTypeOption[]>([])
  const { blocked: customFieldsBlocked, values: customValues, errors: customErrors, reset: resetCustomValues,
    onChange: changeCustomValue, prepare: prepareCustomValues, showErrors: showCustomErrors } = useAddressCustomValueDraft(customFields)

  const label = React.useCallback(
    (suffix: string, fallback?: string, params?: Record<string, string | number>) =>
      t(`${labelPrefix}.${suffix}`, fallback, params),
    [labelPrefix, t],
  )

  React.useEffect(() => {
    let cancelled = false
    setAddressTypes([])
    if (!addressTypesAdapter) return
    async function loadAddressTypes(adapter: AddressTypesAdapter<C>) {
      try {
        const options = await adapter.list(addressTypesContext)
        if (!cancelled) setAddressTypes(Array.isArray(options) ? options : [])
      } catch (error) {
        try {
          reportTelemetryError(error, {
            module: 'ui',
            code: 'ui.address_types_load_failed',
          })
        } catch {}
        if (!cancelled) flash(label('types.loadError', 'Failed to load address types'), 'error')
      }
    }
    void loadAddressTypes(addressTypesAdapter)
    return () => {
      cancelled = true
    }
  }, [addressTypesAdapter, addressTypesContext, label, scopeVersion])

  const fieldLabels = React.useMemo(
    () => ({
      name: label('fields.label', 'Label'),
      recipientName: label('fields.recipientName', 'Recipient name'),
      phone: label('fields.phone', 'Phone'),
      purpose: label('fields.type', 'Address type'),
      companyName: label('fields.companyName', 'Company name'),
      addressLine1: label('fields.line1', 'Address line 1'),
      addressLine2: label('fields.line2', 'Address line 2'),
      street: label('fields.street', 'Street'),
      buildingNumber: label('fields.buildingNumber', 'Building number'),
      flatNumber: label('fields.flatNumber', 'Flat number'),
      city: label('fields.city', 'City'),
      region: label('fields.region', 'Region'),
      postalCode: label('fields.postalCode', 'Postal code'),
      country: label('fields.country', 'Country'),
      latitude: label('fields.latitude', 'Latitude'),
      longitude: label('fields.longitude', 'Longitude'),
      isPrimary: label('fields.primary', 'Primary address'),
    }),
    [label],
  )
  const line1FieldLabel = React.useMemo(
    () => (format === 'street_first' ? fieldLabels.street : fieldLabels.addressLine1),
    [fieldLabels.addressLine1, fieldLabels.street, format],
  )

  const resetForm = React.useCallback(() => {
    setDraft(defaultDraft)
    resetCustomValues()
    setFieldErrors({})
    setGeneralError(null)
    setEditingId(null)
  }, [resetCustomValues])

  React.useEffect(() => {
    let cancelled = false
    async function loadFormatValue() {
      if (!loadFormat) {
        setFormat('line_first')
        setFormatLoading(false)
        return
      }
      setFormatLoading(true)
      try {
        const value = await loadFormat(formatContext)
        if (!cancelled && (value === 'street_first' || value === 'line_first')) {
          setFormat(value)
        }
      } catch (err) {
        if (!cancelled) {
          const message =
            err instanceof Error && err.message
              ? err.message
              : label('formatLoadError', 'Failed to load address configuration')
          flash(message, 'error')
        }
      } finally {
        if (!cancelled) setFormatLoading(false)
      }
    }
    void loadFormatValue()
    return () => {
      cancelled = true
    }
  }, [formatContext, label, loadFormat, scopeVersion])

  const openCreateForm = React.useCallback(() => {
    if (readOnly) return
    resetForm()
    setIsFormOpen(true)
  }, [readOnly, resetForm])

  const handleCancel = React.useCallback(() => {
    resetForm()
    setIsFormOpen(false)
  }, [resetForm])

  React.useEffect(() => {
    if (!readOnly || !isFormOpen) return
    resetForm()
    setIsFormOpen(false)
  }, [isFormOpen, readOnly, resetForm])

  const handleEdit = React.useCallback((value: AddressValue) => {
    if (readOnly) return
    resetCustomValues(value.customValues ?? {})
    setDraft({
      name: value.name ?? '',
      recipientName: value.recipientName ?? '',
      phone: value.phone ?? '',
      purpose: value.purpose ?? '',
      companyName: value.companyName ?? '',
      addressLine1: value.addressLine1 ?? '',
      addressLine2: value.addressLine2 ?? '',
      buildingNumber: value.buildingNumber ?? '',
      flatNumber: value.flatNumber ?? '',
      city: value.city ?? '',
      region: value.region ?? '',
      postalCode: value.postalCode ?? '',
      country: value.country ?? '',
      latitude: value.latitude != null ? String(value.latitude) : '',
      longitude: value.longitude != null ? String(value.longitude) : '',
      isPrimary: value.isPrimary ?? false,
    })
    setEditingId(value.id)
    setIsFormOpen(true)
    setFieldErrors({})
    setGeneralError(null)
  }, [readOnly, resetCustomValues])

  const validate = React.useCallback((): boolean => {
    const errors: Partial<Record<DraftFieldKey, string>> = {}
    if (!draft.addressLine1.trim()) {
      errors.addressLine1 = label('validation.required', '{{field}} is required').replace('{{field}}', line1FieldLabel)
    }
    for (const key of ['latitude', 'longitude'] as const) {
      const result = validateCoordinateInput(key, draft[key])
      if (result.status === 'invalid') {
        errors[key] = label('validation.invalid', 'Invalid value for {{field}}').replace('{{field}}', fieldLabels[key])
      } else if (result.status === 'outOfRange') {
        errors[key] = label('validation.coordinateRange', '{{field}} must be between {{min}} and {{max}}')
          .replace('{{field}}', fieldLabels[key])
          .replace('{{min}}', `${result.min}`)
          .replace('{{max}}', `${result.max}`)
      }
    }
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors)
      return false
    }
    return true
  }, [draft.addressLine1, draft.latitude, draft.longitude, fieldLabels, label, line1FieldLabel])

  const handleSave = React.useCallback(async () => {
    if (readOnly || !validate()) return
    const prepared = prepareCustomValues()
    if (!prepared.valid) return
    setSaving(true)
    setGeneralError(null)
    try {
      const previous = editingId ? addresses.find(address => address.id === editingId) : undefined
      const optionalText = (key: 'name' | 'purpose' | 'companyName' | 'addressLine2' | 'buildingNumber'
        | 'flatNumber' | 'city' | 'region' | 'postalCode' | 'country') =>
        normalizeOptional(draft[key]) ?? (previous?.[key] ? null : undefined)
      const country = optionalText('country')
      const payload: AddressInput = {
        name: optionalText('name'),
        purpose: optionalText('purpose'),
        companyName: optionalText('companyName'),
        // An emptied contact field must be sent as `null` on edit to clear the stored value; only
        // send it when the host actually renders that field, so a host without the input cannot
        // wipe contact data it never showed. On create nothing is stored yet, so omit empties.
        recipientName: showRecipientNameField
          ? (normalizeOptional(draft.recipientName) ?? (editingId ? null : undefined))
          : undefined,
        phone: showPhoneField
          ? (normalizeOptional(draft.phone) ?? (editingId ? null : undefined))
          : undefined,
        addressLine1: draft.addressLine1.trim(),
        addressLine2: optionalText('addressLine2'),
        buildingNumber: optionalText('buildingNumber'),
        flatNumber: optionalText('flatNumber'),
        city: optionalText('city'),
        region: optionalText('region'),
        postalCode: optionalText('postalCode'),
        country: country?.toUpperCase() ?? country,
        // On edit, an emptied coordinate must be sent as `null` to clear the stored value; omitting
        // it (undefined) makes the partial-update handler keep the old coordinate. On create there is
        // nothing to clear, so leave it undefined (omitted).
        latitude: normalizeCoordinateInput(draft.latitude) ?? (editingId ? null : undefined),
        longitude: normalizeCoordinateInput(draft.longitude) ?? (editingId ? null : undefined),
        isPrimary: draft.isPrimary,
        ...(prepared.customValues ? { customValues: prepared.customValues } : {}),
      }
      if (editingId && onUpdate) {
        await onUpdate(editingId, payload)
      } else {
        await onCreate(payload)
      }
      resetForm()
      setIsFormOpen(false)
    } catch (err) {
      if (showCustomErrors(err)) {
        setGeneralError(label('validation.summary', 'Please fix the highlighted fields.'))
        return
      }
      const details = extractValidationDetails(err)
      if (details.length) {
        const nextErrors: Partial<Record<DraftFieldKey, string>> = {}
        details.forEach((detail) => {
          const path = Array.isArray(detail.path) ? detail.path : []
          const key = typeof path[0] === 'string' ? path[0] : undefined
          if (!key) return
          const fieldKey = serverFieldMap[key]
          if (!fieldKey) return
          const fieldLabel = fieldKey === 'addressLine1' ? line1FieldLabel : (fieldLabels[fieldKey] ?? key)
          nextErrors[fieldKey] = resolveFieldMessage(detail, fieldLabel, t, labelPrefix)
        })
        setFieldErrors(nextErrors)
        setGeneralError(label('validation.summary', 'Please fix the highlighted fields.'))
        return
      }
      const message =
        err instanceof Error && err.message
          ? err.message
          : label('error', 'Failed to save address')
      setGeneralError(message)
      flash(message, 'error')
    } finally {
      setSaving(false)
    }
  }, [addresses, draft, editingId, showRecipientNameField, showPhoneField, fieldLabels, label, labelPrefix, line1FieldLabel, onCreate, onUpdate, prepareCustomValues, readOnly, resetForm, showCustomErrors, t, validate])

  const handleDelete = React.useCallback(
    async (id: string) => {
      if (readOnly || !onDelete) return
      setDeletingId(id)
      try {
        await onDelete(id)
        if (editingId === id) {
          resetForm()
          setIsFormOpen(false)
        }
      } catch (err) {
        const message =
          err instanceof Error && err.message
            ? err.message
            : label('error', 'Failed to delete address')
        flash(message, 'error')
      } finally {
        setDeletingId(null)
      }
    },
    [editingId, label, onDelete, readOnly, resetForm]
  )

  const disableActions = saving || isSubmitting || deletingId !== null
  const isEditing = editingId !== null
  const addDisabled = disableActions || isEditing
  const hasAddresses = addresses.length > 0
  const emptyTitle = emptyStateTitle ?? emptyLabel
  const emptyActionLabel = emptyStateActionLabel ?? label('add', 'Add address')

  React.useEffect(() => {
    if (!onAddActionChange) return
    onAddActionChange(readOnly ? null : { openCreateForm, addDisabled })
  }, [onAddActionChange, openCreateForm, addDisabled, readOnly])

  React.useEffect(
    () => () => {
      if (onAddActionChange) onAddActionChange(null)
    },
    [onAddActionChange]
  )

  const renderFormTile = React.useCallback(
    (key: string) => (
      <div
        key={key}
        className="col-span-full min-w-0 rounded-lg border-2 border-dashed border-muted-foreground/50 bg-muted/30 p-4 text-sm"
        onKeyDown={(event) => {
          if (event.defaultPrevented) return
          if (event.key === 'Escape') {
            if (disableActions) return
            event.preventDefault()
            handleCancel()
            return
          }
          if (!(event.metaKey || event.ctrlKey)) return
          if (event.key !== 'Enter') return
          event.preventDefault()
          if (disableActions || customFieldsBlocked) return
          void handleSave()
        }}
      >
        <div className="flex items-center justify-between text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          <span>
            {editingId
              ? label('editTitle', 'Edit address')
              : label('addTitle', 'Add address')}
          </span>
          <Button type="button" variant="ghost" size="icon" onClick={handleCancel} disabled={disableActions} aria-label={t('ui.dialog.close.ariaLabel', 'Close')}>
            <X className="h-4 w-4" />
          </Button>
        </div>
        <div className="mt-3 space-y-3">
          {formatLoading ? (
            <p className="text-xs text-muted-foreground">
              {label('formatLoading', 'Loading address preferences…')}
            </p>
          ) : null}
          <AddressEditor
            value={draft}
            onChange={(next) => {
              setDraft({
                ...next,
                recipientName: next.recipientName ?? '',
                phone: next.phone ?? '',
                latitude: next.latitude ?? '',
                longitude: next.longitude ?? '',
              })
              if (Object.keys(fieldErrors).length) {
                const nextErrors = { ...fieldErrors }
                ;(Object.keys(nextErrors) as DraftFieldKey[]).forEach((key) => {
                  const candidate = (next as Record<string, unknown>)[key]
                  if (candidate !== undefined && candidate !== null && `${candidate}`.length) {
                    delete nextErrors[key]
                  }
                })
                setFieldErrors(nextErrors)
              }
            }}
            format={format}
            t={t}
            disabled={disableActions}
            errors={fieldErrors}
            showFormatHint={!formatLoading}
            showCoordinateFields={showCoordinateFields}
            showRecipientNameField={showRecipientNameField}
            showPhoneField={showPhoneField}
            labelPrefix={labelPrefix}
            addressTypesAdapter={addressTypesAdapter}
            addressTypesContext={addressTypesContext}
          >
            {customFields ? (
              <AddressCustomFieldEditor
                structure={customFields.structure}
                labels={customFields.labels}
                values={customValues}
                errors={customErrors}
                onChange={changeCustomValue}
                recordId={editingId ?? undefined}
                disabled={disableActions}
              />
            ) : null}
          </AddressEditor>
          {generalError ? <p className="text-xs text-status-error-text">{generalError}</p> : null}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" onClick={handleCancel} disabled={disableActions}>
              {label('cancel', 'Cancel')}
            </Button>
            <Button type="button" onClick={handleSave} disabled={disableActions || customFieldsBlocked}>
              {saving ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  {editingId
                    ? label('updating', 'Updating…')
                    : label('saving', 'Saving…')}
                </>
              ) : editingId ? (
                label('update', 'Update address')
              ) : (
                label('save', 'Save address')
              )}
            </Button>
          </div>
        </div>
      </div>
    ),
    [
      addressTypesAdapter,
      addressTypesContext,
      changeCustomValue,
      customErrors,
      customFields,
      customFieldsBlocked,
      customValues,
      disableActions,
      draft,
      editingId,
      fieldErrors,
      format,
      formatLoading,
      handleCancel,
      handleSave,
      generalError,
      label,
      labelPrefix,
      saving,
      showCoordinateFields,
      showPhoneField,
      showRecipientNameField,
      t,
    ]
  )

  return (
    <div className="space-y-4">
      {!readOnly && !hideAddButton && hasAddresses ? (
        <div className="flex justify-end">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={openCreateForm}
            disabled={addDisabled}
          >
            <Plus className="mr-2 h-4 w-4" />
            {label('add', 'Add address')}
          </Button>
        </div>
      ) : null}
      {hasAddresses ? (
        <div className={gridClassName}>
          {addresses.map((address) => {
            if (!readOnly && isFormOpen && editingId === address.id) {
              return renderFormTile(`form-${address.id}`)
            }
            const isDeleting = deletingId === address.id
            return (
              <div
                key={address.id}
                data-testid="address-tile"
                className="group rounded-lg border border-border/70 bg-card p-4 text-sm transition hover:border-border"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-sm font-semibold text-foreground">
                        {address.name ?? label('labelFallback', 'Address')}
                      </p>
                      {address.isPrimary ? (
                        <span className="rounded-full border border-border bg-muted px-2 py-0.5 text-overline font-semibold uppercase">
                          {label('primaryBadge', 'Primary')}
                        </span>
                      ) : null}
                    </div>
                    {address.purpose ? (
                      <p className="text-xs text-muted-foreground">
                        {addressTypes.find((option) => option.value === address.purpose)?.label ?? address.purpose}
                      </p>
                    ) : null}
                    <AddressView address={address} format={format} className="text-sm text-foreground" />
                    {(showRecipientNameField && address.recipientName) || (showPhoneField && address.phone) ? (
                      <p className="wrap-anywhere text-xs text-muted-foreground" data-testid="address-contact">
                        {[
                          showRecipientNameField ? address.recipientName : null,
                          showPhoneField ? address.phone : null,
                        ].filter(Boolean).join(' · ')}
                      </p>
                    ) : null}
                  </div>
                  {!readOnly ? <div className="flex items-center gap-1 opacity-100 md:opacity-0 transition-opacity md:group-hover:opacity-100 focus-within:opacity-100">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={label('editAction', 'Edit address')}
                      onClick={() => handleEdit(address)}
                      disabled={disableActions}
                    >
                      <Pencil className="h-4 w-4" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={label('deleteAction', 'Delete address')}
                      onClick={() => handleDelete(address.id)}
                      disabled={disableActions}
                    >
                      {isDeleting ? (
                        <span className="relative flex h-4 w-4 items-center justify-center text-destructive">
                          <span className="absolute h-4 w-4 animate-spin rounded-full border border-destructive border-t-transparent" />
                        </span>
                      ) : (
                        <Trash2 className="h-4 w-4" />
                      )}
                    </Button>
                  </div> : null}
                </div>
                {address.customValues && customFields?.renderValues(address.customValues)}
              </div>
            )
          })}
          {!readOnly && isFormOpen && !editingId ? renderFormTile('create') : null}
        </div>
      ) : !readOnly && isFormOpen ? (
        <div className={gridClassName}>
          {renderFormTile('create')}
        </div>
      ) : (
        <TabEmptyState
          title={emptyTitle}
          action={readOnly ? undefined : {
            label: emptyActionLabel,
            onClick: openCreateForm,
            disabled: addDisabled,
          }}
        />
      )}
    </div>
  )
}

export default AddressTiles
