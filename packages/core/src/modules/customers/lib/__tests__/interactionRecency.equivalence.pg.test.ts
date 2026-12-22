import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { CommunicationChannel } from '@open-mercato/core/modules/communication_channels/data/entities'
import * as customerEntities from '../../data/entities'
import { listGrantsForViewerOnPerson, listSharedChannelIds, resolveSharedChannelRelation } from '../conversationShares'
import { loadLastContactedAt } from '../interactionRecency'
import type { CustomerKyselyDb } from '../kysely'
import { applyEmailVisibilityFilter, applyRelationalEmailVisibilityFilter } from '../visibilityFilter'
import { getPgSessionConfig } from '@open-mercato/shared/lib/db/session'

const describePostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describePostgres('interaction recency email visibility on PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const first = { id: randomUUID(), organizationId }
  const second = { id: randomUUID(), organizationId }
  const other = { id: randomUUID(), organizationId: randomUUID() }
  const parents = [first, second, other]
  const owner = randomUUID()
  const mailboxOwner = randomUUID()
  const coworker = randomUUID()
  const users = [owner, mailboxOwner, coworker]
  const everyone = [...users, null]
  const channels = {
    shared: { id: randomUUID(), organizationId, userId: mailboxOwner, visibility: 'shared' },
    private: { id: randomUUID(), organizationId, userId: mailboxOwner, visibility: 'private' },
    deleted: { id: randomUUID(), organizationId, userId: mailboxOwner, visibility: 'shared', deletedAt: new Date() },
    other: { id: randomUUID(), organizationId: other.organizationId, userId: mailboxOwner, visibility: 'shared' },
    ownerless: { id: randomUUID(), organizationId, userId: null, visibility: 'shared' },
  }
  const requestNow = new Date('2026-01-31T12:00:00Z')
  const interactions: Array<{
    id: string
    personId: string
    occurredAt: Date
    visibleTo: Array<string | null>
  }> = []

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: 'recency', POSTGRES_USER: 'recency', POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      entities: [...Object.values(customerEntities), CommunicationChannel],
      host: postgres.getHost(), port: postgres.getMappedPort(5432), dbName: 'recency', user: 'recency', password,
      driverOptions: getPgSessionConfig(),
    })
    await orm.schema.create()
    const em = orm.em.fork()
    const people = parents.map((parent, index) => em.create(customerEntities.CustomerEntity, {
      ...parent, tenantId, kind: 'person', displayName: `Person ${index}`,
    }))
    const [granted, revoked, otherOrganization] = people
    for (const personEntity of [granted, revoked]) {
      em.create(customerEntities.CustomerEmailConversationShare, {
        tenantId, organizationId, personEntity, ownerUserId: owner, sharedByUserId: owner,
        deletedAt: personEntity === revoked ? new Date() : null,
      })
    }
    for (const [name, channel] of Object.entries(channels)) {
      em.create(CommunicationChannel, {
        ...channel, tenantId, providerKey: 'fixture', channelType: 'email', displayName: name,
      })
    }
    function addInteraction(
      entity: customerEntities.CustomerEntity,
      authorUserId: string,
      visibleTo: Array<string | null>,
      options: { channelId?: string; interactionType?: string; visibility?: string | null } = {},
    ) {
      const occurredAt = new Date(Date.UTC(2026, 0, interactions.length + 1))
      const id = randomUUID()
      em.create(customerEntities.CustomerInteraction, {
        id, tenantId, organizationId: entity.organizationId, entity, authorUserId, occurredAt,
        interactionType: 'email', status: 'done', visibility: 'private', ...options,
      })
      interactions.push({ id, personId: entity.id, occurredAt, visibleTo })
    }
    addInteraction(granted, owner, everyone, { interactionType: 'call' })
    addInteraction(granted, owner, everyone, { visibility: null })
    addInteraction(granted, owner, everyone, { visibility: 'shared' })
    addInteraction(granted, owner, users)
    addInteraction(granted, mailboxOwner, [mailboxOwner])
    addInteraction(revoked, owner, [owner])
    addInteraction(revoked, mailboxOwner, users, { channelId: channels.shared.id })
    addInteraction(revoked, mailboxOwner, [mailboxOwner], { channelId: channels.private.id })
    addInteraction(revoked, mailboxOwner, [mailboxOwner], { channelId: channels.deleted.id })
    addInteraction(revoked, mailboxOwner, [mailboxOwner], { channelId: channels.other.id })
    addInteraction(revoked, owner, users, { channelId: channels.ownerless.id })
    addInteraction(revoked, owner, [owner, coworker], { channelId: channels.shared.id })
    addInteraction(otherOrganization, mailboxOwner, users, { channelId: channels.other.id })
    addInteraction(otherOrganization, owner, [owner])
    await em.flush()
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  it.each([
    { viewer: 'conversation owner', currentUserId: owner },
    { viewer: 'mailbox owner', currentUserId: mailboxOwner },
    { viewer: 'coworker', currentUserId: coworker },
    { viewer: 'API key', currentUserId: null },
  ])('matches the person-scoped loaders for a $viewer', async ({ currentUserId }) => {
    const em = orm.em.fork()
    const database = em.getKysely<{
      customer_interactions: CustomerKyselyDb['customer_interactions'] & { id: string; channel_id: string | null }
    }>()
    const sharedChannelRelation = resolveSharedChannelRelation(em)
    const recency = await loadLastContactedAt({
      em, tenantId, target: 'entity', parents, requestNow,
      access: {
        allowedOrganizationIds: [organizationId, other.organizationId],
        viewerUserId: currentUserId, accessPredicate: null, sharedChannelRelation,
      },
    })
    for (const person of parents) {
      const scope = { tenantId, organizationId: person.organizationId }
      const query = database.selectFrom('customer_interactions')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('organization_id', '=', scope.organizationId)
        .where('entity_id', '=', person.id)
        .where('deleted_at', 'is', null)
      const canonical = await applyEmailVisibilityFilter(query, {
        currentUserId, userFeatures: undefined,
        sharedConversations: await listGrantsForViewerOnPerson(em, scope, currentUserId, person.id),
        sharedChannelIds: await listSharedChannelIds(em, scope, currentUserId),
      }).execute()
      const relational = await applyRelationalEmailVisibilityFilter(query, { currentUserId, sharedChannelRelation }).execute()
      const expected = interactions.filter((row) => row.personId === person.id && row.visibleTo.includes(currentUserId))
      const canonicalIds = new Set(canonical.map((row) => row.id))
      expect(canonicalIds).toEqual(new Set(expected.map((row) => row.id)))
      expect(new Set(relational.map((row) => row.id))).toEqual(canonicalIds)
      expect(recency.get(person.id)).toBe(expected.at(-1)?.occurredAt.toISOString() ?? null)
    }
  })

  it('ignores legacy activity rows that never reached customer_interactions', async () => {
    const em = orm.em.fork()
    const legacyOnly = em.create(customerEntities.CustomerEntity, {
      id: randomUUID(), tenantId, organizationId, kind: 'person', displayName: 'Legacy only',
    })
    const mixed = em.create(customerEntities.CustomerEntity, {
      id: randomUUID(), tenantId, organizationId, kind: 'person', displayName: 'Legacy and canonical',
    })
    const canonicalAt = new Date('2026-01-20T08:00:00Z')
    em.create(customerEntities.CustomerInteraction, {
      id: randomUUID(), tenantId, organizationId, entity: mixed, authorUserId: owner, occurredAt: canonicalAt,
      interactionType: 'call', status: 'done', visibility: null,
    })
    for (const entity of [legacyOnly, mixed]) {
      for (const activityType of ['call', 'email', 'meeting']) {
        em.create(customerEntities.CustomerActivity, {
          tenantId, organizationId, entity, activityType, authorUserId: owner,
          occurredAt: new Date('2026-01-29T08:00:00Z'),
        })
      }
    }
    await em.flush()
    const recency = await loadLastContactedAt({
      em: orm.em.fork(), tenantId, target: 'entity', requestNow,
      parents: [{ id: legacyOnly.id, organizationId }, { id: mixed.id, organizationId }],
      access: {
        allowedOrganizationIds: [organizationId], viewerUserId: owner, accessPredicate: null,
        sharedChannelRelation: resolveSharedChannelRelation(orm.em.fork()),
      },
    })
    expect(recency.get(legacyOnly.id)).toBeNull()
    expect(recency.get(mixed.id)).toBe(canonicalAt.toISOString())
  })
})
