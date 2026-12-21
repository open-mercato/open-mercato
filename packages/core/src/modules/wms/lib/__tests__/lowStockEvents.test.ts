import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { InventoryBalance, ProductInventoryProfile } from '../../data/entities'
import { emitLowStockEventSafely } from '../lowStockEvents'

const mockFindOne = jest.fn()
const mockFind = jest.fn()
const mockEmit = jest.fn()
const mockReportError = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
  findWithDecryption: (...args: unknown[]) => mockFind(...args),
}))
jest.mock('../../events', () => ({
  emitWmsEvent: (...args: unknown[]) => mockEmit(...args),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
const context = {
  auth: { sub: 'user-1', tenantId: scope.tenantId, orgId: scope.organizationId },
  selectedOrganizationId: scope.organizationId,
  organizationIds: [scope.organizationId],
  organizationScope: null,
} as unknown as CommandRuntimeContext
const manager = {
  getConnection: () => ({ execute: jest.fn(async () => []) }),
  getTransactionContext: () => undefined,
} as unknown as EntityManager

function balance(overrides: Record<string, unknown> = {}) {
  return {
    ...scope, catalogVariantId: 'variant-1', quantityOnHand: '5', quantityReserved: '1', quantityAllocated: '1',
    location: { type: 'bin' }, lot: null, ...overrides,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockFindOne.mockResolvedValue({ ...scope, reorderPoint: '4', safetyStock: '2' })
  mockFind.mockResolvedValue([balance()])
  mockEmit.mockResolvedValue(undefined)
})

it('loads the real helper and scopes low-stock reads and events', async () => {
  expect(typeof emitLowStockEventSafely).toBe('function')
  await emitLowStockEventSafely(manager, context, scope, 'variant-1')
  expect(mockFindOne).toHaveBeenCalledWith(manager, ProductInventoryProfile, {
    ...scope, catalogVariantId: 'variant-1', deletedAt: null,
  }, undefined, scope)
  expect(mockFind).toHaveBeenCalledWith(manager, InventoryBalance, {
    ...scope, catalogVariantId: 'variant-1', deletedAt: null,
  }, { populate: ['lot', 'location'] }, scope)
  expect(mockEmit).toHaveBeenCalledWith('wms.inventory.low_stock', {
    id: 'variant-1', catalogVariantId: 'variant-1', availableQuantity: '3', reorderPoint: '4', safetyStock: '2',
    state: 'below_reorder_point', ...scope,
  })
})

it('does not count staging stock or deleted, held and expired lots', async () => {
  mockFind.mockResolvedValue([
    balance(),
    balance({ location: { type: 'staging' }, quantityOnHand: '100' }),
    balance({ lot: { status: 'hold' }, quantityOnHand: '100' }),
    balance({ lot: { status: 'available', deletedAt: new Date() }, quantityOnHand: '100' }),
    balance({ lot: { status: 'available', expiresAt: new Date(0) }, quantityOnHand: '100' }),
  ])
  await emitLowStockEventSafely(manager, context, scope, 'variant-1')
  expect(mockEmit).toHaveBeenCalledWith('wms.inventory.low_stock', expect.objectContaining({ availableQuantity: '3' }))
})

it('skips events when stock is above the reorder point or no profile exists', async () => {
  mockFind.mockResolvedValue([balance({ quantityOnHand: '20' })])
  await emitLowStockEventSafely(manager, context, scope, 'variant-1')
  expect(mockEmit).not.toHaveBeenCalled()
  mockFindOne.mockResolvedValue(null)
  mockFind.mockClear()
  await emitLowStockEventSafely(manager, context, scope, 'variant-1')
  expect(mockFind).not.toHaveBeenCalled()
  expect(mockEmit).not.toHaveBeenCalled()
})

it.each([
  { tenantId: 'other-tenant' },
  { organizationId: 'other-org' },
])('rejects balances outside the actor scope without emitting: %j', async (foreign) => {
  mockFind.mockResolvedValue([balance(foreign)])
  await expect(emitLowStockEventSafely(manager, context, scope, 'variant-1')).resolves.toBeUndefined()
  expect(mockEmit).not.toHaveBeenCalled()
  expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), { module: 'wms', code: 'wms.low_stock_check_failed' })
})

it('reports an event failure without turning committed writes into a retryable failure', async () => {
  const failure = new Error('[internal] event unavailable')
  mockEmit.mockRejectedValueOnce(failure)
  await expect(emitLowStockEventSafely(manager, context, scope, 'variant-1')).resolves.toBeUndefined()
  expect(mockReportError).toHaveBeenCalledWith(failure, { module: 'wms', code: 'wms.low_stock_check_failed' })
})
