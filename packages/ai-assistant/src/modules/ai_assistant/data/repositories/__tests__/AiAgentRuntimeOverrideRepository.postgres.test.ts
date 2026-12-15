import { randomUUID } from 'node:crypto'
import { LockMode, MikroORM } from '@mikro-orm/postgresql'
import { AiAgentRuntimeOverride } from '../../entities'
import { AiAgentRuntimeOverrideRepository } from '../AiAgentRuntimeOverrideRepository'

jest.mock('../../../lib/llm-bootstrap', () => ({}))

const databaseUrl = process.env.OM_AI_SETTINGS_TEST_DATABASE_URL
const testWithPostgres = databaseUrl ? it : it.skip

function latch() {
  let release!: () => void
  const ready = new Promise<void>((resolve) => { release = resolve })
  return { ready, release }
}

testWithPostgres('a stale settings writer waits for a real row lock, refreshes the version, and preserves the winning editor on retry', async () => {
  const schema = `ai_settings_${randomUUID().replaceAll('-', '')}`
  const orm = await MikroORM.init({ entities: [AiAgentRuntimeOverride], clientUrl: databaseUrl, schema, pool: { min: 0, max: 4 } })
  const scope = { tenantId: randomUUID(), organizationId: randomUUID(), agentId: null }
  const held = latch()
  const finish = latch()
  let contender: Promise<unknown> | undefined
  let winningWriter: Promise<unknown> | undefined
  try {
    const ddl = await orm.schema.getCreateSchemaSQL()
    await orm.schema.execute(ddl.replaceAll('on "ai_agent_runtime_overrides"', `on "${schema}"."ai_agent_runtime_overrides"`))
    const manager = orm.em.fork()
    const initial = manager.create(AiAgentRuntimeOverride, { ...scope, modelId: 'initial-model' })
    manager.persist(initial)
    await manager.flush()
    const staleManager = orm.em.fork()
    const staleRepository = new AiAgentRuntimeOverrideRepository(staleManager)
    const staleRecord = await staleRepository.getExact(scope)
    expect(staleRecord?.modelId).toBe('initial-model')
    const expectedUpdatedAt = staleRecord!.updatedAt.toISOString()
    winningWriter = orm.em.fork().transactional(async (transaction) => {
      const current = await transaction.findOneOrFail(AiAgentRuntimeOverride, { id: initial.id, ...scope }, { lockMode: LockMode.PESSIMISTIC_WRITE })
      current.modelId = 'winning-model'
      current.updatedAt = new Date(current.updatedAt.getTime() + 5_000)
      await transaction.flush()
      held.release()
      await finish.ready
    })
    await held.ready
    contender = staleRepository.upsertDefault({ modelId: 'stale-model', baseURL: 'https://proxy.example.invalid' }, { ...scope, expectedUpdatedAt })
    const result = contender.then(() => 'unexpected-success', (error: unknown) => error)
    let waiting = false
    const deadline = Date.now() + 5_000
    while (!waiting && Date.now() < deadline) {
      const rows: Array<{ count: number }> = await orm.em.getConnection().execute("select count(*)::int as count from pg_stat_activity where wait_event_type = 'Lock' and query like ?", [`%${schema}%ai_agent_runtime_overrides%`])
      waiting = rows[0].count > 0
      if (!waiting) await new Promise<void>((resolve) => setTimeout(resolve, 10))
    }
    expect(waiting).toBe(true)
    finish.release()
    await winningWriter
    expect(await result).toMatchObject({ status: 409, body: { code: 'optimistic_lock_conflict' } })
    await expect(staleRepository.upsertDefault({ modelId: 'stale-model' }, { ...scope, expectedUpdatedAt })).rejects.toMatchObject({ status: 409 })
    await expect(staleRepository.clearDefault({ ...scope, expectedUpdatedAt })).rejects.toMatchObject({ status: 409 })
    const winner = await orm.em.fork().findOneOrFail(AiAgentRuntimeOverride, { id: initial.id, ...scope })
    expect(winner.modelId).toBe('winning-model')
    expect(winner.baseUrl).toBeNull()
    const updated = await staleRepository.upsertDefault({ baseURL: 'https://accepted.example.invalid' }, { ...scope, expectedUpdatedAt: winner.updatedAt.toISOString() })
    expect(updated.modelId).toBe('winning-model')
    expect(updated.baseUrl).toBe('https://accepted.example.invalid')
  } finally {
    finish.release()
    await Promise.allSettled([winningWriter, contender].filter((pending) => pending !== undefined))
    try {
      await orm.em.getConnection().execute(`drop schema if exists "${schema}" cascade`)
    } finally {
      await orm.close(true)
    }
  }
}, 20_000)
