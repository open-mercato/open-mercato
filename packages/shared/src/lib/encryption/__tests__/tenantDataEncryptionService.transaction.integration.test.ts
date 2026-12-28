import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import { EntitySchema } from '@mikro-orm/core'
import { findOneWithDecryption } from '../find'
import { registerEntityIds } from '../entityIds'
import type { StartedTestContainer } from 'testcontainers'
import { SCOPE_ROWS_LIMIT, TenantDataEncryptionService } from '../tenantDataEncryptionService'
import { runInOwnedRequestScope } from '../../di/request-scope'
import { registerTenantEncryptionSubscriber } from '../subscriber'

const describePostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describePostgres('encryption policy request memo with PostgreSQL transactions (#10675)', () => {
  const originalEncryptionToggle = process.env.TENANT_DATA_ENCRYPTION
  const originalPolicyMemoMaxAge = process.env.OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS
  const entityId = `test:transaction_${randomUUID().replaceAll('-', '')}`
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  let postgres: StartedTestContainer | undefined
  let orm: Awaited<ReturnType<typeof MikroORM.init>> | undefined

  function service(em: NonNullable<typeof orm>['em']) {
    return new TenantDataEncryptionService(em as never, {
      kms: {
        getTenantDek: async () => null,
        createTenantDek: async () => null,
        isHealthy: () => true,
      },
    })
  }

  async function readFields(em: NonNullable<typeof orm>['em']): Promise<string[]> {
    return service(em.fork({ clear: true, disableContextResolution: true }))
      .getEncryptedFieldNames(entityId, tenantId, organizationId)
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'encryption_policy_test', POSTGRES_PASSWORD: 'test' })
      .withLabels({ 'open-mercato.test': 'encryption-policy-transaction' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'encryption_policy_test',
      user: 'postgres',
      password: 'test',
      entities: [new EntitySchema({ name: 'DiagnosticRecord', tableName: 'diagnostic_records', properties: { id: { type: 'uuid', primary: true } } })],
      discovery: { warnWhenNoEntities: false },
    })
    await orm.em.getConnection().execute(`
      create table encryption_maps (
        id uuid primary key,
        entity_id text not null,
        tenant_id uuid,
        organization_id uuid,
        fields_json jsonb not null,
        is_active boolean not null default true,
        deleted_at timestamptz,
        created_at timestamptz not null default now()
      )
    `)
    await orm.em.getConnection().execute(
      `insert into encryption_maps (id, entity_id, tenant_id, organization_id, fields_json)
       values (?, ?, ?, ?, ?::jsonb)`,
      [randomUUID(), entityId, tenantId, organizationId, JSON.stringify([{ field: 'committed' }])],
    )
    await orm.em.execute('create table diagnostic_records (id uuid primary key)')
    registerEntityIds({ diagnostics: { diagnostic_record: 'diagnostics:diagnostic_record' } })
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS = '5000'
  }, 120_000)

  afterAll(async () => {
    if (originalEncryptionToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalEncryptionToggle
    if (originalPolicyMemoMaxAge === undefined) delete process.env.OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS
    else process.env.OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS = originalPolicyMemoMaxAge
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  it.each(['scope', 'batch'] as const)('isolates diagnostic policies in one real %s query while the KMS is unhealthy', async (queryKind) => {
    if (!orm) throw new Error('[internal] PostgreSQL ORM was not initialized')
    const primaryEntity = `test:batch_${randomUUID().replaceAll('-', '')}`
    const secondEntity = `test:batch_${randomUUID().replaceAll('-', '')}`
    const otherOrganizationId = randomUUID()
    const otherTenantId = randomUUID()
    const fixtureRows = [
      [primaryEntity, null, null, 'global'],
      [primaryEntity, tenantId, null, 'tenant'],
      [primaryEntity, tenantId, organizationId, 'organization'],
      [primaryEntity, tenantId, otherOrganizationId, 'other_organization'],
      [primaryEntity, otherTenantId, organizationId, 'foreign'],
      [secondEntity, null, null, 'second_global'],
    ]
    const em = orm.em.fork({ clear: true, disableContextResolution: true })
    const kms = { isHealthy: () => false, getTenantDek: jest.fn(), createTenantDek: jest.fn() }
    const diagnosticService = new TenantDataEncryptionService(em as never, { kms })
    try {
      for (const [entity, tenant, organization, field] of fixtureRows) {
        await em.execute(
          'insert into encryption_maps (id, entity_id, tenant_id, organization_id, fields_json) values (?, ?, ?, ?, ?::jsonb)',
          [randomUUID(), entity, tenant, organization, JSON.stringify([{ field }])],
        )
      }
      const readFields = (organization: string | null) => {
        const read = () => diagnosticService.getEncryptedFieldNamesBatch([primaryEntity, secondEntity], tenantId, organization, { ignoreRuntimeHealth: true, em })
        return queryKind === 'scope' ? runInOwnedRequestScope(read) : read()
      }
      const execute = jest.spyOn(em, 'execute')
      try {
        const fields = await readFields(null)
        expect(fields.get(primaryEntity)).toEqual(expect.arrayContaining(['tenant', 'organization', 'other_organization']))
        expect(fields.get(primaryEntity)).toHaveLength(3)
        expect(fields.get(secondEntity)).toEqual(['second_global'])
        expect(execute).toHaveBeenCalledTimes(1)
        const sql = String(execute.mock.calls[0][0])
        expect(sql.toLowerCase()).not.toContain('is not distinct from')
        if (queryKind === 'scope') expect(sql).toMatch(new RegExp(`limit ${SCOPE_ROWS_LIMIT + 1}`, 'i'))
        else expect(sql).toMatch(/where entity_id in/i)
        execute.mockClear()
        const scoped = await readFields(organizationId)
        expect(scoped.get(primaryEntity)).toEqual(['organization'])
        expect(scoped.get(secondEntity)).toEqual(['second_global'])
        expect(execute).toHaveBeenCalledTimes(1)
        expect(kms.getTenantDek).not.toHaveBeenCalled()
        expect(kms.createTenantDek).not.toHaveBeenCalled()
      } finally {
        execute.mockRestore()
      }
    } finally {
      await em.execute('delete from encryption_maps where entity_id in (?, ?)', [primaryEntity, secondEntity])
    }
  })

  it('keeps a missing-record transaction usable when an equality diagnostic policy SELECT would fail', async () => {
    if (!orm) throw new Error('[internal] PostgreSQL ORM was not initialized')
    await orm.em.fork().transactional(async (transactionEm) => {
      const realExecute = transactionEm.execute.bind(transactionEm)
      const execute = jest.spyOn(transactionEm, 'execute').mockImplementation(async (query, parameters, method, context) => {
        if (typeof query === 'string' && query.includes('from encryption_maps')) {
          return realExecute('select 1 / 0')
        }
        return realExecute(query, parameters, method, context)
      })
      try {
        await expect(findOneWithDecryption(transactionEm, 'DiagnosticRecord', { id: randomUUID() }, undefined, { tenantId, organizationId, encryptionService: service(transactionEm) })).resolves.toBeNull()
        expect((await service(transactionEm).getEncryptedFieldNamesBatch(['diagnostics:diagnostic_record'], tenantId, organizationId)).size).toBe(0)
        await expect(realExecute('select 42 as value')).resolves.toEqual([{ value: 42 }])
        expect(execute.mock.calls.some(([query]) => typeof query === 'string' && query.includes('from encryption_maps'))).toBe(false)
      } finally {
        execute.mockRestore()
      }
    })
  })

  it('keeps an uncommitted policy inside its transaction and exposes it after commit', async () => {
    if (!orm) throw new Error('[internal] PostgreSQL ORM was not initialized')
    const rootEm = orm.em.fork({ clear: true, disableContextResolution: true })
    registerTenantEncryptionSubscriber(rootEm, service(rootEm))
    const pendingFields = JSON.stringify([{ field: 'uncommitted' }])

    await runInOwnedRequestScope(async () => {
      await expect(readFields(rootEm)).resolves.toEqual(['committed'])
      let rollbackObserved: string[] = []
      await expect(rootEm.transactional(async (transactionEm) => {
        await transactionEm.execute('update encryption_maps set fields_json = ?::jsonb where entity_id = ?', [pendingFields, entityId])
        rollbackObserved = await service(transactionEm).getEncryptedFieldNames(entityId, tenantId, organizationId)
        await expect(readFields(rootEm)).resolves.toEqual(['committed'])
        throw new Error('rollback test transaction')
      })).rejects.toThrow('rollback test transaction')
      expect(rollbackObserved).toEqual(['uncommitted'])
      await expect(readFields(rootEm)).resolves.toEqual(['committed'])
    })

    await runInOwnedRequestScope(async () => {
      await expect(readFields(rootEm)).resolves.toEqual(['committed'])
      await rootEm.transactional(async (transactionEm) => {
        await transactionEm.execute('update encryption_maps set fields_json = ?::jsonb where entity_id = ?', [pendingFields, entityId])
        await expect(service(transactionEm).getEncryptedFieldNames(entityId, tenantId, organizationId))
          .resolves.toEqual(['uncommitted'])
        await transactionEm.flush()
        await expect(readFields(rootEm)).resolves.toEqual(['committed'])
      })
      await expect(readFields(rootEm)).resolves.toEqual(['uncommitted'])
    })
  }, 30_000)

  it('re-reads a request policy after a real flush writes its map, and only then (#8990)', async () => {
    if (!postgres) throw new Error('[internal] PostgreSQL container was not started')
    const flushEntityId = `test:flush_${randomUUID().replaceAll('-', '')}`
    const diagnosticId = randomUUID()
    const flushOrm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'encryption_policy_test',
      user: 'postgres',
      password: 'test',
      entities: [
        new EntitySchema({ name: 'FlushDiagnosticRecord', tableName: 'diagnostic_records', properties: { id: { type: 'uuid', primary: true } } }),
        new EntitySchema({
          name: 'FlushEncryptionMap',
          tableName: 'encryption_maps',
          properties: {
            id: { type: 'uuid', primary: true },
            entityId: { type: 'text' },
            tenantId: { type: 'uuid', nullable: true },
            organizationId: { type: 'uuid', nullable: true },
            fieldsJson: { type: 'json' },
            isActive: { type: 'boolean' },
            deletedAt: { type: 'datetime', nullable: true },
            createdAt: { type: 'datetime' },
          },
        }),
      ],
      discovery: { warnWhenNoEntities: false },
    })
    const mapRow = (organization: string | null, field: string) => ({
      id: randomUUID(),
      entityId: flushEntityId,
      tenantId,
      organizationId: organization,
      fieldsJson: [{ field }],
      isActive: true,
      deletedAt: null,
      createdAt: new Date(),
    })
    try {
      const seedEm = flushOrm.em.fork({ clear: true, disableContextResolution: true })
      seedEm.create('FlushEncryptionMap', mapRow(null, 'before'))
      await seedEm.flush()

      await runInOwnedRequestScope(async () => {
        const em = flushOrm.em.fork({ clear: true, disableContextResolution: true })
        const requestService = service(em)
        registerTenantEncryptionSubscriber(em, requestService)
        const readPolicy = () => requestService.getEncryptedFieldNames(flushEntityId, tenantId, organizationId)
        const execute = jest.spyOn(em, 'execute')
        const mapReads = () => execute.mock.calls.filter(([query, parameters]) =>
          typeof query === 'string' && query.includes('from encryption_maps') && Array.isArray(parameters)
          && parameters.includes(tenantId) && parameters.includes(organizationId)).length
        try {
          await expect(readPolicy()).resolves.toEqual(['before'])
          expect(mapReads()).toBe(1)

          em.create('FlushDiagnosticRecord', { id: diagnosticId })
          await em.flush()
          await expect(readPolicy()).resolves.toEqual(['before'])
          expect(mapReads()).toBe(1)

          const tenantMap = await em.findOneOrFail('FlushEncryptionMap', { entityId: flushEntityId })
          em.assign(tenantMap, { fieldsJson: [{ field: 'after' }] })
          await em.flush()
          await expect(readPolicy()).resolves.toEqual(['after'])
          expect(mapReads()).toBe(2)

          em.create('FlushEncryptionMap', mapRow(organizationId, 'organization'))
          await em.flush()
          await expect(readPolicy()).resolves.toEqual(['organization'])
          expect(mapReads()).toBe(3)
        } finally {
          execute.mockRestore()
        }
      })
    } finally {
      await flushOrm.em.getConnection().execute('delete from encryption_maps where entity_id = ?', [flushEntityId])
      await flushOrm.em.getConnection().execute('delete from diagnostic_records where id = ?', [diagnosticId])
      await flushOrm.close(true)
    }
  })
})
