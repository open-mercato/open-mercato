import { randomUUID } from 'node:crypto'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM } from '@mikro-orm/postgresql'
import { expect, test } from '@playwright/test'
import { createContainer } from 'awilix'
import { z } from 'zod'
import { resolveIntegrationDatabaseUrl, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { AiPendingAction } from '@open-mercato/ai-assistant/modules/ai_assistant/data/entities'
import { AiPendingActionRepository } from '@open-mercato/ai-assistant/modules/ai_assistant/data/repositories/AiPendingActionRepository'
import { executePendingActionConfirm } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/pending-action-executor'
import { AI_RAW_TOOL_AGENT_ID, AiPendingActionStateError } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/pending-action-types'
import { runPendingActionCleanup } from '@open-mercato/ai-assistant/modules/ai_assistant/workers/ai-pending-action-cleanup'

test('cleanup and competing approvals cannot replay a slow or interrupted mutation', async () => {
  const schema = `ai_claim_${randomUUID().replaceAll('-', '')}`
  const orm = await MikroORM.init({
    clientUrl: resolveIntegrationDatabaseUrl(),
    entities: [AiPendingAction],
    metadataProvider: ReflectMetadataProvider,
    schema,
    driverOptions: { options: `-c search_path=${schema} -c statement_timeout=10000` },
  })
  const scope = { tenantId: randomUUID(), organizationId: randomUUID(), userId: randomUUID() }
  const repo = () => new AiPendingActionRepository(orm.em.fork())
  const now = new Date()
  const afterCutoff = new Date(now.getTime() + 360_000)
  const afterExpiry = new Date(now.getTime() + 901_000)
  const input = {
    createdByUserId: scope.userId, agentId: AI_RAW_TOOL_AGENT_ID, channel: 'mcp' as const,
    toolName: 'fixture.write', idempotencyKey: randomUUID(), normalizedInput: {}, now, ttlSeconds: 900,
  }
  const expiredIds: string[] = []
  const sweep = (clock: Date) => runPendingActionCleanup({
    em: orm.em.fork(),
    now: clock,
    emitEvent: async (_, payload) => { expiredIds.push(payload.pendingActionId) },
  })
  const container = createContainer()
  let handlerCalls = 0
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const writeEffect = async () => {
    await orm.em.getConnection().execute('insert into effects default values')
  }
  const confirm = (action: AiPendingAction) => executePendingActionConfirm({
    action, agent: null, repo: repo(), now,
    ctx: { ...scope, container, isSuperAdmin: false, userFeatures: ['ai_assistant.pending_actions.approve'] },
    emitEvent: async () => {},
    tool: {
      name: input.toolName, description: 'Persist a test effect', isMutation: true,
      inputSchema: z.object({}), requiredFeatures: ['ai_assistant.pending_actions.approve'],
      handler: async () => {
        handlerCalls += 1
        await writeEffect()
        if (handlerCalls > 1) throw new Error('Duplicate handler invocation')
        started.resolve()
        await finish.promise
        return { recordId: action.id }
      },
    },
  })

  try {
    await orm.schema.create()
    await orm.em.getConnection().execute('create table encryption_maps (like public.encryption_maps)')
    await orm.em.getConnection().execute('create table effects (id serial primary key)')
    const { row } = await repo().create(input, scope)
    const staleCard = await repo().getById(row.id, scope)
    if (!staleCard) throw new Error('Missing approval fixture')
    const sweeper = repo()
    const [expiryCandidate] = await sweeper.listExpired(scope, afterExpiry)
    expect(expiryCandidate.id).toBe(row.id)
    const execution = confirm(row)
    try {
      await Promise.race([
        started.promise,
        execution.then((result) => {
          throw new Error(`Handler did not start (ok=${result.ok}, error=${JSON.stringify(result.executionResult?.error ?? null)})`)
        }),
      ])
      const [cleanup, duplicate] = await Promise.all([sweep(afterCutoff), confirm(staleCard)])
      expect(cleanup.rowsExpired).toBe(0)
      expect(duplicate.action.status).toBe('executing')
      await expect(sweeper.setStatus(row.id, 'expired', scope, { expectedStatus: 'pending', now: afterExpiry }))
        .rejects.toBeInstanceOf(AiPendingActionStateError)
      await expect(repo().setStatus(row.id, 'pending', scope)).rejects.toBeInstanceOf(AiPendingActionStateError)
      await expect(repo().setStatus(row.id, 'confirmed', scope, { expectedStatus: 'pending' }))
        .rejects.toBeInstanceOf(AiPendingActionStateError)
      expect(await repo().create({ ...input, now: afterExpiry }, scope))
        .toMatchObject({ reused: true, row: { id: row.id, status: 'executing' } })
    } finally {
      finish.resolve()
      await Promise.all([execution, sweep(afterExpiry)])
    }
    expect(await repo().getById(row.id, scope))
      .toMatchObject({ status: 'confirmed', executionResult: { recordId: row.id } })
    await expect(repo().setStatus(row.id, 'executing', scope)).rejects.toBeInstanceOf(AiPendingActionStateError)

    const interrupted = { ...input, idempotencyKey: randomUUID() }
    const { row: orphan } = await repo().create(interrupted, scope)
    await repo().setStatus(orphan.id, 'confirmed', scope, { expectedStatus: 'pending', now })
    expect(await repo().create({ ...interrupted, now: afterExpiry }, scope))
      .toMatchObject({ reused: true, row: { id: orphan.id, status: 'confirmed' } })
    await repo().setStatus(orphan.id, 'executing', scope, { now })
    await writeEffect()
    const { row: unclaimed } = await repo().create({ ...input, idempotencyKey: randomUUID() }, scope)
    await Promise.all([sweep(afterExpiry), confirm(orphan)])
    expect(expiredIds).toEqual([unclaimed.id])
    expect(await repo().create({ ...interrupted, now: afterExpiry }, scope))
      .toMatchObject({ reused: true, row: { id: orphan.id, status: 'executing', executionResult: null } })
    expect(handlerCalls).toBe(1)
    expect(await orm.em.getConnection().execute('select id from effects')).toHaveLength(2)

    await test.step('PostgreSQL permits only one overlapping pending-to-confirmed claim', async () => {
      const { row: approval } = await repo().create({ ...input, idempotencyKey: randomUUID() }, scope)
      const outcomes = await withClient(async (locker) => {
        const { rows: [{ pid: lockerPid }] } = await locker.query<{ pid: number }>('select pg_backend_pid() as pid')
        await locker.query('begin')
        let claims: Promise<PromiseSettledResult<AiPendingAction>[]> | null = null
        try {
          const locked = await locker.query(
            `select id from "${schema}".ai_pending_actions
             where id = $1 and tenant_id = $2 and organization_id = $3
             for update`,
            [approval.id, scope.tenantId, scope.organizationId],
          )
          expect(locked.rowCount).toBe(1)
          const claim = () => repo().setStatus(approval.id, 'confirmed', scope, { expectedStatus: 'pending', now })
          claims = Promise.allSettled([claim(), claim()])
          await withClient(async (observer) => {
            await expect.poll(async () => {
              const { rows } = await observer.query<{ count: number }>(
                `with recursive blocked(pid) as (
                   select pid from pg_stat_activity where $1 = any(pg_blocking_pids(pid))
                   union
                   select activity.pid from pg_stat_activity activity
                   join blocked on blocked.pid = any(pg_blocking_pids(activity.pid))
                 )
                 select count(*)::int as count from blocked`,
                [lockerPid],
              )
              return rows[0].count
            }, { message: 'Both claim transactions are waiting on the approval row', timeout: 5_000 }).toBe(2)
          })
        } finally {
          await locker.query('rollback')
          if (claims) await claims
        }
        return claims
      })

      expect(outcomes.find((result) => result.status === 'fulfilled')?.value)
        .toMatchObject({ id: approval.id, status: 'confirmed' })
      const rejected = outcomes.find((result) => result.status === 'rejected')
      expect(rejected?.reason).toBeInstanceOf(AiPendingActionStateError)
      expect(rejected?.reason).toMatchObject({ from: 'confirmed', to: 'confirmed' })
      expect(await repo().getById(approval.id, scope)).toMatchObject({ status: 'confirmed' })
    })
  } finally {
    await container.dispose()
    try {
      await orm.em.getConnection().execute(`drop schema if exists "${schema}" cascade`)
    } finally {
      await orm.close(true)
    }
  }
})
