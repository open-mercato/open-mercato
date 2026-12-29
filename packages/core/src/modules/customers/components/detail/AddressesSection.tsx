"use client"

import * as React from 'react'
import { apiCall, apiCallOrThrow, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { AddressesSection as SharedAddressesSection } from '@open-mercato/ui/backend/detail'
import { useEffectiveDetailReadOnly } from '@open-mercato/ui/backend/detail/DetailReadOnly'
import type { AddressDataAdapter, AddressTypesAdapter, AddressFormatStrategy, SectionAction } from '@open-mercato/ui/backend/detail'
import { createTranslatorWithFallback } from '@open-mercato/shared/lib/i18n/translate'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useCustomerAddressCustomFields } from './hooks/useCustomerAddressCustomFields'
import type { GuardedMutationRunner } from './hooks/useInteractionMutations'

export type AddressesSectionProps = {
  entityId: string | null
  emptyLabel: string
  addActionLabel: string
  emptyState: { title: string; actionLabel: string; description?: string }
  onActionChange?: (action: SectionAction | null) => void
  translator?: (key: string, fallback?: string, params?: Record<string, string | number>) => string
  onLoadingChange?: (isLoading: boolean) => void
  readOnly?: boolean
  canManageSettings?: boolean
  runGuardedMutation?: GuardedMutationRunner
}

type ApiAddressPayload = Record<string, unknown>

export function AddressesSection({
  entityId,
  emptyLabel,
  addActionLabel,
  emptyState,
  onActionChange,
  translator,
  onLoadingChange,
  readOnly: readOnlyProp = false,
  canManageSettings = true,
  runGuardedMutation,
}: AddressesSectionProps) {
  const readOnly = useEffectiveDetailReadOnly(readOnlyProp)
  const tHook = useT()
  const fallbackTranslator = React.useMemo(() => createTranslatorWithFallback(tHook), [tHook])
  const t = translator ?? fallbackTranslator
  const scopeVersion = useOrganizationScopeVersion()
  const { payload: chrome, isReady } = useBackendChrome()
  const canManage = isReady && hasFeature(chrome?.grantedFeatures, 'customers.activities.manage')
  const customFields = useCustomerAddressCustomFields(t, Boolean(entityId))
  const { runMutation, retryLastMutation } = useGuardedMutation({
    contextId: 'customers.address',
    blockedMessage: t('ui.forms.flash.saveBlocked'),
  })
  const mutationRunnerRef = React.useRef({ runGuardedMutation, runMutation, retryLastMutation })
  React.useEffect(() => {
    mutationRunnerRef.current = { runGuardedMutation, runMutation, retryLastMutation }
  }, [runGuardedMutation, runMutation, retryLastMutation])

  const runWriteMutation = React.useCallback(<Result,>(
    operation: () => Promise<Result>,
    metadata: Record<string, unknown>,
    { customValues, ...payload }: Record<string, unknown> = {},
    recordId?: string,
  ) => {
    const customFieldMetadata = customValues && typeof customValues === 'object'
      ? { customValueKeys: Object.keys(customValues) }
      : {}
    const runners = mutationRunnerRef.current
    if (runners.runGuardedMutation) {
      return runners.runGuardedMutation(operation, { ...metadata, ...customFieldMetadata }).catch((error: unknown) => {
        if (recordId) surfaceRecordConflict(error, t)
        throw error
      })
    }
    return runners.runMutation({
      operation,
      mutationPayload: { ...payload, ...metadata, ...customFieldMetadata },
      context: { formId: 'customers.address', resourceKind: 'customers.address', recordId, retryLastMutation: runners.retryLastMutation },
    })
  }, [t])

  const dataAdapter = React.useMemo<AddressDataAdapter>(() => ({
    list: async ({ entityId: listEntityId }) => {
      if (!listEntityId) return []
      const params = new URLSearchParams({ entityId: listEntityId, pageSize: '100' })
      const payload = await readApiResultOrThrow<ApiAddressPayload>(
        `/api/customers/addresses?${params.toString()}`,
        undefined,
        { errorMessage: t('customers.people.detail.addresses.error') },
      )
      const items = Array.isArray(payload?.items) ? payload.items : []
      return items
        .map((item) => {
          if (!item || typeof item !== 'object') return null
          const record = item as Record<string, unknown>
          const rawId = record.id ?? record.address_id ?? null
          const id =
            typeof rawId === 'string'
              ? rawId
              : typeof rawId === 'number' || typeof rawId === 'bigint'
                ? String(rawId)
                : null
          if (!id) return null
          const addressLine1 = typeof record.address_line1 === 'string'
            ? record.address_line1
            : typeof record.addressLine1 === 'string'
              ? record.addressLine1
              : null
          if (!addressLine1) return null
          return {
            id,
            name: typeof record.name === 'string' && record.name.trim().length > 0 ? record.name.trim() : null,
            recipientName: typeof record.recipient_name === 'string'
              ? record.recipient_name
              : typeof record.recipientName === 'string'
                ? record.recipientName
                : null,
            phone: typeof record.phone === 'string' ? record.phone : null,
            purpose: typeof record.purpose === 'string' ? record.purpose : null,
            companyName: typeof record.company_name === 'string'
              ? record.company_name
              : typeof record.companyName === 'string'
                ? record.companyName
                : null,
            addressLine1,
            addressLine2: typeof record.address_line2 === 'string'
              ? record.address_line2
              : typeof record.addressLine2 === 'string'
                ? record.addressLine2
                : null,
            buildingNumber: typeof record.building_number === 'string'
              ? record.building_number
              : typeof record.buildingNumber === 'string'
                ? record.buildingNumber
                : null,
            flatNumber: typeof record.flat_number === 'string'
              ? record.flat_number
              : typeof record.flatNumber === 'string'
                ? record.flatNumber
                : null,
            city: typeof record.city === 'string' ? record.city : null,
            region: typeof record.region === 'string' ? record.region : null,
            postalCode: typeof record.postal_code === 'string'
              ? record.postal_code
              : typeof record.postalCode === 'string'
                ? record.postalCode
                : null,
            country: typeof record.country === 'string' ? record.country : null,
            latitude: typeof record.latitude === 'number' && Number.isFinite(record.latitude) ? record.latitude : null,
            longitude: typeof record.longitude === 'number' && Number.isFinite(record.longitude) ? record.longitude : null,
            isPrimary:
              typeof record.is_primary === 'boolean'
                ? record.is_primary
                : typeof record.isPrimary === 'boolean'
                  ? record.isPrimary
                  : false,
            updatedAt:
              typeof record.updated_at === 'string'
                ? record.updated_at
                : typeof record.updatedAt === 'string'
                  ? record.updatedAt
                  : null,
            ...(record.customValues && typeof record.customValues === 'object' && !Array.isArray(record.customValues)
              ? { customValues: record.customValues as Record<string, unknown> }
              : {}),
          }
        })
        .filter((value): value is NonNullable<typeof value> => value !== null)
    },
    create: async ({ entityId: targetId, payload }) => {
      const input = {
        entityId: targetId,
        ...payload,
        country: payload.country ? payload.country.toUpperCase() : undefined,
      }
      const response = await runWriteMutation(
        () => apiCallOrThrow<Record<string, unknown>>(
          '/api/customers/addresses',
          {
            // optimistic-lock-exempt: address create-only (no prior version to compare)
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(input),
          },
          { errorMessage: t('customers.people.detail.addresses.error') },
        ),
        { entityId: targetId, operation: 'createAddress' },
        input,
      )
      return response.result ?? {}
    },
    update: async ({ id, payload, updatedAt }) => {
      const input = { id, ...payload, country: payload.country?.toUpperCase() ?? payload.country }
      await runWriteMutation(
        () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader(updatedAt ?? null),
          () => apiCallOrThrow(
            '/api/customers/addresses',
            {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(input),
            },
            { errorMessage: t('customers.people.detail.addresses.error') },
          ),
        ),
        { addressId: id, operation: 'updateAddress' },
        input,
        id,
      )
    },
    delete: async ({ id, updatedAt }) => {
      await runWriteMutation(
        () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader(updatedAt ?? null),
          () => apiCallOrThrow(
            '/api/customers/addresses',
            {
              method: 'DELETE',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ id }),
            },
            { errorMessage: t('customers.people.detail.addresses.error') },
          ),
        ),
        { addressId: id, operation: 'deleteAddress' },
        { id },
        id,
      )
    },
  }), [runWriteMutation, t])

  const addressTypesAdapter = React.useMemo<AddressTypesAdapter>(() => ({
    list: async () => {
      const call = await apiCall<Record<string, unknown>>('/api/customers/dictionaries/address-types', {
        method: 'GET',
      })
      const payload = call.result ?? {}
      const rawItems = (payload as { items?: unknown[] }).items
      const items = Array.isArray(rawItems) ? rawItems : []
      return items
        .map((item) => {
          if (!item || typeof item !== 'object') return null
          const record = item as Record<string, unknown>
          const value = typeof record.value === 'string' ? record.value : null
          if (!value) return null
          const label = typeof record.label === 'string' && record.label.trim().length ? record.label : value
          return { value, label }
        })
        .filter((entry): entry is { value: string; label: string } => !!entry)
    },
    create: canManageSettings ? async (value: string) => {
      const response = await runWriteMutation(
        () => apiCallOrThrow<Record<string, unknown>>(
          '/api/customers/dictionaries/address-types',
          {
            // optimistic-lock-exempt: address-type dictionary create-only
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ value }),
          },
          { errorMessage: t('customers.people.detail.addresses.types.saveError', 'Failed to save address type') },
        ),
        { operation: 'createAddressType' },
      )
      const payload = response.result ?? {}
      const createdValue = typeof payload.value === 'string' ? payload.value : value
      const label = typeof payload.label === 'string' && payload.label.trim().length ? payload.label : createdValue
      return { value: createdValue, label }
    } : undefined,
    manageHref: canManageSettings ? '/backend/config/customers' : undefined,
  }), [canManageSettings, runWriteMutation, t])

  const loadFormat = React.useCallback(async (): Promise<AddressFormatStrategy> => {
    const call = await apiCall<{ addressFormat?: string; error?: string }>(
      '/api/customers/settings/address-format',
    )
    const payload = (call.result ?? {}) as Record<string, unknown>
    if (!call.ok) {
      const message =
        typeof (payload as Record<string, unknown>)?.error === 'string'
          ? (payload as Record<string, unknown>).error as string
          : t('customers.people.detail.addresses.formatLoadError', 'Failed to load address configuration')
      throw new Error(message)
    }
    const valueRaw = payload?.addressFormat
    const value = typeof valueRaw === 'string' ? valueRaw : null
    if (value === 'street_first' || value === 'line_first') {
      return value
    }
    return 'line_first'
  }, [t])

  return (
    <SharedAddressesSection
      key={`${scopeVersion}:${entityId ?? ''}`}
      entityId={entityId}
      emptyLabel={emptyLabel}
      addActionLabel={addActionLabel}
      emptyState={emptyState}
      onActionChange={onActionChange}
      onLoadingChange={onLoadingChange}
      readOnly={readOnly || !canManage}
      translator={t}
      dataAdapter={dataAdapter}
      addressTypesAdapter={addressTypesAdapter}
      loadFormat={canManageSettings ? loadFormat : undefined}
      customFields={customFields}
      showCoordinateFields
      showRecipientNameField
      showPhoneField
    />
  )
}

export default AddressesSection
