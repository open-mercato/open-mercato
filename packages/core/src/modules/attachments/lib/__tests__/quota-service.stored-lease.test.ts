/** @jest-environment node */

import { AttachmentQuotaService } from '../quota-service'

type LedgerRow = Record<string, unknown>
type Condition = { column: string; operator: string; value: unknown }

function toComparable(value: unknown): unknown {
  return value instanceof Date ? value.getTime() : value
}

function matches(row: LedgerRow, conditions: Condition[]): boolean {
  return conditions.every(({ column, operator, value }) => {
    const actual = toComparable(row[column])
    const expected = toComparable(value)
    if (operator === '=') return actual === expected
    if (operator === '!=') return actual !== expected
    if (operator === 'in') return (value as unknown[]).includes(actual)
    if (actual === null || actual === undefined) return false
    if (operator === '<=') return (actual as number) <= (expected as number)
    if (operator === '>=') return (actual as number) >= (expected as number)
    if (operator === '>') return (actual as number) > (expected as number)
    if (operator === '<') return (actual as number) < (expected as number)
    throw new Error(`[internal] unsupported operator ${operator}`)
  })
}

function createLedgerEntityManager(rows: LedgerRow[]) {
  const db = {
    updateTable: () => {
      const conditions: Condition[] = []
      let patch: Record<string, unknown> = {}
      const apply = async () => {
        const row = rows.find((candidate) => matches(candidate, conditions))
        if (!row) return undefined
        Object.assign(row, patch)
        return { ...row }
      }
      const query = {
        set: (values: Record<string, unknown>) => {
          patch = values
          return query
        },
        where: (column: string, operator: string, value: unknown) => {
          conditions.push({ column, operator, value })
          return query
        },
        returning: () => query,
        returningAll: () => query,
        executeTakeFirst: apply,
      }
      return query
    },
    deleteFrom: () => {
      const conditions: Condition[] = []
      const query = {
        where: (column: string, operator: string, value: unknown) => {
          conditions.push({ column, operator, value })
          return query
        },
        returning: () => query,
        execute: async () => {
          const index = rows.findIndex((candidate) => matches(candidate, conditions))
          if (index >= 0) rows.splice(index, 1)
        },
      }
      return query
    },
  }
  return { getKysely: () => db } as never
}

const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }

describe('AttachmentQuotaService stored-state lease', () => {
  afterEach(() => {
    jest.useRealTimers()
  })

  it('AC-1: a reservation that just reached stored is not claimable by quota recovery before completeStandalone', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-19T10:00:00.000Z') })
    const rows: LedgerRow[] = [
      {
        id: 'reservation-1',
        tenant_id: scope.tenantId,
        organization_id: scope.organizationId,
        reserved_bytes: 10,
        actual_bytes: null,
        status: 'storing',
        source: 'storage_service',
        storage_driver: 'local',
        partition_code: null,
        storage_path: 'uploads/file.txt',
        lease_token: 'upload-lease',
        upload_token_hash: 'hash',
        expires_at: new Date('2026-12-19T10:00:01.000Z'),
      },
    ]
    const service = new AttachmentQuotaService(createLedgerEntityManager(rows))

    await service.markStored('reservation-1', 'upload-lease')
    jest.setSystemTime(new Date('2026-12-19T10:00:02.000Z'))

    const claimed = await service.claimExpired('reservation-1', scope)

    expect(claimed).toBeNull()
    await expect(service.completeStandalone('reservation-1', 'upload-lease', 10)).resolves.toBeUndefined()
    expect(rows[0]?.status).toBe('committed')
  })
})
