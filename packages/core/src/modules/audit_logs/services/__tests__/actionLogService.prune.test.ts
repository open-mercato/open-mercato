import type { EntityManager } from '@mikro-orm/postgresql'
import { encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  isEncryptedActionLogEnvelope,
  isProtectedActionLogCommandId,
  isProtectedActionLogResourceKind,
} from '../../lib/retentionEvidence'
import { ActionLogService } from '../actionLogService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '99999999-9999-4999-8999-999999999999'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const CUTOFF = new Date('2026-09-01T00:00:00.000Z')

type MockRow = {
  id: string
  tenant_id?: string | null
  organization_id?: string | null
  command_id: string | null
  resource_kind?: string | null
  created_at?: Date | string | null
  created_at_text?: string | null
}

function createPruneMockEm(options: {
  selectPages?: MockRow[][]
  deleteRows?: number
} = {}) {
  const selectPages = [...(options.selectPages ?? [[]])]
  const deletes: Array<{ wheres: Array<unknown[]> }> = []
  const selectCalls: Array<{ wheres: Array<unknown[]>; limit?: number }> = []

  const makeSelectChain = () => {
    const call: { wheres: Array<unknown[]>; limit?: number } = { wheres: [] }
    selectCalls.push(call)
    const chain: Record<string, any> = {
      select: jest.fn(() => chain),
      where: jest.fn((...args: unknown[]) => {
        call.wheres.push(args)
        return chain
      }),
      orderBy: jest.fn(() => chain),
      limit: jest.fn((value: number) => {
        call.limit = value
        return chain
      }),
      execute: jest.fn(async () => selectPages.shift() ?? []),
    }
    return chain
  }

  const makeDeleteChain = () => {
    const record = { wheres: [] as Array<unknown[]> }
    deletes.push(record)
    const chain: Record<string, any> = {
      where: jest.fn((...args: unknown[]) => {
        record.wheres.push(args)
        return chain
      }),
      executeTakeFirst: jest.fn(async () => ({
        numDeletedRows: BigInt(options.deleteRows ?? (record.wheres.find((w) => w[0] === 'id')?.[2] as string[] | undefined)?.length ?? 0),
      })),
    }
    return chain
  }

  const kysely = {
    selectFrom: jest.fn(() => makeSelectChain()),
    deleteFrom: jest.fn(() => makeDeleteChain()),
  }

  const em = {
    getKysely: jest.fn(() => kysely),
  }

  return {
    em: em as unknown as EntityManager,
    kysely,
    deletes,
    selectCalls,
  }
}

describe('retentionEvidence predicates', () => {
  it('identifies protected DSR/privacy command IDs and leaves ordinary commands prunable', () => {
    expect(isProtectedActionLogCommandId('privacy.requests.close')).toBe(true)
    expect(isProtectedActionLogCommandId('privacy.retention.run')).toBe(true)
    expect(isProtectedActionLogCommandId('privacy.tenant.purge')).toBe(true)
    expect(isProtectedActionLogCommandId('data_exit.subject.resolve')).toBe(true)
    expect(isProtectedActionLogCommandId('data_exit.subject.export')).toBe(true)
    expect(isProtectedActionLogCommandId('data_exit.subject_erasure.completed')).toBe(true)
    expect(isProtectedActionLogCommandId('data_exit.subject_erasure.requested')).toBe(true)

    expect(isProtectedActionLogCommandId('customers.people.update')).toBe(false)
    expect(isProtectedActionLogCommandId('sales.orders.update')).toBe(false)
    expect(isProtectedActionLogCommandId('data.export')).toBe(false)
    expect(isProtectedActionLogCommandId('data_exit.part.download')).toBe(false)
    expect(isProtectedActionLogCommandId('privacy_custom.action')).toBe(false)
    expect(isProtectedActionLogCommandId('')).toBe(false)
    expect(isProtectedActionLogCommandId(null)).toBe(false)
  })

  it('identifies protected DSR/privacy resource kinds', () => {
    expect(isProtectedActionLogResourceKind('privacy.request')).toBe(true)
    expect(isProtectedActionLogResourceKind('privacy.retention_operation')).toBe(true)
    expect(isProtectedActionLogResourceKind('privacy.retention_settings')).toBe(true)
    expect(isProtectedActionLogResourceKind('data_exit.subject_export')).toBe(true)
    expect(isProtectedActionLogResourceKind('data_exit.subject_erasure')).toBe(true)
    expect(isProtectedActionLogResourceKind('data_exit.subject.batch')).toBe(true)

    expect(isProtectedActionLogResourceKind('customers.person')).toBe(false)
    expect(isProtectedActionLogResourceKind('data_exit.run')).toBe(false)
    expect(isProtectedActionLogResourceKind(null)).toBe(false)
    expect(isProtectedActionLogResourceKind(undefined)).toBe(false)
  })

  it('detects real AES-GCM envelopes and synthetic/malformed versioned envelopes', () => {
    const dek = generateDek()
    const realCiphertext = encryptWithAesGcm('privacy.requests.close', dek).value
    expect(isEncryptedActionLogEnvelope(realCiphertext)).toBe(true)
    expect(isEncryptedActionLogEnvelope('iv:cipher:tag:v1')).toBe(true)
    expect(isEncryptedActionLogEnvelope('a:b:c:v2')).toBe(true)

    expect(isEncryptedActionLogEnvelope('customers.people.update')).toBe(false)
    expect(isEncryptedActionLogEnvelope('privacy.requests.close')).toBe(false)
    expect(isEncryptedActionLogEnvelope('data_exit.subject.export')).toBe(false)
    expect(isEncryptedActionLogEnvelope('')).toBe(false)
    expect(isEncryptedActionLogEnvelope(null)).toBe(false)
  })
})

describe('ActionLogService.pruneExpiredActionLogs', () => {
  const previousToggle = process.env.TENANT_DATA_ENCRYPTION

  afterEach(() => {
    if (previousToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = previousToggle
  })

  it('returns zero and skips querying on invalid scope, cutoff, or limit', async () => {
    const { em, kysely } = createPruneMockEm()
    const service = new ActionLogService(em)

    await expect(service.pruneExpiredActionLogs({ tenantId: '' }, CUTOFF, { dryRun: false, limit: 10 })).resolves.toEqual({
      deleted: 0,
      anonymized: 0,
      done: true,
    })
    await expect(service.pruneExpiredActionLogs({ tenantId: TENANT_ID }, CUTOFF, { dryRun: false, limit: 0 })).resolves.toEqual({
      deleted: 0,
      anonymized: 0,
      done: true,
    })
    await expect(
      service.pruneExpiredActionLogs({ tenantId: TENANT_ID }, new Date('invalid'), { dryRun: false, limit: 10 }),
    ).resolves.toEqual({
      deleted: 0,
      anonymized: 0,
      done: true,
    })
    expect(kysely.selectFrom).not.toHaveBeenCalled()
  })

  it('decrypts encrypted command_id once per tenant DEK, deletes ordinary rows, and protects DSR rows', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const dek = generateDek()
    const olderDek = generateDek()
    const getReadDeks = jest.fn(async () => [
      { key: dek, fetchedAt: Date.now() },
      { key: olderDek, fetchedAt: Date.now() },
    ])
    const encryption = {
      isEnabled: () => true,
      getReadDeks,
    } as unknown as TenantDataEncryptionService

    const rows: MockRow[] = [
      {
        id: 'log-dsr-privacy',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        command_id: encryptWithAesGcm('privacy.requests.close', dek).value,
        resource_kind: null,
        created_at: new Date('2026-01-01T00:00:00.000Z'),
      },
      {
        id: 'log-dsr-export',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        command_id: encryptWithAesGcm('data_exit.subject.export', olderDek).value,
        resource_kind: null,
        created_at: new Date('2026-01-02T00:00:00.000Z'),
      },
      {
        id: 'log-dsr-erasure',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        command_id: encryptWithAesGcm('data_exit.subject_erasure.completed', dek).value,
        resource_kind: null,
        created_at: new Date('2026-01-03T00:00:00.000Z'),
      },
      {
        id: 'log-ordinary-current',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        command_id: encryptWithAesGcm('customers.people.update', dek).value,
        resource_kind: 'customers.person',
        created_at: new Date('2026-01-04T00:00:00.000Z'),
      },
      {
        id: 'log-ordinary-rotated',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        command_id: encryptWithAesGcm('sales.orders.update', olderDek).value,
        resource_kind: 'sales.order',
        created_at: new Date('2026-01-05T00:00:00.000Z'),
      },
    ]

    const { em, deletes } = createPruneMockEm({ selectPages: [rows] })
    const service = new ActionLogService(em, encryption)

    const result = await service.pruneExpiredActionLogs(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      CUTOFF,
      { dryRun: false, limit: 10 },
    )

    expect(result).toEqual({ deleted: 2, anonymized: 0, done: true })
    expect(getReadDeks).toHaveBeenCalledTimes(1)
    expect(getReadDeks).toHaveBeenCalledWith(TENANT_ID)
    expect(deletes).toHaveLength(1)
    expect(deletes[0].wheres).toEqual(
      expect.arrayContaining([
        ['id', 'in', ['log-ordinary-current', 'log-ordinary-rotated']],
        ['tenant_id', '=', TENANT_ID],
        ['execution_state', 'not in', ['undoing', 'redoing']],
        ['organization_id', '=', ORG_ID],
      ]),
    )
  })

  it('fails closed on historical encrypted rows when encryption is disabled, while pruning plaintext ordinary rows', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    const dek = generateDek()
    const rows: MockRow[] = [
      {
        id: 'log-historical-encrypted',
        tenant_id: TENANT_ID,
        command_id: encryptWithAesGcm('customers.people.update', dek).value,
        resource_kind: 'customers.person',
      },
      {
        id: 'log-plaintext-dsr',
        tenant_id: TENANT_ID,
        command_id: 'data_exit.subject.resolve',
        resource_kind: null,
      },
      {
        id: 'log-plaintext-ordinary',
        tenant_id: TENANT_ID,
        command_id: 'customers.people.update',
        resource_kind: 'customers.person',
      },
    ]

    const { em, deletes } = createPruneMockEm({ selectPages: [rows] })
    const service = new ActionLogService(em)

    const result = await service.pruneExpiredActionLogs(
      { tenantId: TENANT_ID },
      CUTOFF,
      { dryRun: false, limit: 10 },
    )

    expect(result).toEqual({ deleted: 1, anonymized: 0, done: true })
    expect(deletes[0].wheres).toContainEqual(['id', 'in', ['log-plaintext-ordinary']])
  })

  it('fails closed on unreadable wrong-key ciphertext, empty command_id, and cross-tenant rows', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const tenantDek = generateDek()
    const lostDek = generateDek()
    const encryption = {
      isEnabled: () => true,
      getReadDeks: jest.fn(async () => [{ key: tenantDek, fetchedAt: Date.now() }]),
      assertSealedReadAllowed: jest.fn(),
    } as unknown as TenantDataEncryptionService

    const rows: MockRow[] = [
      {
        id: 'log-wrong-key',
        tenant_id: TENANT_ID,
        command_id: encryptWithAesGcm('customers.people.update', lostDek).value,
        resource_kind: null,
      },
      {
        id: 'log-empty-cmd',
        tenant_id: TENANT_ID,
        command_id: '   ',
        resource_kind: null,
      },
      {
        id: 'log-foreign-tenant',
        tenant_id: OTHER_TENANT_ID,
        command_id: 'customers.people.update',
        resource_kind: null,
      },
      {
        id: 'log-protected-kind',
        tenant_id: TENANT_ID,
        command_id: 'custom.wrapper.command',
        resource_kind: 'data_exit.subject_erasure',
      },
      {
        id: 'log-readable-ordinary',
        tenant_id: TENANT_ID,
        command_id: encryptWithAesGcm('customers.people.update', tenantDek).value,
        resource_kind: null,
      },
    ]

    const { em, deletes } = createPruneMockEm({ selectPages: [rows] })
    const service = new ActionLogService(em, encryption)

    const result = await service.pruneExpiredActionLogs(
      { tenantId: TENANT_ID },
      CUTOFF,
      { dryRun: false, limit: 10 },
    )

    expect(result).toEqual({ deleted: 1, anonymized: 0, done: true })
    expect(deletes[0].wheres).toContainEqual(['id', 'in', ['log-readable-ordinary']])
  })

  it('rethrows EncryptionUnavailableError during a KMS outage before executing any delete', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const unavailable = new EncryptionUnavailableError()
    const encryption = {
      isEnabled: () => true,
      getReadDeks: jest.fn().mockRejectedValue(unavailable),
    } as unknown as TenantDataEncryptionService

    const rows: MockRow[] = [
      {
        id: 'log-plaintext-first',
        tenant_id: TENANT_ID,
        command_id: 'customers.people.update',
        resource_kind: null,
      },
      {
        id: 'log-encrypted-second',
        tenant_id: TENANT_ID,
        command_id: 'iv:cipher:tag:v1',
        resource_kind: null,
      },
    ]

    const { em, deletes } = createPruneMockEm({ selectPages: [rows] })
    const service = new ActionLogService(em, encryption)

    await expect(
      service.pruneExpiredActionLogs({ tenantId: TENANT_ID }, CUTOFF, { dryRun: false, limit: 10 }),
    ).rejects.toBe(unavailable)
    expect(deletes).toHaveLength(0)
  })

  it('reports telemetry and fails closed on unexpected non-KMS classification errors', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const boom = new Error('unexpected cipher runtime failure')
    const encryption = {
      isEnabled: () => true,
      getReadDeks: jest.fn().mockRejectedValue(boom),
    } as unknown as TenantDataEncryptionService

    const rows: MockRow[] = [
      {
        id: 'log-encrypted-boom',
        tenant_id: TENANT_ID,
        command_id: 'iv:cipher:tag:v1',
        resource_kind: null,
      },
    ]

    const reported: Array<[unknown, unknown]> = []
    const unregister = registerTelemetryErrorReporter((error, context) => {
      reported.push([error, context])
    })
    try {
      const { em, deletes } = createPruneMockEm({ selectPages: [rows] })
      const service = new ActionLogService(em, encryption)
      const result = await service.pruneExpiredActionLogs(
        { tenantId: TENANT_ID },
        CUTOFF,
        { dryRun: false, limit: 10 },
      )
      expect(result).toEqual({ deleted: 0, anonymized: 0, done: true })
      expect(deletes).toHaveLength(0)
      expect(reported).toEqual([[boom, { module: 'audit_logs', code: 'audit_logs.prune_classification_failed' }]])
    } finally {
      unregister()
    }
  })

  it('falls back to decryptEntityPayload when getReadDeks returns no keys', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const decryptEntityPayload = jest.fn(async (_entityId: string, payload: Record<string, unknown>) => ({
      commandId: payload.command_id === 'iv:dsr:tag:v1' ? 'privacy.retention.run' : 'customers.people.update',
    }))
    const encryption = {
      isEnabled: () => true,
      getReadDeks: jest.fn(async () => []),
      decryptEntityPayload,
    } as unknown as TenantDataEncryptionService

    const rows: MockRow[] = [
      { id: 'log-dsr', tenant_id: TENANT_ID, command_id: 'iv:dsr:tag:v1', resource_kind: null },
      { id: 'log-ord', tenant_id: TENANT_ID, command_id: 'iv:ord:tag:v1', resource_kind: null },
    ]

    const { em, deletes } = createPruneMockEm({ selectPages: [rows] })
    const service = new ActionLogService(em, encryption)

    const result = await service.pruneExpiredActionLogs(
      { tenantId: TENANT_ID },
      CUTOFF,
      { dryRun: false, limit: 10 },
    )

    expect(result).toEqual({ deleted: 1, anonymized: 0, done: true })
    expect(deletes[0].wheres).toContainEqual(['id', 'in', ['log-ord']])
    expect(decryptEntityPayload).toHaveBeenCalledTimes(2)
  })

  it('advances cursor across multiple pages of protected rows and reports exact dry-run/apply done boundaries', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const dek = generateDek()
    const encryption = {
      isEnabled: () => true,
      getReadDeks: jest.fn(async () => [{ key: dek, fetchedAt: Date.now() }]),
    } as unknown as TenantDataEncryptionService

    const page1: MockRow[] = Array.from({ length: 100 }, (_, index) => ({
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      tenant_id: TENANT_ID,
      command_id: encryptWithAesGcm('privacy.requests.close', dek).value,
      resource_kind: null,
      created_at: new Date(`2026-01-01T00:00:${String(index % 60).padStart(2, '0')}.000Z`),
      created_at_text: `2026-01-01 00:00:${String(index % 60).padStart(2, '0')}.${String(index).padStart(6, '0')}+00`,
    }))
    const page2: MockRow[] = [
      {
        id: '00000000-0000-4000-8000-000000000201',
        tenant_id: TENANT_ID,
        command_id: encryptWithAesGcm('customers.people.update', dek).value,
        resource_kind: null,
        created_at: new Date('2026-01-02T00:00:00.000Z'),
        created_at_text: '2026-01-02 00:00:00.000001+00',
      },
      {
        id: '00000000-0000-4000-8000-000000000202',
        tenant_id: TENANT_ID,
        command_id: encryptWithAesGcm('sales.orders.update', dek).value,
        resource_kind: null,
        created_at: new Date('2026-01-02T00:00:01.000Z'),
        created_at_text: '2026-01-02 00:00:01.000001+00',
      },
    ]

    // Exact boundary: 2 prunable rows with limit = 2 -> done: true
    const dryMock = createPruneMockEm({ selectPages: [page1, page2] })
    const dryService = new ActionLogService(dryMock.em, encryption)
    const dryExact = await dryService.pruneExpiredActionLogs({ tenantId: TENANT_ID }, CUTOFF, { dryRun: true, limit: 2 })
    expect(dryExact).toEqual({ deleted: 2, anonymized: 0, done: true })
    expect(dryMock.deletes).toHaveLength(0)
    expect(dryMock.selectCalls).toHaveLength(2)

    // Overflow boundary: 2 prunable rows with limit = 1 -> done: false
    const applyMock = createPruneMockEm({ selectPages: [page1, page2] })
    const applyService = new ActionLogService(applyMock.em, encryption)
    const applyPartial = await applyService.pruneExpiredActionLogs({ tenantId: TENANT_ID }, CUTOFF, { dryRun: false, limit: 1 })
    expect(applyPartial).toEqual({ deleted: 1, anonymized: 0, done: false })
    expect(applyMock.deletes[0].wheres).toContainEqual(['id', 'in', ['00000000-0000-4000-8000-000000000201']])
  })
})

describe('ActionLogService.pruneExpiredTenantlessActionLogs', () => {
  it('returns zero on invalid cutoff or non-positive limit without querying', async () => {
    const { em, kysely } = createPruneMockEm()
    const service = new ActionLogService(em)

    await expect(service.pruneExpiredTenantlessActionLogs(new Date('invalid'), { dryRun: false, limit: 10 })).resolves.toEqual({
      deleted: 0,
      anonymized: 0,
      done: true,
    })
    await expect(service.pruneExpiredTenantlessActionLogs(CUTOFF, { dryRun: false, limit: 0 })).resolves.toEqual({
      deleted: 0,
      anonymized: 0,
      done: true,
    })
    expect(kysely.selectFrom).not.toHaveBeenCalled()
  })

  it('deletes ordinary tenant_id IS NULL rows while protecting DSR evidence, encrypted envelopes, and tenant-owned rows', async () => {
    const dek = generateDek()
    const rows: MockRow[] = [
      {
        id: 'null-ordinary-1',
        tenant_id: null,
        command_id: 'system.bootstrap.run',
        resource_kind: 'configs.setting',
        created_at: new Date('2025-01-01T00:00:00.000Z'),
      },
      {
        id: 'null-dsr-protected',
        tenant_id: null,
        command_id: 'privacy.retention.run',
        resource_kind: 'privacy.retention_operation',
        created_at: new Date('2025-01-02T00:00:00.000Z'),
      },
      {
        id: 'null-encrypted-fail-closed',
        tenant_id: null,
        command_id: encryptWithAesGcm('system.bootstrap.run', dek).value,
        resource_kind: null,
        created_at: new Date('2025-01-03T00:00:00.000Z'),
      },
      {
        id: 'unexpected-tenant-row',
        tenant_id: TENANT_ID,
        command_id: 'customers.people.update',
        resource_kind: 'customers.person',
        created_at: new Date('2025-01-04T00:00:00.000Z'),
      },
    ]

    const { em, selectCalls, deletes } = createPruneMockEm({ selectPages: [rows] })
    const service = new ActionLogService(em)

    const result = await service.pruneExpiredTenantlessActionLogs(CUTOFF, { dryRun: false, limit: 10 })

    expect(result).toEqual({ deleted: 1, anonymized: 0, done: true })
    expect(selectCalls[0].wheres).toContainEqual(['action_logs.tenant_id', 'is', null])
    expect(deletes).toHaveLength(1)
    expect(deletes[0].wheres).toEqual(
      expect.arrayContaining([
        ['id', 'in', ['null-ordinary-1']],
        ['tenant_id', 'is', null],
        ['execution_state', 'not in', ['undoing', 'redoing']],
      ]),
    )
  })

  it('supports dryRun without issuing delete queries', async () => {
    const { em, deletes } = createPruneMockEm({
      selectPages: [[
        {
          id: 'null-ordinary-dry',
          tenant_id: null,
          command_id: 'system.bootstrap.run',
          resource_kind: null,
          created_at: new Date('2025-01-01T00:00:00.000Z'),
        },
      ]],
    })
    const service = new ActionLogService(em)

    const result = await service.pruneExpiredTenantlessActionLogs(CUTOFF, { dryRun: true, limit: 10 })
    expect(result).toEqual({ deleted: 1, anonymized: 0, done: true })
    expect(deletes).toHaveLength(0)
  })

  it('bounds page scanning across multiple pages of unreadable rows and resumes from cursor to delete an eligible row', async () => {
    const dek = generateDek()
    const makeUnreadablePage = (pageOffset: number): MockRow[] =>
      Array.from({ length: 100 }, (_, index) => {
        const seq = pageOffset * 100 + index + 1
        return {
          id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
          tenant_id: null,
          command_id: encryptWithAesGcm('system.bootstrap.run', dek).value,
          resource_kind: null,
          created_at: new Date(`2025-01-01T00:${String(Math.floor(seq / 60)).padStart(2, '0')}:${String(seq % 60).padStart(2, '0')}.000Z`),
          created_at_text: `2025-01-01 00:${String(Math.floor(seq / 60)).padStart(2, '0')}:${String(seq % 60).padStart(2, '0')}.${String(seq).padStart(6, '0')}+00`,
        }
      })

    const page1 = makeUnreadablePage(0)
    const page2 = makeUnreadablePage(1)
    const page3: MockRow[] = [
      {
        id: '00000000-0000-4000-8000-000000000301',
        tenant_id: null,
        command_id: 'system.bootstrap.run',
        resource_kind: 'configs.setting',
        created_at: new Date('2025-01-02T00:00:00.000Z'),
        created_at_text: '2025-01-02 00:00:00.000001+00',
      },
    ]

    const { em, selectCalls, deletes } = createPruneMockEm({ selectPages: [page1, page2, page3] })
    const service = new ActionLogService(em)

    // First call is bounded to maxScanPages: 2 — stops after scanning 2 pages of unreadable rows and returns a cursor
    const first = await service.pruneExpiredTenantlessActionLogs(CUTOFF, {
      dryRun: false,
      limit: 10,
      maxScanPages: 2,
    })
    expect(first.deleted).toBe(0)
    expect(first.done).toBe(false)
    expect(first.nextCursor).toEqual({
      id: page2[page2.length - 1].id,
      createdAt: page2[page2.length - 1].created_at instanceof Date ? page2[page2.length - 1].created_at.toISOString() : null,
      createdAtText: page2[page2.length - 1].created_at_text,
    })
    expect(selectCalls).toHaveLength(2)
    expect(deletes).toHaveLength(0)

    // Second call resumes from nextCursor, scans page 3, deletes the eligible row, and completes
    const second = await service.pruneExpiredTenantlessActionLogs(CUTOFF, {
      dryRun: false,
      limit: 10,
      maxScanPages: 2,
      cursor: first.nextCursor,
    })
    expect(second).toEqual({ deleted: 1, anonymized: 0, done: true })
    expect(selectCalls).toHaveLength(3)
    expect(deletes).toHaveLength(1)
    expect(deletes[0].wheres).toContainEqual(['id', 'in', ['00000000-0000-4000-8000-000000000301']])
  })

  it('stops scanning tenantless pages when deadlineMs is reached and returns a resumable cursor', async () => {
    const dek = generateDek()
    const makeUnreadablePage = (pageOffset: number): MockRow[] =>
      Array.from({ length: 100 }, (_, index) => {
        const seq = pageOffset * 100 + index + 1
        return {
          id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
          tenant_id: null,
          command_id: encryptWithAesGcm('system.bootstrap.run', dek).value,
          resource_kind: null,
          created_at: new Date('2025-01-01T00:00:00.000Z'),
          created_at_text: `2025-01-01 00:00:00.${String(seq).padStart(6, '0')}+00`,
        }
      })

    let nowMs = 1_000
    const { em, selectCalls } = createPruneMockEm({
      selectPages: [makeUnreadablePage(0), makeUnreadablePage(1)],
    })
    const service = new ActionLogService(em)

    const result = await service.pruneExpiredTenantlessActionLogs(CUTOFF, {
      dryRun: false,
      limit: 10,
      maxScanPages: 10,
      deadlineMs: 1_050,
      clock: () => {
        nowMs += 60
        return nowMs
      },
    })

    expect(result.deleted).toBe(0)
    expect(result.done).toBe(false)
    expect(result.nextCursor?.id).toBe('00000000-0000-4000-8000-000000000100')
    expect(selectCalls).toHaveLength(1)
  })
})
