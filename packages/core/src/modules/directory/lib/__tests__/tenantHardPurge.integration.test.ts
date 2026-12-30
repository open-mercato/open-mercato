import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import type { EntityManager } from '@mikro-orm/postgresql'
import { asFunction, asValue, createContainer } from 'awilix'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { registerModules, tryGetModules } from '@open-mercato/shared/lib/modules/registry'
import { emitDirectoryEvent } from '../../events'
import { TENANT_PURGE_INTERLOCK_DI_KEY } from '../tenantLifecycleLock'
import { runTenantHardPurge, TenantHardPurgeError } from '../tenantHardPurge'

jest.mock('../../events', () => ({ emitDirectoryEvent: jest.fn(async () => undefined) }))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

function toPgPlaceholders(sql: string): string {
  let index = 0
  return sql.replace(/\?/g, () => `$${++index}`)
}

function createPgEntityManager(client: Client): EntityManager {
  const adapter = {
    fork: () => adapter,
    execute: async (sql: string, params: unknown[] = []) => (await client.query(toPgPlaceholders(sql), params)).rows,
    transactional: async <T>(fn: (tx: typeof adapter) => Promise<T>): Promise<T> => {
      await client.query('begin')
      try {
        const result = await fn(adapter)
        await client.query('commit')
        return result
      } catch (error) {
        await client.query('rollback')
        throw error
      }
    },
  }
  return adapter as unknown as EntityManager
}

const emptyContainer = createContainer()

describeWithPostgres('runTenantHardPurge against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let client: Client
  let em: EntityManager
  const tenantA = randomUUID()
  const tenantB = randomUUID()

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'purge_test', POSTGRES_USER: 'purge', POSTGRES_PASSWORD: 'purge' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    client = new Client({
      host: postgres.getHost(), port: postgres.getMappedPort(5432),
      database: 'purge_test', user: 'purge', password: 'purge',
    })
    await client.connect()
    await client.query(`
      create table tenants (id uuid primary key, is_active boolean not null default true, deleted_at timestamptz null);
      create table organizations (id uuid primary key, tenant_id uuid not null references tenants(id), parent_id uuid references organizations(id));
      create table users (id uuid primary key, tenant_id uuid not null, organization_id uuid references organizations(id));
      create table sessions (id uuid primary key, user_id uuid not null references users(id));
      create table session_audits (id uuid primary key, session_id uuid not null references sessions(id));
      create table user_prefs (id uuid primary key, user_id uuid not null references users(id) on delete cascade);
      create table notes (id uuid primary key, tenant_id uuid, user_id uuid references users(id));
      create table carts (
        id uuid primary key,
        tenant_id uuid not null,
        kind text not null default 'basket',
        proposed_to_cart_id uuid null references carts(id) on delete restrict,
        check ((kind = 'proposal' and proposed_to_cart_id is not null) or (kind <> 'proposal' and proposed_to_cart_id is null))
      );
      create table forms_encryption_key (id uuid primary key, organization_id uuid not null);
      create table text_logs (id uuid primary key, tenant_id text);
      create table global_settings (id uuid primary key, value text);
      create table messages (id uuid primary key, tenant_id uuid not null);
      create table message_recipients (id uuid primary key, message_id uuid not null);
      create table privacy_governance_operations (id uuid primary key, tenant_id uuid not null);
    `)
    em = createPgEntityManager(client)
  }, 120_000)

  afterAll(async () => {
    try {
      await client?.end()
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  async function seedTenant(tenantId: string) {
    const orgRoot = randomUUID()
    const orgChild = randomUUID()
    const user = randomUUID()
    const session = randomUUID()
    const cartA = randomUUID()
    const cartB = randomUUID()
    await client.query('insert into tenants (id, is_active, deleted_at) values ($1, true, null)', [tenantId])
    await client.query('insert into organizations (id, tenant_id) values ($1, $2)', [orgRoot, tenantId])
    await client.query('insert into organizations (id, tenant_id, parent_id) values ($1, $2, $3)', [orgChild, tenantId, orgRoot])
    await client.query('insert into users (id, tenant_id, organization_id) values ($1, $2, $3)', [user, tenantId, orgChild])
    await client.query('insert into sessions (id, user_id) values ($1, $2)', [session, user])
    await client.query('insert into session_audits (id, session_id) values ($1, $2)', [randomUUID(), session])
    await client.query('insert into user_prefs (id, user_id) values ($1, $2)', [randomUUID(), user])
    await client.query('insert into notes (id, tenant_id, user_id) values ($1, $2, $3)', [randomUUID(), tenantId, user])
    await client.query('insert into notes (id, tenant_id, user_id) values ($1, null, $2)', [randomUUID(), user])
    await client.query(`insert into carts (id, tenant_id, kind, proposed_to_cart_id) values ($1, $2, 'basket', null)`, [cartA, tenantId])
    await client.query(`insert into carts (id, tenant_id, kind, proposed_to_cart_id) values ($1, $2, 'proposal', $3)`, [cartB, tenantId, cartA])
    await client.query('insert into forms_encryption_key (id, organization_id) values ($1, $2)', [randomUUID(), orgChild])
    await client.query('insert into text_logs (id, tenant_id) values ($1, $2)', [randomUUID(), tenantId])
    const messageId = randomUUID()
    await client.query('insert into messages (id, tenant_id) values ($1, $2)', [messageId, tenantId])
    await client.query('insert into message_recipients (id, message_id) values ($1, $2)', [randomUUID(), messageId])
    await client.query('insert into privacy_governance_operations (id, tenant_id) values ($1, $2)', [randomUUID(), tenantId])
    return { user }
  }

  async function countAll(): Promise<Record<string, number>> {
    const tables = ['tenants', 'organizations', 'users', 'sessions', 'session_audits', 'user_prefs', 'notes', 'carts', 'forms_encryption_key', 'text_logs', 'global_settings', 'messages', 'message_recipients', 'privacy_governance_operations']
    const result: Record<string, number> = {}
    for (const table of tables) result[table] = Number((await client.query(`select count(*) from ${table}`)).rows[0].count)
    return result
  }

  beforeEach(async () => {
    await client.query('truncate tenants, organizations, users, sessions, session_audits, user_prefs, notes, carts, forms_encryption_key, text_logs, global_settings, messages, message_recipients, privacy_governance_operations cascade')
    await seedTenant(tenantA)
    await seedTenant(tenantB)
    await client.query('insert into global_settings (id, value) values ($1, $2)', [randomUUID(), 'keep'])
  })

  it('reports counts without deleting anything in dry-run mode', async () => {
    const before = await countAll()
    const result = await runTenantHardPurge(em, emptyContainer, { tenantId: tenantA, dryRun: true })
    expect(await countAll()).toEqual(before)
    const byTable = Object.fromEntries(result.tables.map((entry) => [entry.table, entry.rows]))
    expect(byTable).toMatchObject({ tenants: 1, organizations: 2, users: 1, sessions: 1, session_audits: 1, notes: 2, carts: 2, forms_encryption_key: 1, text_logs: 1 })
    expect(byTable.global_settings).toBeUndefined()
  })

  it('refuses a real purge without matching confirmation', async () => {
    await expect(runTenantHardPurge(em, emptyContainer, { tenantId: tenantA, dryRun: false, confirm: tenantB }))
      .rejects.toMatchObject({ code: 'confirmation_mismatch' })
  })

  it('deletes every row of the tenant (including self-ref RESTRICT, org-only, and nullable tenant_id FKs) and leaves other tenants untouched', async () => {
    const result = await runTenantHardPurge(em, emptyContainer, { tenantId: tenantA, dryRun: false, confirm: tenantA })
    expect(result.totalRows).toBeGreaterThanOrEqual(12)
    expect(await countAll()).toEqual({
      tenants: 1, organizations: 2, users: 1, sessions: 1, session_audits: 1, user_prefs: 1, notes: 2, carts: 2, forms_encryption_key: 1, text_logs: 1, global_settings: 1, messages: 1, message_recipients: 2, privacy_governance_operations: 1,
    })
    const remainingTenant = await client.query('select id from tenants')
    expect(remainingTenant.rows[0].id).toBe(tenantB)
  })

  it('aborts atomically when another tenant references purged rows', async () => {
    const { user } = await (async () => ({ user: (await client.query('select id from users where tenant_id = $1', [tenantA])).rows[0].id as string }))()
    await client.query('insert into notes (id, tenant_id, user_id) values ($1, $2, $3)', [randomUUID(), tenantB, user])
    const before = await countAll()
    await expect(runTenantHardPurge(em, emptyContainer, { tenantId: tenantA, dryRun: false, confirm: tenantA }))
      .rejects.toBeInstanceOf(TenantHardPurgeError)
    expect(await countAll()).toEqual(before)
  })

  it('refuses to purge the only active tenant of the installation (ignoring soft-deleted/inactive tenants)', async () => {
    await client.query('update tenants set deleted_at = now() where id = $1', [tenantB])
    await expect(runTenantHardPurge(em, emptyContainer, { tenantId: tenantA, dryRun: true }))
      .rejects.toMatchObject({ code: 'last_tenant' })
    await client.query('update tenants set deleted_at = null, is_active = false where id = $1', [tenantB])
    await expect(runTenantHardPurge(em, emptyContainer, { tenantId: tenantA, dryRun: true }))
      .rejects.toMatchObject({ code: 'last_tenant' })
  })

  it('enforces assertTenantPurgeInterlock before deleting', async () => {
    const blockedContainer = createContainer()
    blockedContainer.register({
      [TENANT_PURGE_INTERLOCK_DI_KEY]: asValue({
        assertCanMutateTenant: async () => {
          throw new CrudHttpError(409, { error: 'Privacy purge in progress' })
        },
      }),
    })
    await expect(runTenantHardPurge(em, blockedContainer, { tenantId: tenantA, dryRun: false, confirm: tenantA }))
      .rejects.toMatchObject({ status: 409 })
  })

  it('reports unknown tenants', async () => {
    await expect(runTenantHardPurge(em, emptyContainer, { tenantId: randomUUID(), dryRun: true }))
      .rejects.toMatchObject({ code: 'tenant_not_found' })
  })

  it('does not take advisory or FOR UPDATE row locks during dry-run', async () => {
    const executedSql: string[] = []
    const trackingEm = {
      fork: () => trackingEm,
      execute: async (sql: string, params: unknown[] = []) => {
        executedSql.push(sql)
        return (await client.query(toPgPlaceholders(sql), params)).rows
      },
      transactional: async <T>(fn: (tx: typeof trackingEm) => Promise<T>): Promise<T> => {
        await client.query('begin')
        try {
          const result = await fn(trackingEm)
          await client.query('commit')
          return result
        } catch (error) {
          await client.query('rollback')
          throw error
        }
      },
    } as unknown as EntityManager

    await runTenantHardPurge(trackingEm, emptyContainer, { tenantId: tenantA, dryRun: true })
    expect(executedSql.some((sql) => /pg_advisory_xact_lock|for update/i.test(sql))).toBe(false)
  })

  it('deletes privacy parent_links children and preserves retained_evidence tables when module privacy metadata is registered', async () => {
    const previousModules = tryGetModules()
    registerModules([
      {
        id: 'messages',
        privacy: {
          dataClasses: [],
          tenantPurge: {
            message_recipients: {
              kind: 'parent_links',
              links: [{ column: 'message_id', parentTable: 'messages', parentColumn: 'id' }],
            },
          },
        },
      },
      {
        id: 'privacy',
        privacy: {
          dataClasses: [],
          tenantPurge: {
            privacy_governance_operations: {
              kind: 'retained_evidence',
              reason: 'Retained governance evidence',
            },
          },
        },
      },
    ] as never)
    try {
      await runTenantHardPurge(em, emptyContainer, { tenantId: tenantA, dryRun: false, confirm: tenantA })
      const counts = await countAll()
      expect(counts.messages).toBe(1)
      expect(counts.message_recipients).toBe(1)
      expect(counts.privacy_governance_operations).toBe(2)
    } finally {
      registerModules((previousModules ?? []) as never)
    }
  })

  it('swallows post-commit searchService resolution failures and still emits directory.tenant.purged', async () => {
    const emitMock = jest.mocked(emitDirectoryEvent)
    emitMock.mockClear()
    const failingSearchContainer = createContainer()
    failingSearchContainer.register({
      searchService: asFunction(() => {
        throw new Error('search factory failed')
      }),
    })
    const result = await runTenantHardPurge(em, failingSearchContainer, {
      tenantId: tenantA,
      dryRun: false,
      confirm: tenantA,
      actorId: 'actor-1',
    })
    expect(result.dryRun).toBe(false)
    expect(result.externalCleanup.searchPurgedEntities).toBe(0)
    expect(emitMock).toHaveBeenCalledWith(
      'directory.tenant.purged',
      expect.objectContaining({ id: tenantA, actorId: 'actor-1' }),
      { tenantId: null, organizationId: null },
    )
  })
})
