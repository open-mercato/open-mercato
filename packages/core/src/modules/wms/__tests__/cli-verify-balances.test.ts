/** @jest-environment node */
import type { BalanceDriftRow, MissingBalanceRow } from '../lib/inventoryReconciliation'

const em = { name: 'em' }
const container = { resolve: jest.fn(() => em) }

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('../lib/inventoryReconciliation', () => ({
  findBalanceDiscrepancies: jest.fn(),
  repairBalanceDrift: jest.fn(),
}))

import commands from '../cli'
import { findBalanceDiscrepancies, repairBalanceDrift } from '../lib/inventoryReconciliation'

const verifyBalancesCommand = commands.find((command) => command.command === 'verify-balances')!
const baseArgs = ['--tenant', 'tenant-1', '--org', 'org-1']

const bucket = { warehouseId: 'warehouse-1', locationId: 'location-1', catalogVariantId: 'variant-1', lotId: null, serialNumber: null }

function makeDriftRow(balanceId: string): BalanceDriftRow {
  return { balanceId, bucket, storedOnHand: 8, expectedOnHand: 10, storedReserved: 0, expectedReserved: 0, storedAllocated: 0, expectedAllocated: 0 }
}

function makeMissingRow(): MissingBalanceRow {
  return { balanceId: null, bucket, storedOnHand: 0, expectedOnHand: 10, storedReserved: 0, expectedReserved: 0, storedAllocated: 0, expectedAllocated: 0 }
}

function loggedLines(): string[] {
  return jest.mocked(console.log).mock.calls.map((call) => String(call[0]))
}

describe('mercato wms verify-balances', () => {
  beforeEach(() => {
    jest.mocked(findBalanceDiscrepancies).mockReset()
    jest.mocked(repairBalanceDrift).mockReset()
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('does not offer or run --repair when every drift row lacks a balance row', async () => {
    jest.mocked(findBalanceDiscrepancies).mockResolvedValue({ driftRows: [], missingRows: [makeMissingRow()] })

    await verifyBalancesCommand.run([...baseArgs, '--repair'])

    expect(repairBalanceDrift).not.toHaveBeenCalled()
    const lines = loggedLines()
    expect(lines).toContainEqual(expect.stringContaining('1 bucket(s) have ledger stock but no live balance row'))
    expect(lines.some((line) => line.includes('--repair to apply') || line.includes('Repaired'))).toBe(false)
  })

  it('reports missing rows and offers --repair for the repairable ones', async () => {
    jest.mocked(findBalanceDiscrepancies).mockResolvedValue({ driftRows: [makeDriftRow('balance-1')], missingRows: [makeMissingRow()] })

    await verifyBalancesCommand.run(baseArgs)

    expect(repairBalanceDrift).not.toHaveBeenCalled()
    const lines = loggedLines()
    expect(lines).toContainEqual(expect.stringContaining('1 bucket(s) have ledger stock but no live balance row'))
    expect(lines).toContain('Run again with --repair to apply expected values to stored balances.')
  })

  it('counts rows skipped by the repair separately from buckets without a balance row', async () => {
    const driftRows = [makeDriftRow('balance-1'), makeDriftRow('balance-2')]
    jest.mocked(findBalanceDiscrepancies).mockResolvedValue({ driftRows, missingRows: [makeMissingRow()] })
    jest.mocked(repairBalanceDrift).mockResolvedValue(1)

    await verifyBalancesCommand.run([...baseArgs, '--repair'])

    expect(repairBalanceDrift).toHaveBeenCalledWith(em, { tenantId: 'tenant-1', organizationId: 'org-1' }, driftRows)
    const lines = loggedLines()
    expect(lines).toContain('🔧 Repaired 1 balance row(s).')
    expect(lines).toContainEqual(expect.stringContaining('Skipped 1 balance row(s) that changed or were removed since the scan'))
  })
})
