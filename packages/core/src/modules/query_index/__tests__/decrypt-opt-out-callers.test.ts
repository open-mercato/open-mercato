/** @jest-environment node */

jest.mock('@open-mercato/core/modules/attachments/data/entities', () => ({
  Attachment: class Attachment {},
}))

import { HybridQueryEngine, clearBaseTableExistsCache } from '../lib/engine'
import { BasicQueryEngine, clearColumnExistsCache } from '@open-mercato/shared/lib/query/engine'
import { encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { reconcileAttachmentOrganizations } from '@open-mercato/core/modules/attachments/lib/reconcileOrganization'
import { wmsCustomerVendorLookup } from '@open-mercato/core/modules/wms_customers/lib/vendorLookup'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const HOME_ORG_ID = '22222222-2222-4222-8222-222222222222'
const TARGET_ORG_ID = '33333333-3333-4333-8333-333333333333'
const CUSTOMER_ID = '44444444-4444-4444-8444-444444444444'
const CIPHERTEXT_ENVELOPE = /^[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:v1$/

type Row = Record<string, unknown>

function createFakeDb(tableName: string, rows: Row[]) {
  const columns = ['id', 'tenant_id', 'organization_id', 'display_name', 'deleted_at']
  const makeBuilder = (tableRef?: string) => {
    const rawTable = typeof tableRef === 'string'
      ? tableRef
      : String((tableRef as { __subqueryTable?: string } | undefined)?.__subqueryTable ?? '')
    const baseTable = rawTable.split(/\s+/)[0]
    let selectedCols: string[] | null = null
    let isCount = false
    const filters: Array<(row: Row) => boolean> = []
    let limitCount: number | null = null

    const executeRows = async (): Promise<Row[]> => {
      if (baseTable === 'information_schema.tables') return [{ table_name: tableName }]
      if (baseTable === 'information_schema.columns') {
        return columns.map((column_name) => ({ table_name: tableName, column_name }))
      }
      if (baseTable === 'entity_indexes' || baseTable === 'custom_field_defs' || baseTable === 'search_tokens') {
        return isCount ? [{ c: '0', count: '0' }] : []
      }
      if (baseTable !== tableName) return isCount ? [{ c: '0', count: '0' }] : []

      let matched = rows.filter((row) => filters.every((fn) => fn(row)))
      if (isCount) return [{ c: String(matched.length), count: String(matched.length) }]
      if (limitCount != null) matched = matched.slice(0, limitCount)
      if (!selectedCols || selectedCols.length === 0) return matched.map((row) => ({ ...row }))
      return matched.map((row) => {
        const out: Row = {}
        for (const col of selectedCols!) {
          const clean = col.includes('.') ? col.split('.').pop()! : col
          const aliasMatch = clean.match(/\s+as\s+(.+)$/i)
          const key = aliasMatch ? aliasMatch[1].trim() : clean.trim()
          if (key === '*') {
            Object.assign(out, row)
          } else {
            out[key] = row[key]
          }
        }
        return out
      })
    }

    const extractColumn = (col: unknown): string => {
      const s = String(col ?? '')
      return s.includes('.') ? s.split('.').pop()! : s
    }

    const builder: any = {
      select(cols: unknown) {
        const list = Array.isArray(cols) ? cols : [cols]
        const next: string[] = []
        for (const c of list) {
          if (typeof c === 'function') {
            isCount = true
            next.push('count(*) as c')
          } else if (typeof c === 'string') {
            next.push(c)
          } else if (c && typeof c === 'object' && 'isAliased' in c) {
            const alias = (c as { alias?: string }).alias
            const rawSql = String((c as { toOperationNode?: () => any }).toOperationNode?.()?.expression?.sqlFragments?.join('') ?? '')
            if (rawSql.toLowerCase().includes('count(')) isCount = true
            if (alias === 'om_list_count' || alias === 'c' || alias === 'count') continue
          }
        }
        if (next.length > 0) {
          selectedCols = selectedCols ? [...selectedCols, ...next] : next
          if (selectedCols.some((c) => c.toLowerCase().includes('count('))) isCount = true
        }
        return builder
      },
      selectAll() {
        selectedCols = null
        return builder
      },
      distinct() { return builder },
      leftJoin() { return builder },
      innerJoin() { return builder },
      orderBy() { return builder },
      groupBy() { return builder },
      limit(n: number) {
        limitCount = n
        return builder
      },
      offset() { return builder },
      as() {
        return { __subqueryTable: baseTable }
      },
      where(colOrFn: unknown, op?: string, val?: unknown) {
        if (typeof colOrFn === 'function') {
          return builder
        }
        const key = extractColumn(colOrFn)
        if (op === '=') {
          filters.push((row) => row[key] === val)
        } else if (op === 'in' && Array.isArray(val)) {
          const allowed = new Set(val)
          filters.push((row) => allowed.has(row[key]))
        } else if (op === 'is' && val === null) {
          filters.push((row) => row[key] == null)
        }
        return builder
      },
      compile() {
        return { sql: `select * from ${baseTable}`, parameters: [] }
      },
      async execute() {
        return executeRows()
      },
      async executeTakeFirst() {
        const list = await executeRows()
        return list[0]
      },
    }
    return builder
  }

  return {
    selectFrom: (table: string) => makeBuilder(table),
    fn: {
      count: () => ({ as: () => 'count(id) as c' }),
      countAll: () => ({ as: () => 'count(*) as c' }),
    },
  }
}

function createEngineHarness(kind: 'hybrid' | 'basic', rows: Row[]) {
  const db = createFakeDb('customer_entities', rows)
  const references: Array<{ id: string; organizationId: string | null }> = []
  const flushed: Array<{ id: string; organizationId: string | null }> = []
  const customerMeta = {
    className: 'CustomerEntity',
    tableName: 'customer_entities',
    properties: {
      id: { name: 'id', fieldNames: ['id'] },
      tenantId: { name: 'tenantId', fieldNames: ['tenant_id'] },
      organizationId: { name: 'organizationId', fieldNames: ['organization_id'] },
      displayName: { name: 'displayName', fieldNames: ['display_name'] },
      deletedAt: { name: 'deletedAt', fieldNames: ['deleted_at'] },
    },
  }
  const em: any = {
    getKysely: () => db,
    getMetadata: () => ({
      getAll: () => [customerMeta],
      find: (name: string) => (name === 'CustomerEntity' ? customerMeta : undefined),
    }),
    getConnection: () => ({
      execute: async () => [
        { id: 'att-1', entity_id: 'customers:customer_entity', record_id: CUSTOMER_ID, organization_id: HOME_ORG_ID },
      ],
    }),
    getReference: (_entity: unknown, id: string) => {
      const ref = { id, organizationId: null as string | null }
      references.push(ref)
      return ref
    },
    flush: async () => {
      for (const ref of references) flushed.push({ id: ref.id, organizationId: ref.organizationId })
    },
    transactional: async <T>(cb: () => Promise<T>) => cb(),
    findOne: async () => null,
    find: async () => [],
  }

  const getDek = jest.fn(async () => {
    throw new Error('DEK lookup must not happen when decryption is declined')
  })
  const getReadDeks = jest.fn(async () => {
    throw new Error('DEK read lookup must not happen when decryption is declined')
  })
  const decryptEntityPayload = jest.fn(async (_entityId: string, payload: Row) => ({
    ...payload,
    display_name: 'Alice Decrypted',
  }))
  const encryptionService = {
    isEnabled: () => true,
    getDek,
    getReadDeks,
    decryptEntityPayload,
  }
  const basic = new BasicQueryEngine(em, undefined, () => encryptionService as any)
  const engine = kind === 'hybrid'
    ? new HybridQueryEngine(
        em,
        basic,
        () => ({ emitEvent: jest.fn().mockResolvedValue(undefined) }),
        undefined,
        () => encryptionService as any,
      )
    : basic

  return { engine, em, flushed, getDek, getReadDeks, decryptEntityPayload }
}

describe('opted-in generic callers decline decryption with zero DEK lookups (#5845)', () => {
  beforeEach(() => {
    clearBaseTableExistsCache()
    clearColumnExistsCache()
  })

  const ciphertext = encryptWithAesGcm('Alice Secret', generateDek()).raw

  it('confirms the test fixture uses a real AES-GCM ciphertext envelope', () => {
    expect(ciphertext).toMatch(CIPHERTEXT_ENVELOPE)
  })

  it.each(['hybrid', 'basic'] as const)(
    '%s: reconcileAttachmentOrganizations resolves org and performs zero DEK/decrypt calls',
    async (kind) => {
      const { engine, em, flushed, getDek, getReadDeks, decryptEntityPayload } = createEngineHarness(kind, [
        {
          id: CUSTOMER_ID,
          tenant_id: TENANT_ID,
          organization_id: TARGET_ORG_ID,
          display_name: ciphertext,
          deleted_at: null,
        },
      ])

      const report = await reconcileAttachmentOrganizations({
        em,
        queryEngine: engine as any,
        tenantId: TENANT_ID,
      })

      expect(report.updated).toBe(1)
      expect(flushed).toEqual([{ id: 'att-1', organizationId: TARGET_ORG_ID }])
      expect(decryptEntityPayload).not.toHaveBeenCalled()
      expect(getDek).not.toHaveBeenCalled()
      expect(getReadDeks).not.toHaveBeenCalled()
    },
  )

  it.each(['hybrid', 'basic'] as const)(
    '%s: wmsCustomerVendorLookup.assertVendor accepts an existing encrypted vendor with zero DEK/decrypt calls',
    async (kind) => {
      const { engine, getDek, getReadDeks, decryptEntityPayload } = createEngineHarness(kind, [
        {
          id: CUSTOMER_ID,
          tenant_id: TENANT_ID,
          organization_id: TARGET_ORG_ID,
          display_name: ciphertext,
          deleted_at: null,
        },
      ])

      await expect(
        wmsCustomerVendorLookup.assertVendor(
          CUSTOMER_ID,
          { tenantId: TENANT_ID, organizationId: TARGET_ORG_ID },
          { resolve: () => engine },
        ),
      ).resolves.toBeUndefined()

      expect(decryptEntityPayload).not.toHaveBeenCalled()
      expect(getDek).not.toHaveBeenCalled()
      expect(getReadDeks).not.toHaveBeenCalled()
    },
  )

  it.each(['hybrid', 'basic'] as const)(
    '%s: declining decryption returns raw ciphertext on a full-column query with zero DEK/decrypt calls',
    async (kind) => {
      const { engine, getDek, getReadDeks, decryptEntityPayload } = createEngineHarness(kind, [
        {
          id: CUSTOMER_ID,
          tenant_id: TENANT_ID,
          organization_id: TARGET_ORG_ID,
          display_name: ciphertext,
          deleted_at: null,
        },
      ])

      const declined = await engine.query<Row>('customers:customer_entity', {
        tenantId: TENANT_ID,
        organizationId: TARGET_ORG_ID,
        decryptEncryptedFields: false,
        page: { page: 1, pageSize: 10 },
      })
      expect(declined.items).toEqual([expect.objectContaining({ id: CUSTOMER_ID, display_name: ciphertext })])
      expect(decryptEntityPayload).not.toHaveBeenCalled()
      expect(getDek).not.toHaveBeenCalled()
      expect(getReadDeks).not.toHaveBeenCalled()

      // Control: without the opt-out, the same narrow id/org read still invokes decryption.
      const normal = await engine.query<Row>('customers:customer_entity', {
        tenantId: TENANT_ID,
        organizationId: TARGET_ORG_ID,
        fields: ['id', 'organization_id'],
        page: { page: 1, pageSize: 10 },
      })
      expect(normal.items).toHaveLength(1)
      expect(decryptEntityPayload).toHaveBeenCalledTimes(1)
    },
  )
})
