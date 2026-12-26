"use client"

import { apiCallOrThrow, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { createFallbackGuardedMutationRunner } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import type { AddressDataAdapter } from '@open-mercato/ui/backend/detail'
import type { AddressTypesAdapter } from '@open-mercato/ui/backend/detail'
import { loadStaffDictionaryEntries, createStaffDictionaryEntry } from './dictionaries'

type Translator = (key: string, fallback?: string, params?: Record<string, string | number>) => string

type ApiAddressPayload = Record<string, unknown>

export type StaffAddressesGuardedMutation = <T>(
  runner: () => Promise<T>,
  payload?: Record<string, unknown>,
) => Promise<T>

export type CreateStaffAddressAdapterOptions = {
  /**
   * @deprecated Omitting `runMutation` is deprecated (earliest-removal=0.14.0).
   * Pass `{ runMutation }` or use `createGuardedStaffAddressAdapter`.
   */
  runMutation?: StaffAddressesGuardedMutation
}

export type CreateGuardedStaffAddressAdapterOptions = {
  runMutation: StaffAddressesGuardedMutation
}

export function createGuardedStaffAddressAdapter(
  translator: Translator,
  options: CreateGuardedStaffAddressAdapterOptions,
): AddressDataAdapter {
  return createStaffAddressAdapter(translator, options)
}

/**
 * @deprecated Calling `createStaffAddressAdapter` without `{ runMutation }` is
 * deprecated (earliest-removal=0.14.0); omitted runners fall back to the shared
 * guard-backed compatibility bridge (`runGuardedMutationDirect`). Pass
 * `{ runMutation }` or migrate to `createGuardedStaffAddressAdapter`.
 */
export function createStaffAddressAdapter(
  translator: Translator,
  options?: CreateStaffAddressAdapterOptions,
): AddressDataAdapter {
  const effectiveRunMutation: StaffAddressesGuardedMutation =
    options?.runMutation ??
    createFallbackGuardedMutationRunner({
      contextId: 'staff.addresses.adapter.compat',
      resourceKind: 'staff.teamMember',
      deprecationMessage:
        'createStaffAddressAdapter called without options.runMutation; using guard-backed compatibility bridge. Pass { runMutation } or migrate to createGuardedStaffAddressAdapter (earliest-removal=0.14.0).',
      translator,
    })
  const runWrite = async <T,>(
    runner: () => Promise<T>,
    payload: Record<string, unknown>,
  ): Promise<T> => effectiveRunMutation(runner, payload)

  return {
    list: async ({ entityId }) => {
      if (!entityId) return []
      const params = new URLSearchParams({ entityId, pageSize: '100' })
      const payload = await readApiResultOrThrow<ApiAddressPayload>(
        `/api/staff/addresses?${params.toString()}`,
        undefined,
        { errorMessage: translator('staff.teamMembers.detail.addresses.error', 'Failed to load addresses.') },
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
            name: typeof record.name === 'string' ? record.name : null,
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
          }
        })
        .filter((value): value is NonNullable<typeof value> => value !== null)
    },
    create: async ({ entityId, payload }) => {
      const response = await runWrite(
        () => apiCallOrThrow<Record<string, unknown>>(
          '/api/staff/addresses',
          {
            // optimistic-lock-exempt: address create-only (no prior version to compare)
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              entityId,
              ...payload,
              country: payload.country ? payload.country.toUpperCase() : undefined,
            }),
          },
          { errorMessage: translator('staff.teamMembers.detail.addresses.error', 'Failed to save address.') },
        ),
        { operation: 'createAddress', entityId },
      )
      return response.result ?? {}
    },
    update: async ({ id, payload, updatedAt }) => {
      // Send the optimistic-lock header (address's loaded updatedAt) so a stale
      // edit fails with a 409; the shared AddressesSection host surfaces it through
      // surfaceRecordConflict instead of silently overwriting.
      await runWrite(
        () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader(updatedAt ?? null),
          () => apiCallOrThrow(
            '/api/staff/addresses',
            {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                id,
                ...payload,
                country: payload.country ? payload.country.toUpperCase() : undefined,
              }),
            },
            { errorMessage: translator('staff.teamMembers.detail.addresses.error', 'Failed to save address.') },
          ),
        ),
        { operation: 'updateAddress', id },
      )
    },
    delete: async ({ id, updatedAt }) => {
      await runWrite(
        () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader(updatedAt ?? null),
          () => apiCallOrThrow(
            '/api/staff/addresses',
            {
              method: 'DELETE',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ id }),
            },
            { errorMessage: translator('staff.teamMembers.detail.addresses.error', 'Failed to delete address.') },
          ),
        ),
        { operation: 'deleteAddress', id },
      )
    },
  }
}

export function createStaffAddressTypesAdapter(translator: Translator): AddressTypesAdapter {
  return {
    list: async () => {
      const entries = await loadStaffDictionaryEntries('addressTypes')
      return entries.map((entry) => ({ value: entry.value, label: entry.label }))
    },
    create: async (value: string) => {
      const entry = await createStaffDictionaryEntry('addressTypes', { value })
      if (!entry) return null
      return { value: entry.value, label: entry.label }
    },
    manageHref: '/backend/config/dictionaries',
  }
}
