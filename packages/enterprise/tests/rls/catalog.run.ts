import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
<<<<<<< HEAD
=======
import { EntitySchema } from '@mikro-orm/core'
import { sql } from 'kysely'
>>>>>>> 0c535e44b2 (fix(db): repair read-replica routing for CRUD, search, and RLS recovery (#13663))
import { Client, Pool, type PoolClient } from 'pg'
import type { BoundaryClient } from '../../src/lib/rls/runtime/pool'
import { quoteBoundaryIdentifier } from '../../src/lib/rls/runtime/config'
import { assertTenantTableInventory, parseTenantTableManifest, readTenantCatalog } from '../../src/lib/rls/runtime/manifest'
import { verifyRuntimeDatabaseRole } from '../../src/lib/rls/runtime/roles'
import { reconcileTenantTablePolicies, rollbackTenantTablePolicies, tenantPolicyName, verifyTenantTablePolicies } from '../../src/lib/rls/runtime/policies'
import { createTenantBoundaryAdapter } from '../../src/lib/rls/runtime/registration'
import { installDatabaseTransportBoundary } from '../../src/lib/rls/runtime/transport'
import { createTenantMigrationHooks } from '../../src/lib/rls/runtime/migrations'
import { Migration20261113160000 } from '../../src/modules/tenant_boundaries/migrations/Migration20261113160000'
import { registerDatabaseModuleDeclarations } from '@open-mercato/shared/lib/db/declarations'
<<<<<<< HEAD
import { registerDatabaseRuntimeAdapter } from '@open-mercato/shared/lib/db/runtime'
=======
import { registerOrmEntityOwnership } from '@open-mercato/shared/lib/db/entityOwnership'
import { getOrm, registerOrmEntities } from '@open-mercato/shared/lib/db/mikro'
import { hasRoutedReadsInScope, withReadReplica } from '@open-mercato/shared/lib/db/read-routing'
import { ReplicaAwarePostgreSqlDriver } from '@open-mercato/shared/lib/db/replica-driver'
import { afterDatabaseMigrate, beforeDatabaseMigrate, registerDatabaseRuntimeAdapter } from '@open-mercato/shared/lib/db/runtime'
>>>>>>> 0c535e44b2 (fix(db): repair read-replica routing for CRUD, search, and RLS recovery (#13663))
import { currentTenantBoundaryScope, runWithTenantBoundary } from '../../src/lib/rls/runtime/scope'
import { createPerJobWorkerHandler } from '../../../cli/src/lib/worker-job-handler'
import { createEventBus } from '../../../events/src/bus'
import eventsWorker from '../../../events/src/modules/events/workers/events.worker'
import { databaseDeclarations as eventsDatabase } from '../../../events/src/modules/events/database'
import { runDatabaseCliCommand } from '@open-mercato/shared/lib/db/cli'
import type { EventBus } from '../../../events/src/types'

const databaseUrl = process.env.OM_RLS_TEST_DATABASE_URL
assert.ok(databaseUrl, 'Set OM_RLS_TEST_DATABASE_URL to an explicitly disposable PostgreSQL database')
const suffix = randomUUID().replaceAll('-', '')
const schema = `rls_catalog_test_${suffix}`
const role = `rls_catalog_test_${suffix}`
const maintenanceRole = `rls_maint_test_${suffix}`
const password = randomUUID()
const directory = await mkdtemp(path.join(tmpdir(), 'om-rls-catalog-test-'))
const manifestPath = path.join(directory, 'manifest.json')
const admin = new Pool({ connectionString: databaseUrl, max: 3, connectionTimeoutMillis: 5_000, query_timeout: 15_000 })
const runtimeUrl = new URL(databaseUrl)
runtimeUrl.username = role
runtimeUrl.password = password
const runtime = new Pool({ connectionString: runtimeUrl.toString(), max: 2, connectionTimeoutMillis: 5_000, query_timeout: 15_000 })
const maintenanceUrl = new URL(runtimeUrl)
maintenanceUrl.username = maintenanceRole
const maintenance = new Pool({ connectionString: maintenanceUrl.toString(), max: 1, connectionTimeoutMillis: 5_000, query_timeout: 15_000 })
const relation = `${quoteBoundaryIdentifier(schema)}."records"`
const quoteRole = quoteBoundaryIdentifier(role)
const tenantA = randomUUID()
const tenantB = randomUUID()
const rowA = randomUUID()
const rowB = randomUUID()
const manifest = parseTenantTableManifest({ version: 1, tables: [{
  schema, table: 'records', owner: 'runtime-fixture', classification: 'enforced', reason: 'Disposable policy canary',
  tenantColumn: 'tenant_id', tenantType: 'uuid', tenantNullable: false, policyVersion: 1,
}] })
let checks = 0

function sqlClient(client: PoolClient): BoundaryClient {
  return {
    query: (...arguments_: unknown[]) => Reflect.apply(client.query, client, arguments_),
    release: client.release.bind(client),
  }
}

async function withClient<Result>(pool: Pool, callback: (client: BoundaryClient) => Promise<Result>): Promise<Result> {
  const physical = await pool.connect()
  try { return await callback(sqlClient(physical)) } finally { physical.release() }
}

async function check(name: string, callback: () => Promise<void>): Promise<void> {
  await callback()
  checks += 1
  process.stdout.write(`PASS ${name}\n`)
}

const runtimeRole = () => withClient(runtime, (client) => verifyRuntimeDatabaseRole(client, [schema]))
const verifyPolicy = () => withClient(runtime, (client) => verifyTenantTablePolicies(client, manifest))
const reconcile = () => withClient(admin, (client) => reconcileTenantTablePolicies(client, manifest, role))

try {
  await writeFile(manifestPath, JSON.stringify(manifest))
  const database = (await admin.query<{ name: string }>('select current_database() as name')).rows[0].name
  await admin.query(`revoke temporary on database ${quoteBoundaryIdentifier(database)} from public`)
  await admin.query(`create role ${quoteRole} login password '${password}' nosuperuser nobypassrls nocreaterole nocreatedb noreplication noinherit`)
  await admin.query(`create role ${quoteBoundaryIdentifier(maintenanceRole)} login password '${password}' nosuperuser bypassrls nocreaterole nocreatedb noreplication noinherit`)
  await admin.query(`create schema ${quoteBoundaryIdentifier(schema)}`)
  await admin.query(`create table ${relation} (id uuid primary key, tenant_id uuid not null, label text not null)`)
  await admin.query(`grant usage on schema ${quoteBoundaryIdentifier(schema)} to ${quoteRole}`)
  await admin.query(`grant select, insert, update, delete on ${relation} to ${quoteRole}`)

  await check('restricted login passes catalog role preflight without requiring installed policies', async () => {
    assert.equal((await runtimeRole()).current_role, role)
    await withClient(runtime, async (client) => assertTenantTableInventory(manifest, await readTenantCatalog(client), 'preflight'))
    await assert.rejects(verifyPolicy(), /enabled and forced/)
  })

  for (const [name, enable, disable] of [
    ['superuser', 'superuser', 'nosuperuser'], ['bypass', 'bypassrls', 'nobypassrls'],
    ['role creation', 'createrole', 'nocreaterole'], ['database creation', 'createdb', 'nocreatedb'],
    ['replication', 'replication', 'noreplication'],
  ]) {
    await check(`unsafe ${name} runtime role is rejected`, async () => {
      await admin.query(`alter role ${quoteRole} ${enable}`)
      try { await assert.rejects(runtimeRole(), /unsafe/) } finally { await admin.query(`alter role ${quoteRole} ${disable}`) }
    })
  }

  await check('NOINHERIT membership still blocks SET ROLE escalation', async () => {
    const parent = quoteBoundaryIdentifier(`parent_${suffix}`)
    await admin.query(`create role ${parent} nologin`)
    try {
      await admin.query(`grant ${parent} to ${quoteRole}`)
      try { await assert.rejects(runtimeRole(), /unsafe/) } finally { await admin.query(`revoke ${parent} from ${quoteRole}`) }
    } finally { await admin.query(`drop role ${parent}`) }
  })

  await check('effective database CREATE and TEMP privileges are rejected', async () => {
    for (const privilege of ['create', 'temporary']) {
      await admin.query(`grant ${privilege} on database ${quoteBoundaryIdentifier(database)} to ${quoteRole}`)
      try { await assert.rejects(runtimeRole(), /unsafe/) } finally {
        await admin.query(`revoke ${privilege} on database ${quoteBoundaryIdentifier(database)} from ${quoteRole}`)
      }
    }
  })

  await check('effective schema CREATE privileges are rejected even outside the canary schema', async () => {
    const other = quoteBoundaryIdentifier(`other_${suffix}`)
    await admin.query(`create schema ${other}`)
    try {
      await admin.query(`grant create on schema ${other} to ${quoteRole}`)
      try { await assert.rejects(runtimeRole(), /application schemas/) } finally { await admin.query(`revoke create on schema ${other} from ${quoteRole}`) }
    } finally { await admin.query(`drop schema ${other}`) }
  })

  await check('TRUNCATE and grant-option privileges are rejected', async () => {
    await admin.query(`grant truncate on ${relation} to ${quoteRole}`)
    try { await assert.rejects(runtimeRole(), /truncate or delegate/) } finally { await admin.query(`revoke truncate on ${relation} from ${quoteRole}`) }
    await admin.query(`grant select on ${relation} to ${quoteRole} with grant option`)
    try { await assert.rejects(runtimeRole(), /truncate or delegate/) } finally { await admin.query(`revoke grant option for select on ${relation} from ${quoteRole}`) }
    await admin.query(`grant select(label) on ${relation} to ${quoteRole} with grant option`)
    try { await assert.rejects(runtimeRole(), /truncate or delegate/) } finally {
      await admin.query(`revoke select(label) on ${relation} from ${quoteRole}`)
    }
  })

  await check('runtime object ownership is rejected', async () => {
    await admin.query(`alter table ${relation} owner to ${quoteRole}`)
    try { await assert.rejects(runtimeRole(), /own, truncate/) } finally {
      await admin.query(`alter table ${relation} owner to current_user`)
      await admin.query(`grant select, insert, update, delete on ${relation} to ${quoteRole}`)
    }
  })

  await check('PUBLIC-executable application SECURITY DEFINER functions are rejected', async () => {
    const name = `${quoteBoundaryIdentifier(schema)}."unsafe_function"`
    await admin.query(`create function ${name}() returns integer language sql security definer as 'select 1'`)
    try { await assert.rejects(runtimeRole(), /SECURITY DEFINER/) } finally { await admin.query(`drop function ${name}()`) }
  })

  await check('an unknown SQL tenant table blocks manifest coverage', async () => {
    const other = `${quoteBoundaryIdentifier(schema)}."unclassified"`
    await admin.query(`create table ${other}(tenant_id uuid not null)`)
    try {
      await withClient(runtime, async (client) => {
        const tables = await readTenantCatalog(client)
        assert.throws(() => assertTenantTableInventory(manifest, tables, 'preflight'), /unclassified/)
      })
    } finally { await admin.query(`drop table ${other}`) }
  })

  await check('nullable or non-UUID tenant columns cannot satisfy the reviewed canary', async () => {
    await admin.query(`alter table ${relation} alter column tenant_id drop not null`)
    try {
      await withClient(runtime, async (client) => {
        const tables = await readTenantCatalog(client)
        assert.throws(() => assertTenantTableInventory(manifest, tables, 'preflight'), /differs/)
      })
    } finally { await admin.query(`alter table ${relation} alter column tenant_id set not null`) }
    await admin.query(`alter table ${relation} alter column tenant_id type text using tenant_id::text`)
    try {
      await withClient(runtime, async (client) => {
        const tables = await readTenantCatalog(client)
        assert.throws(() => assertTenantTableInventory(manifest, tables, 'preflight'), /differs/)
      })
    } finally { await admin.query(`alter table ${relation} alter column tenant_id type uuid using tenant_id::uuid`) }
  })

  await check('inheritance cannot silently extend the enforced canary', async () => {
    const child = `${quoteBoundaryIdentifier(schema)}."inherited_records"`
    await admin.query(`create table ${child}() inherits(${relation})`)
    try {
      await withClient(runtime, async (client) => {
        const tables = await readTenantCatalog(client)
        assert.throws(() => assertTenantTableInventory(manifest, tables, 'preflight'), /inheritance|unclassified/)
      })
    } finally { await admin.query(`drop table ${child}`) }
  })

  await check('canonical policies reconcile idempotently and enforce missing/wrong-tenant SQL', async () => {
    await reconcile()
    await reconcile()
    await verifyPolicy()
    await admin.query(`insert into ${relation} values($1,$2,'A'),($3,$4,'B')`, [rowA, tenantA, rowB, tenantB])
    await withClient(runtime, async (client) => {
      assert.deepEqual((await client.query(`select label from ${relation}`) as { rows: unknown[] }).rows, [])
      await client.query("select set_config('app.current_tenant_id',$1,false)", [tenantA])
      assert.deepEqual((await client.query(`select label from ${relation}`) as { rows: unknown[] }).rows, [{ label: 'A' }])
      await assert.rejects(Promise.resolve(client.query(`insert into ${relation} values($1,$2,'wrong')`, [randomUUID(), tenantB])), /row.level security/i)
      await assert.rejects(Promise.resolve(client.query(`update ${relation} set tenant_id=$1 where id=$2`, [tenantB, rowA])), /row.level security/i)
      assert.deepEqual((await client.query(`delete from ${relation} where id=$1 returning id`, [rowB]) as { rows: unknown[] }).rows, [])
    })
  })

  await check('the registered production adapter verifies actual ORM metadata before tenant queries', async () => {
    const guarded = new Pool({ connectionString: runtimeUrl.toString(), max: 1, connectionTimeoutMillis: 5_000 })
    const adapter = createTenantBoundaryAdapter({ enabled: true, poolMode: 'direct', schema, manifestPath }, {}, suffix)
    const lifecycle = adapter.configurePool(guarded, {
      id: 'primary', purpose: 'runtime', tables: 'primary',
      metadata: () => [{ schema, table: 'records', tenantColumn: 'tenant_id', tenantType: 'uuid', tenantNullable: false }],
    })
    try {
      await lifecycle.ready()
      assert.deepEqual((await guarded.query(`select label from ${relation}`)).rows, [])
      await runWithTenantBoundary({ kind: 'tenant', tenantId: tenantA, source: 'api' }, async () => {
        assert.deepEqual((await guarded.query(`select label from ${relation}`)).rows, [{ label: 'A' }])
      })
    } finally { await guarded.end(); lifecycle.dispose() }
  })

  await check('production readiness refuses unsafe roles and incomplete installed policies', async () => {
    for (const failure of ['role', 'policy']) {
      if (failure === 'role') await admin.query(`alter role ${quoteRole} createrole`)
      else await admin.query(`alter table ${relation} no force row level security`)
      const guarded = new Pool({ connectionString: runtimeUrl.toString(), max: 1, connectionTimeoutMillis: 5_000 })
      const adapter = createTenantBoundaryAdapter({ enabled: true, poolMode: 'direct', schema, manifestPath }, {}, `${suffix}-${failure}`)
      const lifecycle = adapter.configurePool(guarded, { id: 'fixture', purpose: 'runtime', tables: [`${schema}.records`] })
      try {
        await assert.rejects(lifecycle.ready(), failure === 'role' ? /unsafe/ : /enabled and forced/)
        await assert.rejects(guarded.query(`select label from ${relation}`), failure === 'role' ? /unsafe/ : /enabled and forced/)
      } finally {
        await guarded.end()
        lifecycle.dispose()
        if (failure === 'role') await admin.query(`alter role ${quoteRole} nocreaterole`)
        else await reconcile()
      }
    }
  })

  await check('unknown widening policies block startup and reconciliation without being overwritten', async () => {
    await admin.query(`create policy unexpected_widening on ${relation} using(true) with check(true)`)
    try {
      await assert.rejects(verifyPolicy(), /additional policies/)
      await assert.rejects(reconcile(), /unowned/)
      assert.equal((await admin.query('select count(*)::integer as count from pg_policy where polname=$1 and polrelid=$2::regclass', ['unexpected_widening', relation])).rows[0].count, 1)
    } finally { await admin.query(`drop policy unexpected_widening on ${relation}`) }
    await verifyPolicy()
  })

  await check('owned policy drift and missing FORCE fail runtime validation and can be repaired', async () => {
    await admin.query(`alter policy ${quoteBoundaryIdentifier(tenantPolicyName)} on ${relation} using(true) with check(true)`)
    await assert.rejects(verifyPolicy(), /canonical/)
    await reconcile()
    await admin.query(`alter table ${relation} no force row level security`)
    await assert.rejects(verifyPolicy(), /enabled and forced/)
    await reconcile()
    await verifyPolicy()
  })

  await check('accessible owner-rights views are rejected transitively', async () => {
    const first = `${quoteBoundaryIdentifier(schema)}."first_view"`
    const second = `${quoteBoundaryIdentifier(schema)}."second_view"`
    await admin.query(`create view ${first} as select * from ${relation}`)
    await admin.query(`create view ${second} as select * from ${first}`)
    await admin.query(`grant select on ${second} to ${quoteRole}`)
    try { await assert.rejects(verifyPolicy(), /dependent view/) } finally { await admin.query(`drop view ${first} cascade`) }
  })

  await check('maintenance role is verified separately and never lends its bypass pool to tenant work', async () => {
    const adapter = createTenantBoundaryAdapter({ enabled: true, poolMode: 'direct', schema, manifestPath }, {
      DATABASE_URL: runtimeUrl.toString(), OM_TENANT_RLS_MAINTENANCE_DATABASE_URL: maintenanceUrl.toString(),
    }, `${suffix}-maintenance`)
    await admin.query(`grant usage on schema ${quoteBoundaryIdentifier(schema)} to ${quoteBoundaryIdentifier(maintenanceRole)}`)
    await admin.query(`grant select on ${relation} to ${quoteBoundaryIdentifier(maintenanceRole)}`)
    const guarded = maintenance as unknown as import('../../src/lib/rls/runtime/pool').BoundaryPool
    const lifecycle = adapter.configurePool(guarded, { id: 'maintenance-regression', purpose: 'maintenance', tables: 'primary' })
    try {
      await lifecycle.ready()
      await assert.rejects(guarded.connect(), /explicit maintenance/)
      await runWithTenantBoundary({ kind: 'maintenance', source: 'cli', tenantId: null, operation: 'regression' }, async () => {
        const client = await guarded.connect()
        try {
          const result = await client.query(`select id from ${relation}`) as { rows: { id: string }[] }
          assert.deepEqual(result.rows.map((row) => row.id).sort(), [rowA, rowB].sort())
          await runWithTenantBoundary({ kind: 'tenant', source: 'worker', tenantId: tenantA }, async () => {
            await assert.rejects(guarded.connect(), /explicit maintenance/)
            await assert.rejects(Promise.resolve(client.query(`select id from ${relation}`)), /explicit maintenance/)
          })
        } finally { client.release() }
      })
    } finally {
      await maintenance.end()
      lifecycle.dispose()
    }
  })

  await check('restricted transport verifies physical roles and permits only its notification channel', async () => {
    const channel = `transport_${suffix}`
    const publisher = new Pool({ connectionString: runtimeUrl.toString(), max: 1, connectionTimeoutMillis: 5_000 })
    const listener = new Client({ connectionString: runtimeUrl.toString(), connectionTimeoutMillis: 5_000 })
    const publishing = installDatabaseTransportBoundary(publisher, { id: 'fixture.publisher', kind: 'pool', mode: 'publish', channel }, schema)
    const listening = installDatabaseTransportBoundary(listener, { id: 'fixture.listener', kind: 'client', mode: 'listen', channel }, schema)
    try {
      await listener.connect()
      await Promise.all([publishing.ready(), listening.ready()])
      await assert.rejects(publisher.query(`select id from ${relation}`), /rejects application SQL/)
      await assert.rejects(listener.query(`select id from ${relation}`), /rejects application SQL/)
      await listener.query(`LISTEN ${channel}`)
      let timer: ReturnType<typeof setTimeout> | undefined
      const received = new Promise<string>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Notification deadline exceeded')), 5_000)
        listener.once('notification', (message) => resolve(message.payload ?? ''))
      })
      try {
        await publisher.query('SELECT pg_notify($1, $2)', [channel, 'verified'])
        assert.equal(await received, 'verified')
      } finally { clearTimeout(timer) }
      const handle = await publisher.connect()
      await assert.rejects(handle.query('SELECT 1'), /rejects application SQL/)
      handle.release()
      await assert.rejects(handle.query('SELECT pg_notify($1, $2)', [channel, '{}']), /released/)
    } finally {
      await publisher.end()
      await listener.end()
      publishing.dispose()
      listening.dispose()
    }
  })

  await check('actual queue event retries and CLI scopes use restricted tenants and separate maintenance before container creation', async () => {
    const adapter = createTenantBoundaryAdapter({ enabled: true, poolMode: 'direct', schema, manifestPath }, {
      DATABASE_URL: runtimeUrl.toString(), OM_TENANT_RLS_MAINTENANCE_DATABASE_URL: maintenanceUrl.toString(),
    }, `${suffix}-entrypoints`)
    registerDatabaseRuntimeAdapter(adapter)
    const jobPool = new Pool({ connectionString: runtimeUrl.toString(), max: 1, connectionTimeoutMillis: 5_000, query_timeout: 10_000 })
    const maintenancePool = new Pool({ connectionString: maintenanceUrl.toString(), max: 1, connectionTimeoutMillis: 5_000, query_timeout: 10_000 })
    const runtimeLifecycle = adapter.configurePool(jobPool, { id: 'entrypoint-runtime', purpose: 'runtime', tables: [`${schema}.records`] })
    const maintenanceLifecycle = adapter.configurePool(maintenancePool, { id: 'entrypoint-maintenance', purpose: 'maintenance', tables: 'primary' })
    registerDatabaseModuleDeclarations([
      { moduleId: 'events', declarations: eventsDatabase },
      { moduleId: 'entrypoint-fixture', declarations: { bindingValidators: [async (identity) => {
        assert.equal(currentTenantBoundaryScope()?.context.kind, 'identity')
        const result = await jobPool.query(`select id from ${relation} where tenant_id=$1`, [identity.context.tenantId])
        return result.rowCount === 1
      }] } },
    ])
    const invocations: NonNullable<ReturnType<typeof currentTenantBoundaryScope>>[] = []
    let disposals = 0
    let deliveries = 0
    let fail = true
    const factory = async () => {
      const scope = currentTenantBoundaryScope()!
      assert.equal(scope.context.kind, 'tenant')
      invocations.push(scope)
      let bus: EventBus
      const resolve = <Result,>(name: string): Result => {
        if (name === 'eventBus') return bus as Result
        if (name === 'em') return { clear: () => assert.equal(currentTenantBoundaryScope(), scope) } as Result
        throw new Error('[internal] Unknown fixture service')
      }
      bus = createEventBus({ resolve, queueStrategy: 'local' })
      bus.on('fixture.event', async () => {
        const rows = await jobPool.query<{ id: string; actor: string }>(`select id,current_user as actor from ${relation}`)
        assert.deepEqual(rows.rows, [{ id: scope.context.tenantId === tenantA ? rowA : rowB, actor: role }])
        deliveries += 1
        if (fail) { fail = false; throw new Error('[internal] Deliberate event retry') }
      }, { persistent: true, id: 'fixture:persistent' })
      return { resolve, dispose: async () => { await new Promise<void>((resolve) => setImmediate(resolve)); assert.equal(currentTenantBoundaryScope(), scope); disposals += 1 } }
    }
    try {
      await runtimeLifecycle.ready()
      await maintenanceLifecycle.ready()
      const handler = createPerJobWorkerHandler([{ id: 'events:worker', queue: 'events', concurrency: 2, handler: (job, context) => eventsWorker(job as Parameters<typeof eventsWorker>[0], context as Parameters<typeof eventsWorker>[1]) }], factory)
      const job = (tenantId: string) => ({ id: randomUUID(), createdAt: new Date().toISOString(), payload: { event: 'fixture.event', payload: { tenantId }, options: { tenantId } } })
      const context = { queueName: 'events', jobId: 'fixture', attemptNumber: 1 }
      await assert.rejects(async () => handler(job(tenantA), context), /subscriber.*failed/i)
      await Promise.all([handler(job(tenantA), { ...context, attemptNumber: 2 }), handler(job(tenantB), context)])
      const beforeRejected = invocations.length
      await assert.rejects(async () => handler(job(randomUUID()), context), /persisted active tenant/)
      await assert.rejects(async () => handler({ ...job(tenantA), metadata: { tenantId: tenantB } }, context), /Conflicting/)
      assert.equal(invocations.length, beforeRejected)
      assert.equal(deliveries, 3)
      assert.equal(disposals, 3)
      assert.equal(new Set(invocations.map((scope) => scope.invocation.token)).size, 3)
      assert.ok(invocations.every((scope) => !scope.invocation.isActive()))
      await runDatabaseCliCommand({ command: 'fixture', databaseAccess: 'tenant-or-maintenance', run: async () => {
        assert.deepEqual((await jobPool.query(`select id from ${relation}`)).rows, [{ id: rowA }])
      } }, ['--tenant', tenantA], 'fixture:tenant')
      await runDatabaseCliCommand({ command: 'fixture', databaseAccess: 'maintenance', run: async () => {
        const result = await maintenancePool.query<{ id: string; actor: string }>(`select id,current_user as actor from ${relation} order by id`)
        assert.deepEqual(result.rows, [rowA, rowB].sort().map((id) => ({ id, actor: maintenanceRole })))
      } }, [], 'fixture:maintenance')
    } finally {
      await Promise.all([jobPool.end(), maintenancePool.end()])
      runtimeLifecycle.dispose()
      maintenanceLifecycle.dispose()
      delete (globalThis as Record<symbol, unknown>)[Symbol.for('@open-mercato/shared.databaseRuntime.v1')]
      delete (globalThis as Record<symbol, unknown>)[Symbol.for('@open-mercato/shared.databaseModuleDeclarations.v1')]
    }
  })

  await check('activated migration hooks preflight, reconcile, rollback and re-enable with no pending schema migrations', async () => {
    await admin.query(`grant create on schema ${quoteBoundaryIdentifier(schema)} to ${quoteBoundaryIdentifier(maintenanceRole)}`)
    await admin.query(`alter table ${relation} owner to ${quoteBoundaryIdentifier(maintenanceRole)}`)
    const env = { DATABASE_URL: runtimeUrl.toString(), OM_TENANT_RLS_MAINTENANCE_DATABASE_URL: maintenanceUrl.toString() }
    const configuration = { enabled: true, poolMode: 'direct', schema, manifestPath } as const
    const adapter = createTenantBoundaryAdapter(configuration, env, `${suffix}-migration`)
    registerDatabaseRuntimeAdapter(adapter)
    let failStorage = true
    registerDatabaseModuleDeclarations([{ moduleId: 'runtime-fixture', declarations: { storageProviders: [{
      id: 'runtime-fixture.storage', descriptor: { kind: 'fixture', schema, tables: ['storage_probe'], configuration: {} },
      provision: async (connection) => {
        await connection.query(`create table if not exists ${quoteBoundaryIdentifier(schema)}.storage_probe (id uuid primary key)`)
        if (failStorage) throw new Error('[internal] Deliberate storage provisioning failure')
      },
    }] } }])
    const previousEnvironment = process.env
    try {
      const hooks = createTenantMigrationHooks(configuration, env, async () => manifest)
      await hooks.beforeMigrate()
      await assert.rejects(hooks.afterMigrate(), /Deliberate storage provisioning failure/)
      assert.equal((await admin.query('select to_regclass($1) as relation', [`${schema}.storage_probe`])).rows[0].relation, null)
      failStorage = false
      await hooks.afterMigrate()
      await verifyPolicy()
      await hooks.rollbackPolicies()
      await assert.rejects(verifyPolicy(), /enabled and forced/)
      const migration = Object.create(Migration20261113160000.prototype) as Migration20261113160000
      process.env = { ...previousEnvironment, OM_TENANT_RLS: 'off' }
      await migration.up()
      await assert.rejects(verifyPolicy(), /enabled and forced/)
      process.env = { ...previousEnvironment, ...env, OM_TENANT_RLS: 'on', OM_TENANT_RLS_POOL_MODE: 'direct', OM_TENANT_RLS_SCHEMA: schema, OM_TENANT_RLS_MANIFEST: manifestPath }
      await migration.up()
      await hooks.beforeMigrate()
      await hooks.afterMigrate()
      await migration.down()
      await assert.rejects(verifyPolicy(), /enabled and forced/)
      await hooks.afterMigrate()
      await hooks.afterMigrate()
      await verifyPolicy()
    } finally {
      process.env = previousEnvironment
      delete (globalThis as Record<symbol, unknown>)[Symbol.for('@open-mercato/shared.databaseRuntime.v1')]
      delete (globalThis as Record<symbol, unknown>)[Symbol.for('@open-mercato/shared.databaseModuleDeclarations.v1')]
    }
  })

  await check('concurrent reconcilers serialize through a bounded advisory transaction lock', async () => {
    const results = await Promise.allSettled([reconcile(), reconcile()])
    for (const result of results) if (result.status === 'rejected') throw result.reason
    await verifyPolicy()
  })

  await check('exact-version rollback and no-pending re-enable preserve the canary boundary lifecycle', async () => {
    await withClient(admin, (client) => rollbackTenantTablePolicies(client, manifest, role))
    await assert.rejects(verifyPolicy(), /enabled and forced/)
    await reconcile()
    await verifyPolicy()
    await admin.query(`alter policy ${quoteBoundaryIdentifier(tenantPolicyName)} on ${relation} using(true)`)
    await assert.rejects(withClient(admin, (client) => rollbackTenantTablePolicies(client, manifest, role)), /canonical/)
    await reconcile()
  })
<<<<<<< HEAD
=======

  await check('an initially unreachable read replica drains, disposes, and re-registers its tenant-boundary pool before recovering', async () => {
    let allowReplicaConnections = false
    const activeSockets = new Set<net.Socket>()
    const upstreamHost = runtimeUrl.hostname || '127.0.0.1'
    const upstreamPort = Number(runtimeUrl.port || '5432')
    const proxy = net.createServer((clientSocket) => {
      activeSockets.add(clientSocket)
      clientSocket.on('close', () => activeSockets.delete(clientSocket))
      if (!allowReplicaConnections) {
        clientSocket.destroy()
        return
      }
      const upstream = net.createConnection({ host: upstreamHost, port: upstreamPort })
      activeSockets.add(upstream)
      upstream.on('close', () => activeSockets.delete(upstream))
      clientSocket.on('error', () => upstream.destroy())
      upstream.on('error', () => clientSocket.destroy())
      clientSocket.pipe(upstream)
      upstream.pipe(clientSocket)
    })
    await new Promise<void>((resolve, reject) => {
      proxy.once('error', reject)
      proxy.listen(0, '127.0.0.1', () => {
        proxy.off('error', reject)
        resolve()
      })
    })
    const address = proxy.address()
    assert.ok(address && typeof address === 'object')

    const replicaUrl = new URL(runtimeUrl.toString())
    replicaUrl.hostname = '127.0.0.1'
    replicaUrl.port = String(address.port)

    type ReplicaRecordRow = { id: string; tenantId: string; label: string }
    const replicaProbe = new EntitySchema<ReplicaRecordRow>({
      name: 'RlsCatalogReplicaProbeRecord',
      tableName: 'records',
      schema,
      properties: {
        id: { type: 'uuid', primary: true },
        tenantId: { type: 'uuid', fieldName: 'tenant_id' },
        label: { type: 'string' },
      },
    })

    const previousEnvironment = process.env
    const ormStatesKey = Symbol.for('@open-mercato/shared.ormStates')
    const runtimeStateKey = Symbol.for('@open-mercato/shared.databaseRuntime.v1')
    const observedReplicaPools: Array<{ pool: { ended?: boolean }; disposed: boolean }> = []
    let orm: Awaited<ReturnType<typeof getOrm>> | undefined

    try {
      delete (globalThis as Record<symbol, unknown>)[ormStatesKey]
      delete (globalThis as Record<symbol, unknown>)[runtimeStateKey]
      process.env = {
        NODE_ENV: 'test',
        OM_LOG_LEVEL: 'error',
        DATABASE_URL: runtimeUrl.toString(),
        DATABASE_READ_URL: replicaUrl.toString(),
        DATABASE_READ_SOURCES: 'api',
        DATABASE_READ_FAILURE_COOLDOWN_MS: '60000',
        DB_POOL_ACQUIRE_TIMEOUT: '2000',
        OM_TENANT_RLS: 'on',
        OM_TENANT_RLS_POOL_MODE: 'direct',
        OM_TENANT_RLS_SCHEMA: schema,
        OM_TENANT_RLS_MANIFEST: manifestPath,
        OM_TENANT_RLS_MAINTENANCE_DATABASE_URL: maintenanceUrl.toString(),
      }
      registerOrmEntities([replicaProbe])

      const baseAdapter = createTenantBoundaryAdapter(
        { enabled: true, poolMode: 'direct', schema, manifestPath },
        process.env,
        `${suffix}-replica-recovery`,
      )
      registerDatabaseRuntimeAdapter(Object.freeze({
        ...baseAdapter,
        configurePool: (pool, descriptor) => {
          const lifecycle = baseAdapter.configurePool(pool, descriptor)
          if (descriptor.id !== 'replica:0') return lifecycle
          const record = { pool: pool as { ended?: boolean }, disposed: false }
          observedReplicaPools.push(record)
          return Object.freeze({
            ready: () => lifecycle.ready(),
            dispose: () => {
              lifecycle.dispose()
              record.disposed = true
            },
          })
        },
      }))

      orm = await getOrm()
      assert.ok(orm.driver instanceof ReplicaAwarePostgreSqlDriver)
      const [replica] = orm.driver.readReplicas()
      assert.ok(replica)
      assert.equal(replica.health.status, 'cooling')
      assert.equal(observedReplicaPools.length, 1)

      // While the replica is cooling after failed readiness, reads fall back to primary with tenant RLS intact.
      await runWithTenantBoundary({ kind: 'tenant', source: 'api', tenantId: tenantA }, async () => {
        await withReadReplica(async () => {
          const em = orm!.em.fork({ clear: true, freshEventManager: true })
          const rows = await em.find(replicaProbe, {})
          assert.deepEqual(rows.map((row) => row.label), ['A'])
          const ro = await sql<{ ro: string }>`select current_setting('transaction_read_only') as ro`.execute(
            em.getKysely({ type: 'read' }),
          )
          assert.equal(ro.rows[0]?.ro, 'off')
          assert.equal(hasRoutedReadsInScope(), false)
        }, { source: 'api' })
      })

      // Bring the replica online and run the recovery probe: old pool must drain and dispose before re-registration.
      allowReplicaConnections = true
      await replica.health.probe()
      assert.equal(replica.health.status, 'healthy')
      assert.equal(observedReplicaPools.length, 2)
      assert.notEqual(observedReplicaPools[0].pool, observedReplicaPools[1].pool)
      assert.equal(observedReplicaPools[0].pool.ended, true)
      assert.equal(observedReplicaPools[0].disposed, true)

      // Recovered replica serves read-only sessions and strictly enforces tenant RLS boundaries.
      for (const [tenantId, expectedLabels] of [[tenantA, ['A']], [tenantB, ['B']]] as const) {
        await runWithTenantBoundary({ kind: 'tenant', source: 'api', tenantId }, async () => {
          await withReadReplica(async () => {
            const em = orm!.em.fork({ clear: true, freshEventManager: true })
            const ro = await sql<{ ro: string }>`select current_setting('transaction_read_only') as ro`.execute(
              em.getKysely({ type: 'read' }),
            )
            assert.equal(ro.rows[0]?.ro, 'on')
            const rows = await em.find(replicaProbe, {})
            assert.deepEqual(rows.map((row) => row.label), expectedLabels)
            assert.equal(hasRoutedReadsInScope(), true)
          }, { source: 'api' })
        })
      }

      // Absent tenant scope fails closed on the recovered replica as well.
      await withReadReplica(async () => {
        const em = orm!.em.fork({ clear: true, freshEventManager: true })
        const rows = await em.find(replicaProbe, {})
        assert.deepEqual(rows, [])
      }, { source: 'api' })
    } finally {
      if (orm) {
        await orm.close(true)
        const states = (globalThis as Record<symbol, { runtime?: { disposeReplicaPools?: () => void; lifecycle?: { dispose(): void } } }>)[ormStatesKey]
        states?.runtime?.disposeReplicaPools?.()
        states?.runtime?.lifecycle?.dispose()
      }
      delete (globalThis as Record<symbol, unknown>)[ormStatesKey]
      delete (globalThis as Record<symbol, unknown>)[runtimeStateKey]
      process.env = previousEnvironment
      for (const socket of activeSockets) socket.destroy()
      await new Promise<void>((resolve) => proxy.close(() => resolve()))
    }
  })

  await check('default startup and migration accept standalone ORM and SQL-only tables and reject inventory drift', async () => {
    class CustomerCanary {}
    class StandaloneRecord {}
    class UnownedRecord {}

    const fixtures = [
      [CustomerCanary, 'customer_entities'],
      [StandaloneRecord, 'inventory_orm_records'],
      [UnownedRecord, 'inventory_unowned_records'],
    ] as const
    for (const [entity, tableName] of fixtures) {
      new EntitySchema({
        class: entity, schema, tableName,
        properties: {
          id: { type: 'uuid', primary: true },
          tenantId: { type: 'uuid', fieldName: 'tenant_id' },
        },
      })
    }

    const inventorySchema = quoteBoundaryIdentifier(schema)
    const sqlTable = `${inventorySchema}.inventory_sql_records`
    const unownedTable = `${inventorySchema}.inventory_unowned_records`
    const columns = '(id uuid primary key, tenant_id uuid not null)'
    await admin.query(`drop table ${relation}`)
    for (const table of [`${inventorySchema}.customer_entities`, `${inventorySchema}.inventory_orm_records`, sqlTable]) {
      await admin.query(`create table ${table} ${columns}`)
      await admin.query(`grant select, insert, update, delete on ${table} to ${quoteRole}`)
    }
    await admin.query(`alter table ${inventorySchema}.customer_entities owner to ${quoteBoundaryIdentifier(maintenanceRole)}`)

    const sqlStorage = {
      schema, table: 'inventory_sql_records', tenantColumn: 'tenant_id', tenantType: 'uuid', tenantNullable: false,
      classification: 'deferred', reason: 'Disposable standalone SQL storage',
    } as const
    registerDatabaseModuleDeclarations([{ moduleId: 'inventory_sql_fixture', declarations: { storageTables: [sqlStorage] } }])
    registerOrmEntities([CustomerCanary, StandaloneRecord, UnownedRecord])
    registerOrmEntityOwnership([
      { entity: CustomerCanary, moduleId: 'customers', source: 'package', exportName: 'CustomerCanary' },
      { entity: StandaloneRecord, moduleId: 'inventory_orm_fixture', source: 'app', exportName: 'StandaloneRecord' },
    ])

    const previousEnvironment = process.env
    process.env = {
      NODE_ENV: 'test', OM_LOG_LEVEL: 'error', DATABASE_URL: runtimeUrl.toString(),
      OM_TENANT_RLS: 'on', OM_TENANT_RLS_POOL_MODE: 'direct', OM_TENANT_RLS_SCHEMA: schema,
      OM_TENANT_RLS_MAINTENANCE_DATABASE_URL: maintenanceUrl.toString(),
    }
    try {
      registerTenantBoundaryRuntime()
      await beforeDatabaseMigrate()
      await afterDatabaseMigrate()

      await admin.query(`create table ${unownedTable} ${columns}`)
      await assert.rejects(beforeDatabaseMigrate(), /unclassified tenant-bearing tables:.*inventory_unowned_records/)
      await assert.rejects(getOrm(), /unclassified tenant-bearing entity/)
      await admin.query(`drop table ${unownedTable}`)
      registerOrmEntities([CustomerCanary, StandaloneRecord])

      await admin.query(`alter table ${sqlTable} alter column tenant_id type text using tenant_id::text`)
      await assert.rejects(beforeDatabaseMigrate(), /table metadata differs/)
      await assert.rejects(getOrm(), /table metadata differs/)
      await admin.query(`alter table ${sqlTable} alter column tenant_id type uuid using tenant_id::uuid`)
      await admin.query(`alter table ${sqlTable} alter column tenant_id drop not null`)
      await assert.rejects(beforeDatabaseMigrate(), /table metadata differs/)
      await assert.rejects(getOrm(), /table metadata differs/)
      await admin.query(`alter table ${sqlTable} alter column tenant_id set not null`)

      await beforeDatabaseMigrate()
      const orm = await getOrm()
      try {
        assert.equal(orm.getMetadata().get(StandaloneRecord).tableName, 'inventory_orm_records')
      } finally {
        await orm.close(true)
      }

      registerDatabaseModuleDeclarations([{ moduleId: 'inventory_conflicting_fixture', declarations: {
        storageTables: [{ ...sqlStorage, table: 'customer_entities' }],
      } }])
      const conflicting = createTenantBoundaryAdapter({ enabled: true, poolMode: 'direct', schema }, process.env, `${suffix}-conflict`)
      const pool = new Pool({ connectionString: runtimeUrl.toString(), max: 1, connectionTimeoutMillis: 5_000 })
      const lifecycle = conflicting.configurePool(pool, { id: 'conflicting-inventory', purpose: 'runtime', tables: 'primary' })
      try {
        await assert.rejects(lifecycle.ready(), /conflicts with a built-in table owner/)
        await assert.rejects(conflicting.beforeMigrate!(), /conflicts with a built-in table owner/)
      } finally {
        await pool.end()
        lifecycle.dispose()
      }
    } finally {
      process.env = previousEnvironment
    }
  })
>>>>>>> 0c535e44b2 (fix(db): repair read-replica routing for CRUD, search, and RLS recovery (#13663))
} finally {
  await runtime.end()
  if (!maintenance.ended) await maintenance.end()
  try {
    await admin.query(`drop schema if exists ${quoteBoundaryIdentifier(schema)} cascade`)
    await admin.query(`drop role if exists ${quoteRole}`)
    await admin.query(`drop role if exists ${quoteBoundaryIdentifier(maintenanceRole)}`)
    const remaining = await admin.query('select exists(select 1 from pg_namespace where nspname=$1) as schema_exists, exists(select 1 from pg_roles where rolname=$2) as role_exists, exists(select 1 from pg_roles where rolname=$3) as maintenance_role_exists', [schema, role, maintenanceRole])
    assert.deepEqual(remaining.rows, [{ schema_exists: false, role_exists: false, maintenance_role_exists: false }])
  } finally { await admin.end(); await rm(directory, { recursive: true, force: true }) }
}
process.stdout.write(`Enterprise RLS catalog regression: ${checks} checks passed; disposable fixtures removed.\n`)
