/** @jest-environment node */

import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
} from 'kysely'
import { asValue, createContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { registerAttachmentAccessResolvers } from '../access-registry'
import {
  ATTACHMENT_RAW_OBJECT_GUARD_DI_KEY,
  DefaultAttachmentRawObjectGuard,
  resolveAttachmentRawObjectGuard,
} from '../raw-object-guard'

const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
const scopePath = 'org_org-1/tenant_tenant-1'

type Row = { tenant_id: string | null }

// A database with the C locale lowers ASCII letters only.
const lowerInDatabase = (value: string) => value.replace(/[A-Z]/g, (letter) => letter.toLowerCase())

function createEm(data: {
  partitions?: Array<Row & { code: string }>
  attachments?: Array<Row & { storage_path: string }>
  fail?: 'attachment_partitions' | 'attachments'
}) {
  const queries: CompiledQuery[] = []
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery) {
      queries.push(query)
      const readsPartitions = query.sql.includes('from "attachment_partitions"')
      if (data.fail === (readsPartitions ? 'attachment_partitions' : 'attachments')) throw new Error('database down')
      const [tenantId, ...paths] = query.parameters as string[]
      const inTenant = (row: Row) => row.tenant_id === null || row.tenant_id === tenantId
      const rows = readsPartitions
        ? (data.partitions ?? []).filter(inTenant).map(({ code }) => ({ code }))
        : (data.attachments ?? [])
          .filter((row) => inTenant(row) && paths.map(lowerInDatabase).includes(lowerInDatabase(row.storage_path)))
          .map(({ storage_path }) => ({ storage_path }))
      return { rows: rows as R[] }
    },
    streamQuery: () => { throw new Error('unsupported') },
  }
  const db = new Kysely<unknown>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (database) => new PostgresIntrospector(database),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createDriver: () => ({
        init: async () => {},
        acquireConnection: async () => connection,
        beginTransaction: async () => {},
        commitTransaction: async () => {},
        rollbackTransaction: async () => {},
        releaseConnection: async () => {},
        destroy: async () => {},
      }),
    },
  })
  return { em: { getKysely: () => db } as unknown as EntityManager, queries }
}

afterEach(() => registerAttachmentAccessResolvers([]))

describe('attachment raw object guard', () => {
  it('protects a key recorded on an attachment of the tenant, whatever partition-like prefix it has', async () => {
    const key = `uploads/${scopePath}/contract.pdf`
    const { em, queries } = createEm({ attachments: [{ tenant_id: 'tenant-1', storage_path: key }] })
    const guard = new DefaultAttachmentRawObjectGuard(em)

    await expect(guard.isProtectedKey(key, scope)).resolves.toBe(true)
    await expect(guard.isProtectedKey(`uploads/${scopePath}/export.csv`, scope)).resolves.toBe(false)
    expect(queries.every((query) => query.parameters[0] === 'tenant-1')).toBe(true)
    expect(queries[1].sql).toContain('"tenant_id" is null or "tenant_id" = $1')
  })

  it('protects attachment objects shared across tenants and ignores rows of other tenants', async () => {
    const shared = 'media/org_shared/tenant_shared/logo.png'
    const foreign = `uploads/${scopePath}/foreign.pdf`
    const guard = new DefaultAttachmentRawObjectGuard(createEm({
      attachments: [
        { tenant_id: null, storage_path: shared },
        { tenant_id: 'tenant-2', storage_path: foreign },
      ],
    }).em)

    await expect(guard.findProtectedKeys([shared, foreign], scope)).resolves.toEqual(new Set([shared]))
  })

  it('protects every object in an attachment partition, including objects without an attachment record', async () => {
    const { em } = createEm({
      partitions: [
        { tenant_id: 'tenant-1', code: 'Contracts' },
        { tenant_id: null, code: 'sharedFiles' },
        { tenant_id: 'tenant-2', code: 'exports' },
      ],
    })
    const guard = new DefaultAttachmentRawObjectGuard(em)
    const protectedKeys = [
      `Contracts/${scopePath}/orphan.pdf`,
      `contracts/${scopePath}/orphan.pdf`,
      `env/prod/Contracts/${scopePath}/orphan.pdf`,
      `sharedFiles/${scopePath}/orphan.pdf`,
      `privateAttachments/${scopePath}/orphan.pdf`,
      `productsMedia/${scopePath}/orphan.pdf`,
      'privateAttachments/org_shared/tenant_shared/orphan.pdf',
    ]
    const openKeys = [
      `exports/${scopePath}/report.csv`,
      `uploads/${scopePath}/Contracts/report.csv`,
      `${scopePath}/legacy.bin`,
    ]

    await expect(guard.findProtectedKeys([...protectedKeys, ...openKeys], scope)).resolves.toEqual(new Set(protectedKeys))
  })

  it('treats equivalent spellings of a protected key as the same object', async () => {
    const recorded = `uploads/${scopePath}/Contract.pdf`
    const guard = new DefaultAttachmentRawObjectGuard(createEm({
      attachments: [{ tenant_id: 'tenant-1', storage_path: recorded }],
    }).em)

    for (const key of [
      `uploads//${scopePath}/Contract.pdf`,
      `uploads/./${scopePath}/Contract.pdf`,
      `/uploads/${scopePath}/Contract.pdf`,
      `uploads/${scopePath}/contract.PDF`,
      `uploads/${scopePath}/%43ontract.pdf`,
      `uploads/${scopePath}/%2543ontract.pdf`,
      `privateAttachments//${scopePath}/file.pdf`,
      `private%41ttachments/${scopePath}/file.pdf`,
    ]) {
      await expect(guard.isProtectedKey(key, scope)).resolves.toBe(true)
    }
  })

  it('looks attachment paths up by their lowercase form only, which the expression index serves', async () => {
    const { em, queries } = createEm({})
    await new DefaultAttachmentRawObjectGuard(em).isProtectedKey(`uploads/${scopePath}/Contract.pdf`, scope)

    expect(queries[1].sql).toContain('and lower(storage_path) in (lower($2), lower($3))')
    expect(queries[1].sql).not.toContain('"storage_path" in')
    expect(queries[1].parameters).toEqual([
      'tenant-1',
      `uploads/${scopePath}/Contract.pdf`,
      `uploads/${scopePath}/contract.pdf`,
    ])
  })

  it.each([
    ['a path with uppercase letters outside ASCII', `uploads/${scopePath}/ŁÓDŹ.pdf`, `uploads/${scopePath}/ŁÓDŹ.pdf`],
    ['a recorded path with backslashes', `uploads\\${scopePath}\\Contract.pdf`, `uploads\\${scopePath}\\contract.pdf`],
    ['a key written with backslashes', `uploads/${scopePath}/Contract.pdf`, `uploads\\${scopePath}\\contract.pdf`],
    ['a recorded path with an encoded character', `uploads/${scopePath}/%43ontract.pdf`, `uploads/${scopePath}/%43ONTRACT.pdf`],
  ])('protects %s', async (_case, recorded, key) => {
    const guard = new DefaultAttachmentRawObjectGuard(createEm({
      attachments: [{ tenant_id: 'tenant-1', storage_path: recorded }],
    }).em)
    await expect(guard.isProtectedKey(key, scope)).resolves.toBe(true)
  })

  it('protects the object of an attachment that several records share', async () => {
    const recorded = `uploads/org_other/tenant_tenant-1/Copied.pdf`
    const spellings = [recorded, recorded.toLowerCase(), `/${recorded}`]
    const guard = new DefaultAttachmentRawObjectGuard(createEm({
      attachments: [{ tenant_id: 'tenant-1', storage_path: recorded }, { tenant_id: 'tenant-1', storage_path: recorded }],
    }).em)
    await expect(guard.findProtectedKeys([...spellings, `uploads/${scopePath}/export.csv`], scope))
      .resolves.toEqual(new Set(spellings))
  })

  it('refuses keys whose target cannot be determined', async () => {
    const guard = new DefaultAttachmentRawObjectGuard(createEm({}).em)
    for (const key of [
      `uploads/${scopePath}/../file.pdf`,
      `uploads/${scopePath}/%2e%2e/file.pdf`,
      `uploads/${scopePath}/file\u0000.pdf`,
    ]) {
      await expect(guard.isProtectedKey(key, scope)).resolves.toBe(true)
    }
  })

  it('keeps keys with percent signs and dots that name ordinary objects available', async () => {
    const guard = new DefaultAttachmentRawObjectGuard(createEm({}).em)
    for (const name of ['100%.csv', 'q1%20report.csv', 'a..b.csv', '%zz.csv', '%C3%A9.csv']) {
      await expect(guard.isProtectedKey(`uploads/${scopePath}/${name}`, scope)).resolves.toBe(false)
    }
  })

  it('protects partitions named by registered access requirements', async () => {
    registerAttachmentAccessResolvers([{
      moduleId: 'records',
      resolvers: [],
      protectedTargets: [
        { resolverId: 'records.owner', targetPartition: 'recordFiles', targetEntity: 'records:record' },
        { resolverId: 'records.any', targetPartition: '*', targetEntity: 'records:note' },
      ],
    }])
    const guard = new DefaultAttachmentRawObjectGuard(createEm({}).em)

    await expect(guard.isProtectedKey(`recordFiles/${scopePath}/file.pdf`, scope)).resolves.toBe(true)
    await expect(guard.isProtectedKey(`uploads/${scopePath}/file.pdf`, scope)).resolves.toBe(false)
  })

  it('recognizes prefixes that point into an attachment partition', async () => {
    const guard = new DefaultAttachmentRawObjectGuard(createEm({
      partitions: [{ tenant_id: 'tenant-1', code: 'contracts' }],
    }).em)

    await expect(guard.isProtectedPrefix(`contracts/${scopePath}/`, scope)).resolves.toBe(true)
    await expect(guard.isProtectedPrefix(`contracts/${scopePath}/2026/`, scope)).resolves.toBe(true)
    await expect(guard.isProtectedPrefix(`uploads/${scopePath}/`, scope)).resolves.toBe(false)
  })

  it.each(['attachment_partitions', 'attachments'] as const)('fails when %s cannot be read', async (fail) => {
    const guard = new DefaultAttachmentRawObjectGuard(createEm({ fail }).em)
    await expect(guard.isProtectedKey(`uploads/${scopePath}/file.pdf`, scope)).rejects.toThrow('database down')
  })

  describe('resolution from the container', () => {
    it('uses the registered guard', () => {
      const guard = new DefaultAttachmentRawObjectGuard(createEm({}).em)
      const container = createContainer().register({ [ATTACHMENT_RAW_OBJECT_GUARD_DI_KEY]: asValue(guard) })
      expect(resolveAttachmentRawObjectGuard(container as unknown as AppContainer)).toBe(guard)
    })

    it('still protects code-declared partitions when the attachments module is not enabled', async () => {
      const guard = resolveAttachmentRawObjectGuard(createContainer() as unknown as AppContainer)
      await expect(guard.isProtectedKey(`privateAttachments/${scopePath}/file.pdf`, scope)).resolves.toBe(true)
      await expect(guard.isProtectedKey(`uploads/${scopePath}/file.pdf`, scope)).resolves.toBe(false)
    })

    it('propagates a failure to build the registered guard', () => {
      const container = {
        hasRegistration: () => true,
        resolve: () => { throw new Error('unavailable') },
      } as unknown as AppContainer
      expect(() => resolveAttachmentRawObjectGuard(container)).toThrow('unavailable')
    })
  })
})
