import type { EntityManager } from '@mikro-orm/postgresql'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
} from 'kysely'
import { testScope } from '@open-mercato/shared/lib/testing/readScope'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import { ActionLogService } from '../actionLogService'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const CIPHERTEXT = 'iv:payload:tag:v1'

function listService(decryptEntityPayload: jest.Mock) {
  const rows = [{ id: 'log-1', tenantId, organizationId, changesJson: CIPHERTEXT }]
  const selectFrom = jest.fn(() => {
    const builder: Record<string, unknown> = {}
    for (const method of ['selectAll', 'select', 'clearSelect', 'clearOrderBy', 'orderBy', 'limit', 'offset', 'leftJoin', 'where']) {
      builder[method] = () => builder
    }
    builder.execute = async () => rows
    builder.executeTakeFirst = async () => ({ count: '1' })
    return builder
  })
  const find = jest.fn(async () => rows.map((row) => ({ ...row })))
  const encryption = { isEnabled: () => true, getReadDeks: async () => [], decryptEntityPayload }
  return new ActionLogService({ getKysely: () => ({ selectFrom }), find } as never, encryption as never)
}

function historyService(encryption: Partial<TenantDataEncryptionService>) {
  const executeQuery = jest.fn<Promise<{ rows: object[] }>, [CompiledQuery]>().mockResolvedValue({
    rows: [{
      id: 'log-1',
      tenant_id: tenantId,
      organization_id: organizationId,
      actor_user_id: null,
      created_at: new Date('2026-12-01T10:00:00.000Z'),
      changes_json: CIPHERTEXT,
      snapshot_before: null,
      snapshot_after: null,
    }],
  })
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery }) as unknown as DatabaseConnection
  const db = new Kysely({
    dialect: {
      createDriver: () => driver,
      createAdapter: () => new PostgresAdapter(),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createIntrospector: (database) => new PostgresIntrospector(database),
    },
  })
  return new ActionLogService({ getKysely: () => db } as unknown as EntityManager, encryption as TenantDataEncryptionService)
}

const scope = testScope({ kind: 'tenant', tenantId, organizations: { kind: 'all' } })
const history = { tenantId, resourceKind: 'sales.quote', resourceId: 'quote-1', organization: { mode: 'exact', organizationId } as const }

describe('ActionLogService during a key outage (D37)', () => {
  const previousToggle = process.env.TENANT_DATA_ENCRYPTION

  beforeAll(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterAll(() => {
    if (previousToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = previousToggle
  })

  it('decrypts an undo lookup without changing the managed snapshot', async () => {
    const managedEntry = { tenantId, organizationId, snapshotBefore: CIPHERTEXT }
    const plaintext = { label: 'previous value' }
    const encryption = {
      isEnabled: () => true,
      getReadDeks: async () => [],
      decryptEntityPayload: jest.fn().mockResolvedValue({ snapshotBefore: JSON.stringify(plaintext) }),
    }
    const em = { findOne: jest.fn().mockResolvedValue(managedEntry) }
    const service = new ActionLogService(em as unknown as EntityManager, encryption as unknown as TenantDataEncryptionService)

    await expect(service.findByUndoToken('undo-token')).resolves.toMatchObject({
      snapshotBefore: plaintext,
      snapshot_before: plaintext,
    })
    expect(managedEntry).toEqual({ tenantId, organizationId, snapshotBefore: CIPHERTEXT })
  })

  it('a list read rethrows EncryptionUnavailableError instead of returning the stored ciphertext', async () => {
    const unavailable = new EncryptionUnavailableError()
    const service = listService(jest.fn().mockRejectedValue(unavailable))

    await expect(service.listScoped(scope, { page: 1, pageSize: 10 })).rejects.toBe(unavailable)
  })

  it('a list read keeps the stored entry when decryption fails for another reason', async () => {
    const service = listService(jest.fn().mockRejectedValue(new Error('corrupt payload')))

    const result = await service.listScoped(scope, { page: 1, pageSize: 10 })

    expect(result.items.map((entry) => entry.id)).toEqual(['log-1'])
  })

  it('a history read rethrows EncryptionUnavailableError instead of answering with empty payloads', async () => {
    const unavailable = new EncryptionUnavailableError()
    const service = historyService({ isEnabled: () => true, getReadDeks: jest.fn().mockRejectedValue(unavailable) })

    await expect(service.findLatestResourceHistory(history)).rejects.toBe(unavailable)
  })

  it('a history read still answers with empty payloads for another decryption error', async () => {
    const service = historyService({ isEnabled: () => true, getReadDeks: jest.fn().mockRejectedValue(new Error('bad key')) })

    await expect(service.findLatestResourceHistory(history)).resolves.toMatchObject({
      id: 'log-1',
      changesJson: null,
      snapshotBefore: null,
      snapshotAfter: null,
    })
  })

  it('the projection backfill reports a key outage once per run and keeps counting the rows', async () => {
    const batches = [[
      { id: 'log-1', tenant_id: tenantId, organization_id: organizationId, created_at: new Date('2026-12-01T10:00:00.000Z') },
      { id: 'log-2', tenant_id: tenantId, organization_id: organizationId, created_at: new Date('2026-12-01T10:00:01.000Z') },
    ], []]
    const builder: Record<string, unknown> = {}
    for (const method of ['selectFrom', 'select', 'where', 'orderBy', 'limit']) builder[method] = () => builder
    builder.execute = async () => batches.shift() ?? []
    const service = new ActionLogService({ getKysely: () => builder } as unknown as EntityManager, {} as TenantDataEncryptionService)
    const unavailable = new EncryptionUnavailableError()
    jest.spyOn(service as unknown as { decryptEntryPayload: () => Promise<unknown> }, 'decryptEntryPayload').mockRejectedValue(unavailable)
    const reported: Array<[unknown, unknown]> = []
    const unregister = registerTelemetryErrorReporter((error, context) => { reported.push([error, context]) })
    const logged: string[] = []
    try {
      const result = await service.backfillProjections({ logger: (line: string) => logged.push(line) })
      expect(result).toMatchObject({ scanned: 2, errors: 2, updated: 0 })
    } finally {
      unregister()
    }
    expect(logged.filter((line) => line.includes('Failed for action log'))).toHaveLength(2)
    expect(reported).toEqual([[unavailable, { module: 'audit_logs', code: 'audit_logs.projection_backfill_encryption_unavailable' }]])
  })
})
