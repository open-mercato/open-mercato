/**
 * @jest-environment jsdom
 *
 * Phase 2 (record-locks customers): Addresses (customer_address) merge-dialog
 * surface. The address writes ride the makeCrudRoute `customers/addresses` route
 * (server-side optimistic-lock guard auto-covered by the CRUD mutation-guard
 * decorator). The client gap was that the section's data adapter neither sent the
 * expected-version header nor surfaced the 409. This test renders the customers
 * AddressesSection (with the shared section mocked to capture the data adapter),
 * then drives the adapter's update/delete to assert:
 *   - the lock header is attached from the address's loaded updatedAt,
 *   - a 409 is routed through surfaceRecordConflict.
 */
import * as React from 'react'
import { render } from '@testing-library/react'
import * as injectionSpot from '@open-mercato/ui/backend/injection/InjectionSpot'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import type { AddressDataAdapter, AddressTypesAdapter } from '@open-mercato/ui/backend/detail'
import type { GuardedMutationRunner } from '../hooks/useInteractionMutations'

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (key: string, fallback?: string) => fallback ?? key
  return { useT: () => translate }
})

const apiCallOrThrowMock = jest.fn(async () => ({ ok: true, response: new Response(), result: {} }))
const withScopedApiRequestHeadersMock = jest.fn(
  async (_headers: Record<string, string>, run: () => Promise<unknown>) => run(),
)

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(async () => ({ ok: true, result: {} })),
  apiCallOrThrow: (...args: unknown[]) => apiCallOrThrowMock(...(args as [])),
  readApiResultOrThrow: jest.fn(async () => ({ items: [] })),
  withScopedApiRequestHeaders: (headers: Record<string, string>, run: () => Promise<unknown>) =>
    withScopedApiRequestHeadersMock(headers, run),
}))

const surfaceRecordConflictMock = jest.fn(() => true)
jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: (...args: unknown[]) => surfaceRecordConflictMock(...(args as [])),
}))

jest.mock('../hooks/useCustomerAddressCustomFields', () => ({
  useCustomerAddressCustomFields: () => ({ structure: { status: 'ready', definitions: [], fields: [] } }),
}))

const mockChrome = { isReady: true, payload: { grantedFeatures: ['customers.activities.manage'] as string[] } }
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => mockChrome,
}))
let capturedReadOnly: boolean | undefined

// Capture the data adapter the customers section hands to the shared section.
let capturedAdapter: AddressDataAdapter | null = null
let capturedTypesAdapter: AddressTypesAdapter | null = null
jest.mock('@open-mercato/ui/backend/detail', () => ({
  AddressesSection: (props: { dataAdapter: AddressDataAdapter; addressTypesAdapter: AddressTypesAdapter; readOnly: boolean }) => {
    capturedReadOnly = props.readOnly
    capturedAdapter = props.dataAdapter
    capturedTypesAdapter = props.addressTypesAdapter
    return null
  },
}))

import { AddressesSection } from '../AddressesSection'

const UPDATED_AT = '2026-06-01T00:00:00.000Z'

function sectionElement(runGuardedMutation?: GuardedMutationRunner) {
  return React.createElement(AddressesSection, {
    entityId: 'entity-1',
    emptyLabel: 'empty',
    addActionLabel: 'add',
    emptyState: { title: 't', actionLabel: 'a' },
    runGuardedMutation,
  })
}

function renderSection() {
  render(sectionElement())
  if (!capturedAdapter) throw new Error('[internal] data adapter not captured')
  return capturedAdapter
}

beforeEach(() => {
  mockChrome.isReady = true
  mockChrome.payload.grantedFeatures = ['customers.activities.manage']
  capturedReadOnly = undefined
  capturedAdapter = null
  capturedTypesAdapter = null
  apiCallOrThrowMock.mockReset()
  apiCallOrThrowMock.mockResolvedValue({ ok: true, response: new Response(), result: {} })
  withScopedApiRequestHeadersMock.mockClear()
  surfaceRecordConflictMock.mockClear()
})

describe('customers AddressesSection adapter — optimistic-lock header', () => {
  const payload = {
    addressLine1: '1 Main St',
    name: null,
    purpose: null,
    companyName: null,
    addressLine2: null,
    buildingNumber: null,
    flatNumber: null,
    city: null,
    region: null,
    postalCode: null,
    country: null,
    isPrimary: false,
  }

  test.each([
    { ready: true, grants: ['customers.companies.view'], readOnly: true },
    { ready: true, grants: ['customers.activities.view', 'customers.people.view'], readOnly: true },
    { ready: true, grants: ['customers.activities.manage'], readOnly: false },
    { ready: true, grants: ['customers.activities.*'], readOnly: false },
    { ready: false, grants: ['customers.activities.manage'], readOnly: true },
  ])('sets address actions for grants $grants when chrome is ready=$ready', ({ ready, grants, readOnly }) => {
    mockChrome.isReady = ready
    mockChrome.payload.grantedFeatures = grants
    render(sectionElement())
    expect(capturedReadOnly).toBe(readOnly)
  })

  test('update attaches the version header from the address updatedAt', async () => {
    const adapter = renderSection()
    await adapter.update({ id: 'addr-1', payload, updatedAt: UPDATED_AT })

    expect(withScopedApiRequestHeadersMock).toHaveBeenCalledTimes(1)
    expect(withScopedApiRequestHeadersMock.mock.calls[0][0]).toEqual({ [OPTIMISTIC_LOCK_HEADER_NAME]: UPDATED_AT })
  })

  test('preserves explicit clears in the request body', async () => {
    const adapter = renderSection()
    await adapter.update({ id: 'addr-1', payload: { ...payload, country: null, postalCode: null }, updatedAt: UPDATED_AT })
    const [, options] = apiCallOrThrowMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(JSON.parse(String(options.body))).toMatchObject({ country: null, postalCode: null })
  })

  test('delete attaches the version header from the address updatedAt', async () => {
    const adapter = renderSection()
    await adapter.delete({ id: 'addr-1', updatedAt: UPDATED_AT })

    expect(withScopedApiRequestHeadersMock).toHaveBeenCalledTimes(1)
    expect(withScopedApiRequestHeadersMock.mock.calls[0][0]).toEqual({ [OPTIMISTIC_LOCK_HEADER_NAME]: UPDATED_AT })
  })

  test('a 409 on update is routed through surfaceRecordConflict and rethrown', async () => {
    const adapter = renderSection()
    apiCallOrThrowMock.mockRejectedValueOnce(new CrudHttpError(409, { code: 'record_lock_conflict', error: 'conflict' }))

    await expect(adapter.update({ id: 'addr-1', payload, updatedAt: UPDATED_AT })).rejects.toMatchObject({ status: 409 })
    expect(surfaceRecordConflictMock).toHaveBeenCalledTimes(1)
    expect((surfaceRecordConflictMock.mock.calls[0][0] as CrudHttpError).status).toBe(409)
  })

  test('create does not attach a version header (create-only, exempt)', async () => {
    const adapter = renderSection()
    await adapter.create({ entityId: 'entity-1', payload })

    expect(withScopedApiRequestHeadersMock).not.toHaveBeenCalled()
    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1)
  })

  test('the detail mutation guard receives custom field keys without their values', async () => {
    const events: Record<string, unknown>[] = []
    render(sectionElement(async (operation, event) => {
      if (event) events.push(event)
      return operation()
    }))
    if (!capturedAdapter) throw new Error('[internal] data adapter not captured')

    const customValues = { delivery_instructions: 'Private address details' }
    await capturedAdapter.update({ id: 'addr-1', payload: { ...payload, customValues }, updatedAt: UPDATED_AT })

    expect(events).toEqual([{
      addressId: 'addr-1',
      operation: 'updateAddress',
      customValueKeys: ['delivery_instructions'],
    }])
    expect(apiCallOrThrowMock).toHaveBeenCalledWith(
      '/api/customers/addresses',
      expect.objectContaining({ body: expect.stringContaining(JSON.stringify(customValues)) }),
      expect.any(Object),
    )
  })

  test('loading mutation widgets preserves the address adapters and uses the new guard', async () => {
    const triggerEvent = jest.fn().mockResolvedValue({ ok: true })
    const hook = jest.spyOn(injectionSpot, 'useInjectionSpotEvents').mockReturnValue({ widgets: [], triggerEvent })
    try {
      const { rerender } = render(sectionElement())
      const adapter = capturedAdapter
      if (!adapter) throw new Error('[internal] address adapter not captured')
      const hydratedGuard = jest.fn().mockResolvedValue({ ok: false, message: 'Address write blocked' })
      hook.mockReturnValue({ widgets: [], triggerEvent: hydratedGuard })
      rerender(sectionElement())
      expect(capturedAdapter).toBe(adapter)
      await expect(adapter.create({ entityId: 'entity-1', payload })).rejects.toThrow('Address write blocked')
      expect(apiCallOrThrowMock).not.toHaveBeenCalled()
    } finally {
      hook.mockRestore()
    }
  })

  test('adapters keep their identity and use the latest mutation guard', async () => {
    const { rerender } = render(sectionElement())
    const adapter = capturedAdapter
    const addressTypesAdapter = capturedTypesAdapter
    if (!adapter || !addressTypesAdapter?.create) throw new Error('[internal] address adapters not captured')

    const blocked = new Error('Blocked by mutation guard')
    rerender(sectionElement(async () => { throw blocked }))
    expect(capturedAdapter).toBe(adapter)
    expect(capturedTypesAdapter).toBe(addressTypesAdapter)

    await expect(adapter.create({ entityId: 'entity-1', payload })).rejects.toBe(blocked)
    await expect(adapter.update({ id: 'addr-1', payload, updatedAt: UPDATED_AT })).rejects.toBe(blocked)
    await expect(adapter.delete({ id: 'addr-1', updatedAt: UPDATED_AT })).rejects.toBe(blocked)
    await expect(addressTypesAdapter.create('Warehouse')).rejects.toBe(blocked)
    expect(apiCallOrThrowMock).not.toHaveBeenCalled()
  })
})
