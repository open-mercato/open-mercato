import { randomUUID } from 'node:crypto'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import { CompiledQuery, sql } from 'kysely'
import type { StartedTestContainer } from 'testcontainers'
import { CommunicationChannel } from '@open-mercato/core/modules/communication_channels/data/entities'
import * as customerEntities from '../../../data/entities'
import { resolveSharedChannelRelation } from '../../../lib/conversationShares'
import { loadLastContactedAt, type LastContactAccess } from '../../../lib/interactionRecency'
import { getPgSessionConfig } from '@open-mercato/shared/lib/db/session'

const describeBenchmark = process.env.OM_PG_INTEGRATION === '1' && process.env.OM_INTERACTION_RECENCY_BENCHMARK === '1'
  ? describe
  : describe.skip

const populations = [
  { name: 'A', parentCount: 100, interactionsPerParent: 1000, organizations: 1, statements: 1 },
  { name: 'B', parentCount: 100, interactionsPerParent: 1000, organizations: 3, statements: 1 },
  { name: 'C', parentCount: 1000, interactionsPerParent: 100, organizations: 3, statements: 10 },
]
const shareCount = 600
const channelCount = 600
const requestNow = new Date('2026-12-19T12:00:00Z')

async function seedPopulation(em: EntityManager, population: typeof populations[number]) {
  const tenantId = randomUUID()
  const organizationIds = Array.from({ length: population.organizations }, () => randomUUID())
  const people = Array.from({ length: population.parentCount }, (_unused, index) =>
    em.create(customerEntities.CustomerEntity, {
      id: randomUUID(), tenantId, organizationId: organizationIds[index % organizationIds.length],
      kind: 'person', displayName: `Person ${index}`,
    }),
  )
  const privateEmails = Array.from({ length: people.length * population.interactionsPerParent / 10 }, (_unused, index) => {
    const personIndex = index % people.length
    const personEntity = people[personIndex]
    const organizationId = personEntity.organizationId
    const authorId = randomUUID()
    let channelId: string | null = null
    if (index < shareCount) {
      em.create(customerEntities.CustomerEmailConversationShare, {
        tenantId, organizationId, personEntity, ownerUserId: authorId, sharedByUserId: authorId,
      })
    } else if (index < shareCount + channelCount) {
      channelId = randomUUID()
      em.create(CommunicationChannel, {
        id: channelId, tenantId, organizationId, userId: authorId, providerKey: 'fixture',
        channelType: 'email', visibility: 'shared', displayName: `Mailbox ${index}`,
      })
    }
    return {
      person_id: personEntity.id, organization_id: organizationId, author_id: authorId, channel_id: channelId,
      person_index: personIndex, start_index: Math.floor(index / people.length) * 10,
    }
  })
  await em.flush()
  const database = em.getKysely()
  await sql`
    insert into customer_interactions (
      tenant_id, organization_id, entity_id, author_user_id, channel_id,
      interaction_type, visibility, status, occurred_at, created_at, updated_at
    )
    select ${tenantId}::uuid, seed.organization_id, seed.person_id, seed.author_id,
      case when slot = 0 then seed.channel_id end,
      (array['email', 'call', 'meeting', 'task', 'note'])[1 + slot % 5],
      case when slot = 0 then 'private' when slot = 5 then 'shared' end,
      (array['done', 'completed', 'planned', 'canceled'])[1 + (seed.start_index + seed.person_index + slot) % 4],
      ${requestNow}::timestamptz - (seed.start_index + slot + 1) * interval '1 hour', now(), now()
    from jsonb_to_recordset(${JSON.stringify(privateEmails)}::jsonb) as seed(
      person_id uuid, organization_id uuid, author_id uuid, channel_id uuid, person_index integer, start_index integer
    )
    cross join generate_series(0, 9) as history(slot)
  `.execute(database)
  await sql`analyze customer_interactions, customer_email_conversation_shares, communication_channels`.execute(database)
  const access: LastContactAccess = {
    allowedOrganizationIds: organizationIds, viewerUserId: randomUUID(),
    accessPredicate: null, sharedChannelRelation: resolveSharedChannelRelation(em),
  }
  const parents = people.map(({ id, organizationId }) => ({ id, organizationId }))
  return { em, tenantId, parents, access, requestNow, target: 'entity' as const }
}

describeBenchmark('interaction recency PostgreSQL benchmark', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: 'recency_bench', POSTGRES_USER: 'recency_bench', POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      entities: [...Object.values(customerEntities), CommunicationChannel],
      host: postgres.getHost(), port: postgres.getMappedPort(5432), dbName: 'recency_bench', user: 'recency_bench', password,
      driverOptions: getPgSessionConfig(),
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  it.each(populations)('measures $name with $parentCount parents across $organizations organizations', async (population) => {
    const em = orm.em.fork()
    const database = em.getKysely()
    try {
      const input = await seedPopulation(em, population)
      const executions = jest.spyOn(database.getExecutor(), 'executeQuery')
      await loadLastContactedAt(input)
      expect(executions).toHaveBeenCalledTimes(population.statements)
      const [aggregate] = executions.mock.calls[0]
      const plan = await database.executeQuery<{ 'QUERY PLAN': string }>(
        CompiledQuery.raw(`EXPLAIN (ANALYZE, BUFFERS) ${aggregate.sql}`, [...aggregate.parameters]),
      )
      const milliseconds: number[] = []
      for (let run = 0; run < 20; run += 1) {
        executions.mockClear()
        const start = performance.now()
        await loadLastContactedAt(input)
        milliseconds.push(performance.now() - start)
        expect(executions).toHaveBeenCalledTimes(population.statements)
      }
      milliseconds.sort((left, right) => left - right)
      const percentile = (fraction: number) => Number(milliseconds[Math.ceil(fraction * milliseconds.length) - 1].toFixed(2))
      process.stdout.write(`${JSON.stringify({
        ...population, statements: executions.mock.calls.length, warmRuns: milliseconds.length,
        p50Ms: percentile(0.5), p95Ms: percentile(0.95),
        plan: plan.rows.map((row) => row['QUERY PLAN']),
      }, null, 2)}\n`)
    } finally {
      jest.restoreAllMocks()
      await orm.schema.clear()
    }
  }, 120_000)
})
