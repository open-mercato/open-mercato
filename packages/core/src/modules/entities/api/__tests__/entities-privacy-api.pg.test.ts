/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { OPTIMISTIC_LOCK_HEADER_NAME, OPTIMISTIC_LOCK_CONFLICT_CODE } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { CustomEntity, CustomEntityStorage, CustomFieldDef } from '../../data/entities'
import { createEntitiesCustomRecordsPrivacyHandler } from '../../lib/custom-entity-privacy-handler'

let activeEm: any = null
let activeAuth: any = null
const mockRbac = {
  loadAcl: jest.fn(async () => ({ isSuperAdmin: false, features: ['*'], organizations: null })),
}
const mockModuleConfigService = {
  getValue: jest.fn(async () => false),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (key: string) => {
      if (key === 'em') return activeEm
      if (key === 'rbacService') return mockRbac
      if (key === 'moduleConfigService') return mockModuleConfigService
      if (key === 'commandOptimisticLockGuardService') return null
      if (key === 'cache') return null
      return null
    },
  }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => activeAuth,
}))

jest.mock('@open-mercato/shared/lib/encryption/entityIds', () => ({
  getEntityIds: () => ({}),
}))

jest.mock('@open-mercato/shared/lib/entities/system-entities', () => ({
  isSystemEntitySelectable: () => true,
}))

jest.mock('@open-mercato/shared/lib/data/engine', () => ({
  SYSTEM_ENTITY_RECORDS_BLOCKED_CODE: 'system_entity_records_blocked',
  isOrmBackedSystemEntityId: () => false,
}))

import { GET, POST } from '../entities'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('GET/POST /api/entities/entities privacyPolicy API persistence (real PostgreSQL)', () => {
  let postgres: StartedTestContainer | undefined
  let orm: Awaited<ReturnType<typeof MikroORM.init>>

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'entities_privacy_api_test',
        POSTGRES_USER: 'entities_privacy_api_test',
        POSTGRES_PASSWORD: 'entities_privacy_api_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()

    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'entities_privacy_api_test',
      user: 'entities_privacy_api_test',
      password: 'entities_privacy_api_test',
      entities: [Tenant, Organization, CustomEntity, CustomEntityStorage, CustomFieldDef],
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  })

  it('validates, persists, reads back, preserves on partial update, enforces optimistic lock, and drives privacy handler', async () => {
    const tenantId = randomUUID()
    const orgId = randomUUID()
    const targetPersonId = randomUUID()
    const entityId = 'custom:patient_intake'
    activeAuth = { sub: randomUUID(), tenantId, orgId, isSuperAdmin: false }

    const setupEm = orm.em.fork()
    const tenant = setupEm.create(Tenant, { id: tenantId, name: 'Privacy test tenant' })
    setupEm.persist([
      tenant,
      setupEm.create(Organization, { id: orgId, tenant, name: 'Privacy test organization' }),
      setupEm.create(CustomFieldDef, {
        entityId,
        key: 'person_id',
        kind: 'relation',
        tenantId,
        organizationId: orgId,
        configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
        isActive: true,
      }),
      setupEm.create(CustomFieldDef, {
        entityId,
        key: 'free_name',
        kind: 'text',
        tenantId,
        organizationId: orgId,
        configJson: {},
        isActive: true,
      }),
      setupEm.create(CustomEntityStorage, {
        entityType: entityId,
        entityId: 'rec-1',
        tenantId,
        organizationId: orgId,
        doc: { id: 'rec-1', person_id: targetPersonId, free_name: 'Alice' },
      }),
    ])
    await setupEm.flush()

    // 1. Before classification, privacy handler blocks destructive apply with coverage_unknown
    const preHandler = createEntitiesCustomRecordsPrivacyHandler(orm.em.fork())
    const blocked = await preHandler.eraseSubject!(
      { scope: { tenantId, organizationId: orgId }, subject: { kind: 'customers:person', id: targetPersonId }, lookup: {} },
      { dryRun: true, mode: 'hard_delete' },
    )
    expect(blocked.blockers).toEqual([expect.objectContaining({ reason: 'coverage_unknown' })])

    // 2. POST with invalid ownerFieldKey (free_name text field) is rejected 400
    activeEm = orm.em.fork()
    const invalidRes = await POST(
      new Request('http://localhost/api/entities/entities', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          entityId,
          label: 'Patient Intake',
          privacyPolicy: {
            classification: 'subject_owned',
            ownerSubjectKind: 'customers:person',
            ownerFieldKey: 'free_name',
            eraseMode: 'hard_delete',
            exportFieldKeys: ['free_name'],
          },
        }),
      }),
    )
    expect(invalidRes.status).toBe(400)

    // 3. POST with valid subject_owned policy persists cleanly
    activeEm = orm.em.fork()
    const validRes = await POST(
      new Request('http://localhost/api/entities/entities', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          entityId,
          label: 'Patient Intake',
          privacyPolicy: {
            classification: 'subject_owned',
            ownerSubjectKind: 'customers:person',
            ownerFieldKey: 'person_id',
            eraseMode: 'hard_delete',
            exportFieldKeys: ['free_name'],
          },
        }),
      }),
    )
    expect(validRes.status).toBe(200)
    const validJson = await validRes.json()
    expect(validJson.item.privacyPolicy).toEqual({
      classification: 'subject_owned',
      ownerSubjectKind: 'customers:person',
      ownerFieldKey: 'person_id',
      eraseMode: 'hard_delete',
      exportFieldKeys: ['free_name'],
    })

    // 4. GET returns persisted privacyPolicy + updatedAt
    activeEm = orm.em.fork()
    const getRes = await GET(new Request('http://localhost/api/entities/entities'))
    expect(getRes.status).toBe(200)
    const getJson = await getRes.json()
    const item = getJson.items.find((entry: { entityId: string }) => entry.entityId === entityId)
    expect(item?.privacyPolicy).toEqual(validJson.item.privacyPolicy)
    expect(typeof item?.updatedAt).toBe('string')

    // 5. Stale optimistic lock header returns 409
    activeEm = orm.em.fork()
    const staleRes = await POST(
      new Request('http://localhost/api/entities/entities', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [OPTIMISTIC_LOCK_HEADER_NAME]: '2020-01-01T00:00:00.000Z',
        },
        body: JSON.stringify({ entityId, label: 'Stale Label' }),
      }),
    )
    expect(staleRes.status).toBe(409)
    expect((await staleRes.json()).code).toBe(OPTIMISTIC_LOCK_CONFLICT_CODE)

    // 6. Partial metadata update without privacyPolicy preserves persisted classification
    activeEm = orm.em.fork()
    const partialRes = await POST(
      new Request('http://localhost/api/entities/entities', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [OPTIMISTIC_LOCK_HEADER_NAME]: item.updatedAt,
        },
        body: JSON.stringify({ entityId, label: 'Renamed Intake' }),
      }),
    )
    expect(partialRes.status).toBe(200)
    expect((await partialRes.json()).item.privacyPolicy).toEqual(validJson.item.privacyPolicy)

    // 7. After classification via API, privacy handler exports and hard-deletes cleanly
    const postHandler = createEntitiesCustomRecordsPrivacyHandler(orm.em.fork())
    const exported = await postHandler.exportSubject({
      scope: { tenantId, organizationId: orgId },
      subject: { kind: 'customers:person', id: targetPersonId },
      lookup: {},
    })
    expect(exported.sections[0].records).toEqual([
      expect.objectContaining({ id: 'rec-1', fields: { free_name: 'Alice' } }),
    ])

    const erased = await postHandler.eraseSubject!(
      { scope: { tenantId, organizationId: orgId }, subject: { kind: 'customers:person', id: targetPersonId }, lookup: {} },
      { dryRun: false, mode: 'hard_delete' },
    )
    expect(erased.blockers).toEqual([])
    expect(erased.deleted).toBe(1)
    expect(await orm.em.fork().findOne(CustomEntityStorage, { entityType: entityId, entityId: 'rec-1' })).toBeNull()
  })

  it('rejects POST /api/entities/entities when an org-level tombstone shadows a tenant-level active ownerFieldKey', async () => {
    const tenantId = randomUUID()
    const orgA = randomUUID()
    const orgB = randomUUID()
    const entityId = 'custom:tombstoned_owner_entity'
    const now = new Date()

    const setupEm = orm.em.fork()
    const tenant = setupEm.create(Tenant, { id: tenantId, name: 'Tombstone test tenant' })
    setupEm.persist([
      tenant,
      setupEm.create(Organization, { id: orgA, tenant, name: 'Organization with tombstone' }),
      setupEm.create(Organization, { id: orgB, tenant, name: 'Organization inheriting the tenant field' }),
      // Active tenant-level field definition
      setupEm.create(CustomFieldDef, {
        entityId,
        key: 'person_id',
        kind: 'relation',
        tenantId,
        organizationId: null,
        configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
        isActive: true,
        updatedAt: now,
      }),
      // Org-A deletion tombstone shadowing the tenant-level field
      setupEm.create(CustomFieldDef, {
        entityId,
        key: 'person_id',
        kind: 'relation',
        tenantId,
        organizationId: orgA,
        configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
        isActive: false,
        deletedAt: now,
        updatedAt: now,
      }),
    ])
    await setupEm.flush()

    // Org A MUST reject referencing tombstoned person_id (HTTP 400)
    activeAuth = { sub: randomUUID(), tenantId, orgId: orgA, isSuperAdmin: false }
    activeEm = orm.em.fork()
    const rejectedInOrgA = await POST(
      new Request('http://localhost/api/entities/entities', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          entityId,
          label: 'Tombstoned Owner Entity',
          privacyPolicy: {
            classification: 'subject_owned',
            ownerSubjectKind: 'customers:person',
            ownerFieldKey: 'person_id',
            eraseMode: 'hard_delete',
          },
        }),
      }),
    )
    expect(rejectedInOrgA.status).toBe(400)

    // Org B (no tombstone) still inherits the active tenant-level field and succeeds (HTTP 200)
    activeAuth = { sub: randomUUID(), tenantId, orgId: orgB, isSuperAdmin: false }
    activeEm = orm.em.fork()
    const acceptedInOrgB = await POST(
      new Request('http://localhost/api/entities/entities', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          entityId,
          label: 'Tombstoned Owner Entity',
          privacyPolicy: {
            classification: 'subject_owned',
            ownerSubjectKind: 'customers:person',
            ownerFieldKey: 'person_id',
            eraseMode: 'hard_delete',
          },
        }),
      }),
    )
    expect(acceptedInOrgB.status).toBe(200)
  })
})
