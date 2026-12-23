"use client"

import * as React from 'react'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { surfaceRecordConflict } from '../conflicts'
import { LoadingMessage } from '@open-mercato/ui/backend/detail'
import { createTranslatorWithFallback } from '@open-mercato/shared/lib/i18n/translate'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import AddressTiles, { type AddressInput, type AddressValue } from './AddressTiles'
import type { AddressTypesAdapter } from './AddressEditor'
import type { AddressFormatStrategy } from './addressFormat'
import type { AddressTileCustomFields } from './AddressCustomFields'
import { ComponentReplacementHandles } from '@open-mercato/shared/modules/widgets/component-registry'
import { useRegisteredComponent } from '../injection/useRegisteredComponent'
import { useEffectiveDetailReadOnly } from './DetailReadOnly'

type Translator = (key: string, fallback?: string, params?: Record<string, string | number>) => string

export type SectionAction = {
  label: React.ReactNode
  onClick: () => void
  disabled?: boolean
  icon?: React.ReactNode
}

export type TabEmptyStateConfig = {
  title: string
  actionLabel: string
  description?: string
}

export type AddressSummary = {
  id: string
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
  updatedAt?: string | null
  customValues?: Record<string, unknown>
}

export type AddressDataAdapter<C = unknown> = {
  list: (params: { entityId: string | null; context?: C }) => Promise<AddressSummary[]>
  create: (params: { entityId: string; payload: AddressInput; context?: C }) => Promise<{ id?: string } | void>
  update: (params: { id: string; payload: AddressInput; updatedAt?: string | null; context?: C }) => Promise<void>
  delete: (params: { id: string; updatedAt?: string | null; context?: C }) => Promise<void>
}

export type AddressesSectionProps<C = unknown> = {
  entityId: string | null
  emptyLabel: string
  addActionLabel: string
  emptyState: TabEmptyStateConfig
  onActionChange?: (action: SectionAction | null) => void
  translator?: Translator
  onLoadingChange?: (isLoading: boolean) => void
  readOnly?: boolean
  dataAdapter: AddressDataAdapter<C>
  dataContext?: C
  addressTypesAdapter?: AddressTypesAdapter<C>
  addressTypesContext?: C
  loadFormat?: (context?: C) => Promise<AddressFormatStrategy>
  formatContext?: C
  labelPrefix?: string
  showCoordinateFields?: boolean
  customFields?: AddressTileCustomFields
  showRecipientNameField?: boolean
  showPhoneField?: boolean
}

function generateTempId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `tmp_${Math.random().toString(36).slice(2)}`
}

function AddressesSectionImpl<C = unknown>({
  entityId,
  emptyLabel,
  addActionLabel,
  emptyState,
  onActionChange,
  translator,
  onLoadingChange,
  readOnly: readOnlyProp = false,
  dataAdapter,
  dataContext,
  addressTypesAdapter,
  addressTypesContext,
  loadFormat,
  formatContext,
  labelPrefix = 'customers.people.detail.addresses',
  showCoordinateFields = false,
  customFields,
  showRecipientNameField = false,
  showPhoneField = false,
}: AddressesSectionProps<C>) {
  const readOnly = useEffectiveDetailReadOnly(readOnlyProp)
  const tHook = useT()
  const fallbackTranslator = React.useMemo<Translator>(() => createTranslatorWithFallback(tHook), [tHook])
  const t = translator ?? fallbackTranslator

  const label = React.useCallback(
    (suffix: string, fallback?: string, params?: Record<string, string | number>) =>
      t(`${labelPrefix}.${suffix}`, fallback, params),
    [labelPrefix, t],
  )

  const normalizedEntityId = React.useMemo(() => {
    if (typeof entityId !== 'string') return null
    const trimmed = entityId.trim()
    return trimmed.length ? trimmed : null
  }, [entityId])
  const [addresses, setAddresses] = React.useState<AddressSummary[]>([])
  const [isSubmitting, setIsSubmitting] = React.useState(false)
  const [isLoading, setIsLoading] = React.useState<boolean>(() => Boolean(normalizedEntityId))

  const loadingCounterRef = React.useRef(0)
  const pushLoading = React.useCallback(() => {
    loadingCounterRef.current += 1
    if (loadingCounterRef.current === 1) {
      onLoadingChange?.(true)
    }
  }, [onLoadingChange])
  const popLoading = React.useCallback(() => {
    loadingCounterRef.current = Math.max(0, loadingCounterRef.current - 1)
    if (loadingCounterRef.current === 0) {
      onLoadingChange?.(false)
    }
  }, [onLoadingChange])

  const loadAddresses = React.useCallback(async () => {
    if (!normalizedEntityId) {
      setAddresses([])
      setIsLoading(false)
      return
    }
    setIsLoading(true)
    pushLoading()
    try {
      const items = await dataAdapter.list({ entityId: normalizedEntityId, context: dataContext })
      setAddresses(items)
    } catch (err) {
      const message =
        err instanceof Error && err.message
          ? err.message
          : label('error', 'Failed to load addresses.')
      flash(message, 'error')
      setAddresses([])
    } finally {
      setIsLoading(false)
      popLoading()
    }
  }, [dataAdapter, dataContext, label, normalizedEntityId, popLoading, pushLoading])

  React.useEffect(() => {
    void loadAddresses()
  }, [loadAddresses])

  const handleCreate = React.useCallback(
    async (payload: AddressInput) => {
      if (readOnly) return
      if (!normalizedEntityId) {
        throw new Error(label('error', 'Failed to save address.'))
      }
      pushLoading()
      setIsSubmitting(true)
      try {
        const response = await dataAdapter.create({
          entityId: normalizedEntityId,
          payload,
          context: dataContext,
        })
        const newAddress: AddressSummary = {
          id: typeof response === 'object' && response && typeof response.id === 'string' ? response.id : generateTempId(),
          name: payload.name ?? null,
          recipientName: payload.recipientName ?? null,
          phone: payload.phone ?? null,
          purpose: payload.purpose ?? null,
          companyName: payload.companyName ?? null,
          addressLine1: payload.addressLine1,
          addressLine2: payload.addressLine2 ?? null,
          buildingNumber: payload.buildingNumber ?? null,
          flatNumber: payload.flatNumber ?? null,
          city: payload.city ?? null,
          region: payload.region ?? null,
          postalCode: payload.postalCode ?? null,
          country: payload.country ? payload.country.toUpperCase() : null,
          latitude: payload.latitude ?? null,
          longitude: payload.longitude ?? null,
          isPrimary: payload.isPrimary ?? false,
          ...(payload.customValues ? { customValues: payload.customValues } : {}),
        }
        setAddresses((prev) => {
          const existing = payload.isPrimary ? prev.map((addr) => ({ ...addr, isPrimary: false })) : prev
          return [newAddress, ...existing]
        })
        flash(label('success', 'Address saved.'), 'success')
        await loadAddresses()
      } catch (err) {
        const message =
          err instanceof Error && err.message ? err.message : label('error', 'Failed to save address.')
        const error = new Error(message, { cause: err }) as Error & { details?: unknown }
        if (err && typeof err === 'object' && (err as { details?: unknown }).details) {
          error.details = (err as { details?: unknown }).details
        }
        throw error
      } finally {
        setIsSubmitting(false)
        popLoading()
      }
    },
    [dataAdapter, dataContext, label, loadAddresses, normalizedEntityId, popLoading, pushLoading, readOnly],
  )

  const handleUpdate = React.useCallback(
    async (id: string, payload: AddressInput) => {
      if (readOnly) return
      if (!normalizedEntityId) {
        throw new Error(label('error', 'Failed to save address.'))
      }
      pushLoading()
      setIsSubmitting(true)
      try {
        const addressUpdatedAt = addresses.find((address) => address.id === id)?.updatedAt ?? null
        await dataAdapter.update({ id, payload, updatedAt: addressUpdatedAt, context: dataContext })
        setAddresses((prev) => {
          return prev.map((address) => {
            if (address.id !== id) {
              return payload.isPrimary ? { ...address, isPrimary: false } : address
            }
            return {
              ...address,
              name: payload.name ?? null,
              recipientName: payload.recipientName ?? null,
              phone: payload.phone ?? null,
              purpose: payload.purpose ?? null,
              companyName: payload.companyName ?? null,
              addressLine1: payload.addressLine1,
              addressLine2: payload.addressLine2 ?? null,
              buildingNumber: payload.buildingNumber ?? null,
              flatNumber: payload.flatNumber ?? null,
              city: payload.city ?? null,
              region: payload.region ?? null,
              postalCode: payload.postalCode ?? null,
              country: payload.country ? payload.country.toUpperCase() : null,
              latitude: payload.latitude ?? null,
              longitude: payload.longitude ?? null,
              isPrimary: payload.isPrimary ?? false,
            }
          })
        })
        flash(label('success', 'Address saved.'), 'success')
        await loadAddresses()
      } catch (err) {
        const isConflict = surfaceRecordConflict(err, t)
        const message = isConflict
          ? t('ui.forms.flash.recordModified')
          : err instanceof Error && err.message ? err.message : label('error', 'Failed to save address.')
        const error = new Error(message, { cause: err }) as Error & { details?: unknown }
        if (err && typeof err === 'object' && (err as { details?: unknown }).details) {
          error.details = (err as { details?: unknown }).details
        }
        throw error
      } finally {
        setIsSubmitting(false)
        popLoading()
      }
    },
    [addresses, dataAdapter, dataContext, label, loadAddresses, normalizedEntityId, popLoading, pushLoading, readOnly, t],
  )

  const handleDelete = React.useCallback(
    async (id: string) => {
      if (readOnly) return
      if (!normalizedEntityId) {
        throw new Error(label('error', 'Failed to delete address.'))
      }
      pushLoading()
      setIsSubmitting(true)
      try {
        const addressUpdatedAt = addresses.find((address) => address.id === id)?.updatedAt ?? null
        await dataAdapter.delete({ id, updatedAt: addressUpdatedAt, context: dataContext })
        setAddresses((prev) => prev.filter((address) => address.id !== id))
        flash(label('deleted', 'Address deleted.'), 'success')
      } catch (err) {
        const message =
          err instanceof Error && err.message ? err.message : label('error', 'Failed to delete address.')
        if (surfaceRecordConflict(err, t)) {
          throw new Error(t('ui.forms.flash.recordModified'))
        }
        flash(message, 'error')
        throw err
      } finally {
        setIsSubmitting(false)
        popLoading()
      }
    },
    [addresses, dataAdapter, dataContext, label, normalizedEntityId, popLoading, pushLoading, readOnly, t],
  )

  const displayAddresses = React.useMemo<AddressValue[]>(() => {
    return addresses.map((address) => ({
      id: address.id,
      name: address.name ?? undefined,
      recipientName: address.recipientName ?? undefined,
      phone: address.phone ?? undefined,
      purpose: address.purpose ?? undefined,
      companyName: address.companyName ?? undefined,
      addressLine1: address.addressLine1,
      addressLine2: address.addressLine2 ?? undefined,
      buildingNumber: address.buildingNumber ?? undefined,
      flatNumber: address.flatNumber ?? undefined,
      city: address.city ?? undefined,
      region: address.region ?? undefined,
      postalCode: address.postalCode ?? undefined,
      country: address.country ?? undefined,
      latitude: address.latitude ?? undefined,
      longitude: address.longitude ?? undefined,
      isPrimary: address.isPrimary ?? false,
      ...(address.customValues ? { customValues: address.customValues } : {}),
    }))
  }, [addresses])

  const [addAction, setAddAction] = React.useState<{
    openCreateForm: () => void
    addDisabled: boolean
  } | null>(null)

  const handleAddActionChange = React.useCallback(
    (action: { openCreateForm: () => void; addDisabled: boolean } | null) => {
      setAddAction(action)
    },
    [],
  )

  React.useEffect(() => {
    if (!onActionChange) return
    if (readOnly || !addAction || addresses.length === 0) {
      onActionChange(null)
      return () => onActionChange(null)
    }
    onActionChange({
      label: addActionLabel,
      onClick: addAction.openCreateForm,
      disabled: addAction.addDisabled,
    })
    return () => onActionChange(null)
  }, [addAction, addActionLabel, addresses.length, onActionChange, readOnly])

  return (
    <div className="mt-4">
      {isLoading ? (
        <div className="flex justify-center">
          <LoadingMessage
            label={label('loading', 'Loading addresses…')}
            className="min-h-[120px] w-full justify-center border-0 bg-transparent p-0"
          />
        </div>
      ) : (
        <AddressTiles
          addresses={displayAddresses}
          onCreate={handleCreate}
          onUpdate={handleUpdate}
          onDelete={handleDelete}
          isSubmitting={isSubmitting}
          readOnly={readOnly}
          emptyLabel={emptyLabel}
          t={t}
          hideAddButton
          onAddActionChange={handleAddActionChange}
          emptyStateTitle={emptyState.title}
          emptyStateActionLabel={emptyState.actionLabel}
          labelPrefix={labelPrefix}
          showCoordinateFields={showCoordinateFields}
          showRecipientNameField={showRecipientNameField}
          showPhoneField={showPhoneField}
          addressTypesAdapter={addressTypesAdapter}
          addressTypesContext={addressTypesContext}
          loadFormat={loadFormat}
          formatContext={formatContext}
          customFields={customFields}
        />
      )}
    </div>
  )
}

export function AddressesSection<C = unknown>(props: AddressesSectionProps<C>) {
  const handle = ComponentReplacementHandles.section('ui.detail', 'AddressesSection')
  const Resolved = useRegisteredComponent<AddressesSectionProps<C>>(
    handle,
    AddressesSectionImpl as React.ComponentType<AddressesSectionProps<C>>,
  )

  return (
    <div data-component-handle={handle}>
      <Resolved {...props} />
    </div>
  )
}

export default AddressesSection
