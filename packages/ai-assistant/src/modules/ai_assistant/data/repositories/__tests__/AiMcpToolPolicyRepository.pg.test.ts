/** @jest-environment node */

import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM } from '@mikro-orm/postgresql'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  OPTIMISTIC_LOCK_CONFLICT_CODE,
  OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { AiMcpToolPolicy } from '../../entities'
import { Migration20261223120000_ai_mcp_tool_policies } from '../../../migrations/Migration20261223120000_ai_mcp_tool_policies'
import { AiMcpToolPolicyRepository } from '../AiMcpToolPolicyRepository'

const explicitPgUrl = process.env.OM_AI_ASSISTANT_PG_URL ?? ''
const describeWithPostgres =
  Boolean(explicitPgUrl) || process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

async function runMigrationUp(client: Client): Promise<void> {
  const migration = Object.create(
    Migration20261223120000_ai_mcp_tool_policies.prototype,
  ) as { up(): Promise<void> }
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: (statement: string) => statements.push(statement),
  })
  await migration.up()
  for (const statement of statements) {
    await client.query(statement)
  }
}

type Deferred = { promise: Promise<void>; resolve: () => void }

function deferred(): Deferred {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describeWithPostgres('AiMcpToolPolicyRepository snapshot consistency against PostgreSQL', () => {
  jest.setTimeout(120_000)

  let postgres: StartedTestContainer | undefined
  let connectionUrl: string
  let ormA: MikroORM
  let ormB: MikroORM

  beforeAll(async () => {
    if (explicitPgUrl) {
      connectionUrl = explicitPgUrl
    } else {
      const { GenericContainer, Wait } = await import('testcontainers')
      postgres = await new GenericContainer('postgres:16')
        .withEnvironment({
          POSTGRES_DB: 'ai_mcp_policies_repo_test',
          POSTGRES_USER: 'ai_mcp_policies_repo_test',
          POSTGRES_PASSWORD: 'ai_mcp_policies_repo_test',
        })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
        .start()
      connectionUrl = `postgres://ai_mcp_policies_repo_test:ai_mcp_policies_repo_test@${postgres.getHost()}:${postgres.getMappedPort(5432)}/ai_mcp_policies_repo_test`
    }

    const adminClient = new Client({ connectionString: connectionUrl })
    await adminClient.connect()
    try {
      await adminClient.query(`DROP TABLE IF EXISTS "ai_mcp_tool_policies" CASCADE`)
      await runMigrationUp(adminClient)
    } finally {
      await adminClient.end()
    }

    const ormConfig = {
      clientUrl: connectionUrl,
      entities: [AiMcpToolPolicy],
      metadataProvider: ReflectMetadataProvider,
      allowGlobalContext: true,
      debug: false,
    }
    ormA = await MikroORM.init(ormConfig)
    ormB = await MikroORM.init(ormConfig)
  }, 120_000)

  afterAll(async () => {
    try {
      await ormA?.close(true)
      await ormB?.close(true)
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  it('returns consistent overrides and watermark (including deleted tombstones) across interleaved save and reset on separate connections', async () => {
    const tenantId = randomUUID()
    const orgId = randomUUID()
    const userA = randomUUID()
    const userB = randomUUID()

    const repoA = new AiMcpToolPolicyRepository(ormA.em.fork({ clear: true }))
    const repoB = new AiMcpToolPolicyRepository(ormB.em.fork({ clear: true }))

    // Seed a tenant-wide default row on connection B (retained through findWithDecryption alongside org rows)
    const tenantSeed = await repoB.applyPatch(
      { 'customers.update_person': 'deny' },
      {
        tenantId,
        organizationId: null,
        userId: userB,
        expectedUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
      },
    )
    expect(tenantSeed.changed).toBe(true)

    // Save org overrides on connection A using the tenant seed watermark
    const saved = await repoA.applyPatch(
      { 'staff.start_timer': 'direct', 'catalog.update_product': 'deny' },
      {
        tenantId,
        organizationId: orgId,
        userId: userA,
        expectedUpdatedAt: tenantSeed.updatedAt,
      },
    )
    expect(saved.changed).toBe(true)

    // Connection B starts a reset transaction that soft-deletes all org overrides and holds before commit
    const resetStarted = deferred()
    const allowCommit = deferred()
    const resetPromise = ormB.em.fork({ clear: true }).transactional(async (txEm) => {
      const txRepo = new AiMcpToolPolicyRepository(txEm)
      const res = await txRepo.replaceScopeOverrides(
        {},
        {
          tenantId,
          organizationId: orgId,
          userId: userB,
          expectedUpdatedAt: saved.updatedAt,
          txEm,
        },
      )
      resetStarted.resolve()
      await allowCommit.promise
      return res
    })

    await resetStarted.promise

    // While B's reset is uncommitted, A's snapshot sees the exact pre-reset overrides AND pre-reset updatedAt
    const beforeCommit = await repoA.getScopeSnapshot({ tenantId, organizationId: orgId }, ormA.em.fork({ clear: true }))
    expect(beforeCommit).toEqual({
      orgOverrides: {
        'catalog.update_product': 'deny',
        'staff.start_timer': 'direct',
      },
      tenantOverrides: {
        'customers.update_person': 'deny',
      },
      updatedAt: saved.updatedAt,
    })

    allowCommit.resolve()
    const resetResult = await resetPromise
    expect(resetResult.changed).toBe(true)
    expect(resetResult.clearedCount).toBe(2)

    // After B commits the reset, A's snapshot returns empty orgOverrides AND the soft-delete tombstone updatedAt
    const afterCommit = await repoA.getScopeSnapshot({ tenantId, organizationId: orgId }, ormA.em.fork({ clear: true }))
    expect(afterCommit).toEqual({
      orgOverrides: {},
      tenantOverrides: {
        'customers.update_person': 'deny',
      },
      updatedAt: resetResult.updatedAt,
    })
    expect(Date.parse(afterCommit.updatedAt!)).toBeGreaterThan(Date.parse(saved.updatedAt!))

    // A write carrying the pre-reset watermark must fail with 409 optimistic_lock_conflict
    const staleWrite = await repoA
      .applyPatch(
        { 'staff.start_timer': 'approval' },
        {
          tenantId,
          organizationId: orgId,
          userId: userA,
          expectedUpdatedAt: saved.updatedAt,
        },
      )
      .catch((err) => err)
    expect(isCrudHttpError(staleWrite)).toBe(true)
    expect((staleWrite as { status: number }).status).toBe(409)
    expect((staleWrite as { body: { code?: string } }).body.code).toBe(OPTIMISTIC_LOCK_CONFLICT_CODE)

    // Interleaved save/reset loop on connection B while connection A continuously reads getScopeSnapshot
    const validStates = new Map<string, string>()
    validStates.set(
      afterCommit.updatedAt!,
      JSON.stringify({
        orgOverrides: afterCommit.orgOverrides,
        tenantOverrides: afterCommit.tenantOverrides,
      }),
    )

    let currentWatermark = afterCommit.updatedAt!
    let writerDone = false

    const writer = (async () => {
      try {
        for (let step = 0; step < 12; step += 1) {
          const writerRepo = new AiMcpToolPolicyRepository(ormB.em.fork({ clear: true }))
          const patchRes = await writerRepo.applyPatch(
            {
              'staff.start_timer': step % 2 === 0 ? 'direct' : 'approval',
              'catalog.update_product': step % 2 === 0 ? 'deny' : 'approval',
            },
            {
              tenantId,
              organizationId: orgId,
              userId: userB,
              expectedUpdatedAt: currentWatermark,
            },
          )
          currentWatermark = patchRes.updatedAt!
          validStates.set(
            currentWatermark,
            JSON.stringify({
              orgOverrides: patchRes.afterOverrides,
              tenantOverrides: { 'customers.update_person': 'deny' },
            }),
          )

          const resetRes = await writerRepo.replaceScopeOverrides(
            {},
            {
              tenantId,
              organizationId: orgId,
              userId: userB,
              expectedUpdatedAt: currentWatermark,
            },
          )
          currentWatermark = resetRes.updatedAt!
          validStates.set(
            currentWatermark,
            JSON.stringify({
              orgOverrides: {},
              tenantOverrides: { 'customers.update_person': 'deny' },
            }),
          )
        }
      } finally {
        writerDone = true
      }
    })()

    const observedSnapshots: Array<{ updatedAt: string | null; state: string }> = []
    const reader = (async () => {
      while (!writerDone) {
        const snap = await repoA.getScopeSnapshot({ tenantId, organizationId: orgId }, ormA.em.fork({ clear: true }))
        observedSnapshots.push({
          updatedAt: snap.updatedAt,
          state: JSON.stringify({
            orgOverrides: snap.orgOverrides,
            tenantOverrides: snap.tenantOverrides,
          }),
        })
      }
    })()

    await Promise.all([writer, reader])
    expect(observedSnapshots.length).toBeGreaterThan(0)

    // Every single snapshot read on connection A must match an exact committed state (no torn overrides/updatedAt pair)
    for (const observed of observedSnapshots) {
      expect(observed.updatedAt).not.toBeNull()
      expect(validStates.get(observed.updatedAt!)).toBe(observed.state)
    }
  })
})
