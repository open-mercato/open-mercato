const warnMock = jest.fn()

jest.mock('../../logger', () => {
  const child = () => ({ debug: jest.fn(), info: jest.fn(), warn: warnMock, error: jest.fn(), child })
  return { createLogger: () => ({ debug: jest.fn(), info: jest.fn(), warn: warnMock, error: jest.fn(), child }) }
})

import { BasicQueryEngine } from '../engine'
import { SortDir } from '../types'
import { registerModules } from '../../i18n/server'
import {
  DECLINED_ENCRYPTED_SORT_LOG_MESSAGE,
  DECRYPT_REFUSAL_LOG_MESSAGE,
} from '../../encryption/decryptScope'

registerModules([] as any)

type FakeRow = Record<string, any>

function createFakeDb(rows: FakeRow[]) {
  const columns = ['id', 'tenant_id', 'organization_id', 'deleted_at', 'display_name'].map((column_name) => ({
    table_name: 'customer_entities',
    column_name,
  }))
  const build = (table: string) => {
    const state: any = { table, rows: table === 'customer_entities' ? rows : columns }
    const chain: any = new Proxy(
      {},
      {
        get(_target, prop: string) {
          if (prop === 'execute') return async () => state.rows.map((row: FakeRow) => ({ ...row }))
          if (prop === 'executeTakeFirst') return async () => ({ count: String(state.rows.length) })
          if (prop === 'then') return undefined
          return () => chain
        },
      },
    )
    return chain
  }
  return { selectFrom: (table: string) => build(table), fn: { count: () => ({ as: () => ({}) }) } }
}

describe('BasicQueryEngine aggregated decrypt-refusal warning (#5430)', () => {
  beforeEach(() => warnMock.mockClear())

  const engineFor = (rows: FakeRow[]) =>
    new BasicQueryEngine({} as any, () => createFakeDb(rows) as any, () => ({
      isEnabled: () => true,
      getEncryptedFieldNames: async () => ['display_name'],
      decryptEntityPayload: async () => ({ display_name: 'PLAINTEXT' }),
    }))

  const run = (rows: FakeRow[]) =>
    engineFor(rows).query('customers:customer_entity', {
      tenantId: 'tenant-a',
      fields: ['id', 'display_name'],
      page: { page: 1, pageSize: 10 },
    })

  const refusalWarnings = () => warnMock.mock.calls.filter(([message]) => message === DECRYPT_REFUSAL_LOG_MESSAGE)

  test('emits exactly one warning for a page containing several refused rows', async () => {
    await run([
      { id: '1', tenant_id: 'tenant-b', organization_id: 'org1', display_name: 'cipher-1' },
      { id: '2', tenant_id: 'tenant-c', organization_id: 'org1', display_name: 'cipher-2' },
      { id: '3', tenant_id: 'tenant-d', organization_id: 'org1', display_name: 'cipher-3' },
    ])
    const warnings = refusalWarnings()
    expect(warnings).toHaveLength(1)
    expect(warnings[0][1]).toEqual({
      entity: 'customers:customer_entity',
      refusedRows: 3,
      callerTenantId: 'tenant-a',
      rowTenantIds: ['tenant-b', 'tenant-c', 'tenant-d'],
    })
  })

  test('samples at most three distinct row tenant ids while counting them all', async () => {
    await run(
      ['tenant-b', 'tenant-c', 'tenant-d', 'tenant-e', 'tenant-f'].map((tenant, index) => ({
        id: String(index + 1),
        tenant_id: tenant,
        organization_id: 'org1',
        display_name: `cipher-${index}`,
      })),
    )
    const [, context] = refusalWarnings()[0]
    expect(context.refusedRows).toBe(5)
    expect(context.rowTenantIds).toHaveLength(3)
  })

  test('emits no warning when every row matches the caller tenant', async () => {
    await run([
      { id: '1', tenant_id: 'tenant-a', organization_id: 'org1', display_name: 'cipher-1' },
      { id: '2', tenant_id: 'tenant-a', organization_id: 'org1', display_name: 'cipher-2' },
    ])
    expect(refusalWarnings()).toHaveLength(0)
  })

  // The plaintext-sort path decrypts the candidate scan and then the page rows, so an unkeyed
  // counter tallied every surviving row twice and the count the docs promise was wrong.
  test('counts a refused row once even though the plaintext-sort path decrypts it twice', async () => {
    const rows = ['tenant-b', 'tenant-c', 'tenant-d'].map((tenant, index) => ({
      id: String(index + 1),
      tenant_id: tenant,
      organization_id: 'org1',
      display_name: `cipher-${index}`,
    }))
    await engineFor(rows).query('customers:customer_entity', {
      tenantId: 'tenant-a',
      fields: ['id', 'display_name'],
      sort: [{ field: 'display_name', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 10 },
    })
    const warnings = refusalWarnings()
    expect(warnings).toHaveLength(1)
    expect(warnings[0][1]).toMatchObject({ refusedRows: 3 })
  })

  test('the sort-candidate scan decrypts each row under its own scope and never opens a refused row (#11486)', async () => {
    const opened: Array<[string | null | undefined, string | null | undefined, unknown]> = []
    const engine = new BasicQueryEngine({} as any, () => createFakeDb([
      { id: '1', tenant_id: 'tenant-a', organization_id: 'org1', display_name: 'cipher-1' },
      { id: '2', tenant_id: 'tenant-a', organization_id: 'org2', display_name: 'cipher-2' },
      { id: '3', tenant_id: 'tenant-b', organization_id: 'org1', display_name: 'cipher-3' },
      { id: '4', tenant_id: null, organization_id: null, display_name: 'cipher-4' },
    ]) as any, () => ({
      isEnabled: () => true,
      getEncryptedFieldNames: async () => ['display_name'],
      decryptEntityPayload: async () => ({ display_name: 'PLAINTEXT' }),
      createFieldDecryptor: async (_entityId, tenantId, organizationId) => ({
        decrypt: (payload) => {
          opened.push([tenantId, organizationId, payload.id])
          return { payload: { display_name: 'PLAINTEXT' }, needsSlowPath: false }
        },
      }),
    }))
    const result = await engine.query<{ id: string; display_name: string }>('customers:customer_entity', {
      tenantId: 'tenant-a',
      fields: ['id', 'display_name'],
      sort: [{ field: 'display_name', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 10 },
    })
    expect(opened).toEqual([
      ['tenant-a', 'org1', '1'],
      ['tenant-a', 'org2', '2'],
      ['tenant-a', null, '4'],
    ])
    expect(result.items.find((item) => item.id === '3')?.display_name).toBe('cipher-3')
    expect(refusalWarnings()).toHaveLength(1)
    expect(refusalWarnings()[0][1]).toMatchObject({ refusedRows: 1, rowTenantIds: ['tenant-b'] })
  })

  test('warns once when a declined query sorts on an encrypted field', async () => {
    await engineFor([
      { id: '1', tenant_id: 'tenant-a', organization_id: 'org1', display_name: 'cipher-1' },
    ]).query('customers:customer_entity', {
      tenantId: 'tenant-a',
      decryptEncryptedFields: false,
      fields: ['id', 'display_name'],
      sort: [{ field: 'display_name', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 10 },
    })
    const warnings = warnMock.mock.calls.filter(([message]) => message === DECLINED_ENCRYPTED_SORT_LOG_MESSAGE)
    expect(warnings).toHaveLength(1)
    expect(warnings[0][1]).toEqual({
      entity: 'customers:customer_entity',
      sortFields: ['display_name'],
    })
  })

  test('does not warn when a declined query sorts on a plaintext column', async () => {
    await engineFor([
      { id: '1', tenant_id: 'tenant-a', organization_id: 'org1', display_name: 'cipher-1' },
    ]).query('customers:customer_entity', {
      tenantId: 'tenant-a',
      decryptEncryptedFields: false,
      fields: ['id', 'display_name'],
      sort: [{ field: 'id', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 10 },
    })
    expect(warnMock.mock.calls.filter(([message]) => message === DECLINED_ENCRYPTED_SORT_LOG_MESSAGE)).toHaveLength(0)
  })

  test('does not warn about an encrypted sort when the query decrypts normally', async () => {
    await engineFor([
      { id: '1', tenant_id: 'tenant-a', organization_id: 'org1', display_name: 'cipher-1' },
    ]).query('customers:customer_entity', {
      tenantId: 'tenant-a',
      fields: ['id', 'display_name'],
      sort: [{ field: 'display_name', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 10 },
    })
    expect(warnMock.mock.calls.filter(([message]) => message === DECLINED_ENCRYPTED_SORT_LOG_MESSAGE)).toHaveLength(0)
  })

  test('never puts a decrypted or ciphertext field value in the log context', async () => {
    await run([{ id: '1', tenant_id: 'tenant-b', organization_id: 'org1', display_name: 'cipher-secret' }])
    expect(JSON.stringify(refusalWarnings()[0][1])).not.toContain('cipher-secret')
    expect(JSON.stringify(refusalWarnings()[0][1])).not.toContain('PLAINTEXT')
  })
})
