/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  createWmsWarehouseLookupService,
  getPrimaryWarehouseAddress,
  resolvePrimaryWarehouseId,
  sortWarehouseAvailabilityForReservation,
  type WarehouseAvailability,
} from '../primaryWarehousePolicy'
import { Warehouse } from '../../data/entities'

const findOneWithDecryptionMock = jest.mocked(findOneWithDecryption)
const findWithDecryptionMock = jest.mocked(findWithDecryption)

describe('primary warehouse reservation policy', () => {
  beforeEach(() => {
    findOneWithDecryptionMock.mockReset()
    findWithDecryptionMock.mockReset()
  })

  it('resolvePrimaryWarehouseId returns the active primary warehouse id', async () => {
    findOneWithDecryptionMock.mockResolvedValue({ id: 'warehouse-primary' } as Warehouse)

    await expect(
      resolvePrimaryWarehouseId({} as never, { tenantId: 'tenant-1', organizationId: 'org-1' }),
    ).resolves.toBe('warehouse-primary')

    expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
      {},
      Warehouse,
      {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        isPrimary: true,
        isActive: true,
        deletedAt: null,
      },
      undefined,
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
  })

  it('resolvePrimaryWarehouseId returns null when only another tenant has a primary warehouse for the organization', async () => {
    findOneWithDecryptionMock.mockImplementation(async (_em, _entity, where) => {
      const filter = where as Record<string, unknown>
      const stored = { id: 'warehouse-foreign', tenantId: 'tenant-2', organizationId: 'org-1', isPrimary: true, isActive: true, deletedAt: null }
      const matches = Object.entries(filter).every(([key, value]) => (stored as Record<string, unknown>)[key] === value)
      return matches ? (stored as unknown as Warehouse) : null
    })

    await expect(
      resolvePrimaryWarehouseId({} as never, { tenantId: 'tenant-1', organizationId: 'org-1' }),
    ).resolves.toBeNull()
  })

  it('resolvePrimaryWarehouseId returns null when no primary warehouse exists', async () => {
    findOneWithDecryptionMock.mockResolvedValue(null)

    await expect(
      resolvePrimaryWarehouseId({} as never, { tenantId: 'tenant-1', organizationId: 'org-1' }),
    ).resolves.toBeNull()
  })

  it('prefers the primary warehouse before higher-availability secondary warehouses', () => {
    const primaryWarehouseId = 'warehouse-primary'
    const availability: WarehouseAvailability[] = [
      { warehouseId: 'warehouse-secondary', available: 100 },
      { warehouseId: primaryWarehouseId, available: 5 },
    ]

    expect(
      sortWarehouseAvailabilityForReservation(availability, primaryWarehouseId).map((entry) => entry.warehouseId),
    ).toEqual([primaryWarehouseId, 'warehouse-secondary'])
  })

  it('falls back to availability ordering when no primary warehouse is configured', () => {
    const availability: WarehouseAvailability[] = [
      { warehouseId: 'warehouse-a', available: 10 },
      { warehouseId: 'warehouse-b', available: 25 },
    ]

    expect(sortWarehouseAvailabilityForReservation(availability, null).map((entry) => entry.warehouseId)).toEqual([
      'warehouse-b',
      'warehouse-a',
    ])
  })
})

describe('primary warehouse address lookup', () => {
  const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
  const fullAddress = { addressLine1: 'ul. Długa 1', city: 'Kraków', postalCode: '31-147', country: 'PL' }

  beforeEach(() => {
    findOneWithDecryptionMock.mockReset()
  })

  it('reads only the active primary warehouse of the tenant and organization', async () => {
    findOneWithDecryptionMock.mockResolvedValue({ id: 'warehouse-primary', ...fullAddress } as Warehouse)

    await getPrimaryWarehouseAddress({} as never, scope)

    expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
      {},
      Warehouse,
      { tenantId: 'tenant-1', organizationId: 'org-1', isPrimary: true, isActive: true, deletedAt: null },
      undefined,
      scope,
    )
  })

  it('returns the full address of the primary warehouse', async () => {
    findOneWithDecryptionMock.mockResolvedValue({ id: 'warehouse-primary', name: 'Main', ...fullAddress } as Warehouse)

    await expect(getPrimaryWarehouseAddress({} as never, scope)).resolves.toEqual(fullAddress)
  })

  it('returns null when no primary warehouse exists', async () => {
    findOneWithDecryptionMock.mockResolvedValue(null)

    await expect(getPrimaryWarehouseAddress({} as never, scope)).resolves.toBeNull()
  })

  it('returns null for an inactive primary or another tenant\'s primary, which the scoped filter never matches', async () => {
    findOneWithDecryptionMock.mockImplementation(async (_em, _entity, where) => {
      const filter = where as Record<string, unknown>
      const stored = { id: 'warehouse-primary', tenantId: 'tenant-2', organizationId: 'org-1', isPrimary: true, isActive: false, ...fullAddress }
      const matches = Object.entries(filter).every(([key, value]) =>
        key === 'deletedAt' ? true : (stored as Record<string, unknown>)[key] === value,
      )
      return matches ? (stored as unknown as Warehouse) : null
    })

    await expect(getPrimaryWarehouseAddress({} as never, scope)).resolves.toBeNull()
    await expect(getPrimaryWarehouseAddress({} as never, { tenantId: 'tenant-2', organizationId: 'org-1' })).resolves.toBeNull()
  })

  it.each(['addressLine1', 'city', 'postalCode', 'country'] as const)(
    'returns null when %s is missing or blank',
    async (field) => {
      findOneWithDecryptionMock.mockResolvedValueOnce({ id: 'warehouse-primary', ...fullAddress, [field]: null } as Warehouse)
      await expect(getPrimaryWarehouseAddress({} as never, scope)).resolves.toBeNull()
      findOneWithDecryptionMock.mockResolvedValueOnce({ id: 'warehouse-primary', ...fullAddress, [field]: '   ' } as Warehouse)
      await expect(getPrimaryWarehouseAddress({} as never, scope)).resolves.toBeNull()
    },
  )

  it('trims the returned fields', async () => {
    findOneWithDecryptionMock.mockResolvedValue({ id: 'warehouse-primary', ...fullAddress, city: '  Kraków ' } as Warehouse)

    await expect(getPrimaryWarehouseAddress({} as never, scope)).resolves.toEqual(fullAddress)
  })

  it('the lookup service reads through the entity manager it was built with', async () => {
    findOneWithDecryptionMock.mockResolvedValue({ id: 'warehouse-primary', ...fullAddress } as Warehouse)
    const em = { marker: 'request-em' }

    const service = createWmsWarehouseLookupService(em as never)

    await expect(service.getPrimaryWarehouseAddress(scope)).resolves.toEqual(fullAddress)
    expect(findOneWithDecryptionMock.mock.calls[0][0]).toBe(em)
  })
})
