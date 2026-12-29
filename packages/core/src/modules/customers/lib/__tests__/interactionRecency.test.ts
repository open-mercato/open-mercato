import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import { sql, type SqlBool } from 'kysely'
import { createRecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'
import { bindRouteFeatureContext } from '@open-mercato/shared/lib/access/routeContext'
import { E } from '#generated/entities.ids.generated'
import {
  InteractionRecencyError,
  loadLastContactedAt,
  resolveLastContactAccess,
  type LastContactAccess,
} from '../interactionRecency'
import { createRecordingKysely, type RecordedRows } from './recordingKysely'

const requestNow = new Date('2026-12-19T12:00:00.000Z')
const interaction = E.customers.customer_interaction
const auth = { sub: 'viewer', tenantId: 'home-tenant', orgId: 'home-org' }
const denied = { allowedOrganizationIds: [], viewerUserId: 'viewer', accessPredicate: null, sharedChannelRelation: null }
const sharedChannelRelation = {
  table: 'mailboxes',
  columns: {
    id: 'mailbox_id', tenantId: 'tenant_key', organizationId: 'org_key',
    visibility: 'sharing', deletedAt: 'removed_at', userId: 'owner_id',
  },
}

function accessFixture() {
  const provider = createRecordAccessFixture()
  const userHasAllFeatures = jest.fn().mockResolvedValue(true)
  const loadOrganizationAcls = jest.fn().mockResolvedValue(new Map([
    ['org-1', { features: ['customers.interactions.*'], isSuperAdmin: false }],
    ['org-2', { features: ['customers.people.view'], isSuperAdmin: false }],
    ['org-3', { features: [], isSuperAdmin: true }],
  ]))
  const container = createContainer().register({
    rbacService: asValue({ userHasAllFeatures, loadOrganizationAcls }),
    accessScopeQueryHook: asValue(provider.queryHook),
    accessScopeFieldHook: asValue(provider.fieldHook),
  })
  const find = jest.fn()
  const getMetadata = jest.fn(() => ({ getByClassName: find }))
  const input: Parameters<typeof resolveLastContactAccess>[0] = {
    auth, container, request: new Request('http://localhost/api/customers/people'),
    em: { getMetadata } as unknown as EntityManager,
    tenantId: 'selected-tenant', target: 'entity', organizationIds: ['org-1'],
  }
  return { input, loadOrganizationAcls, userHasAllFeatures, provider, getMetadata, find }
}

describe('resolveLastContactAccess', () => {
  it.each(['viewer', 'api_key:key-1'])('batches a cold page for %s and denies missing or unrelated scopes', async (sub) => {
    const { input, userHasAllFeatures, loadOrganizationAcls, find } = accessFixture()
    const ids = Array.from({ length: 100 }, (_, index) => `org-${index + 1}`)
    input.organizationIds = [...ids, '', 'org-1', '   ']
    if (sub !== 'viewer') input.auth = { ...auth, sub, isApiKey: true, keyId: 'key-1', userId: 'backing-user' }
    const access = await resolveLastContactAccess(input)
    expect(loadOrganizationAcls.mock.calls).toEqual([[sub, 'selected-tenant', ids]])
    expect(userHasAllFeatures).not.toHaveBeenCalled()
    expect(access).toEqual({
      ...denied, viewerUserId: sub === 'viewer' ? sub : null, allowedOrganizationIds: ['org-1', 'org-3'],
    })
    expect(find).toHaveBeenCalledTimes(1)
  })

  it('checks the API key principal and gives it no private viewer identity', async () => {
    const { input, userHasAllFeatures } = accessFixture()
    input.auth = { ...auth, sub: 'api_key:key-1', keyId: 'key-1', userId: 'backing-user', isApiKey: true }
    expect(await resolveLastContactAccess(input)).toMatchObject({ allowedOrganizationIds: ['org-1'], viewerUserId: null })
    expect(userHasAllFeatures).toHaveBeenCalledWith(
      'api_key:key-1', ['customers.interactions.view'], { tenantId: 'selected-tenant', organizationId: 'org-1' },
    )
  })

  it('keeps realm access when no record access provider is registered', async () => {
    const { input, userHasAllFeatures } = accessFixture()
    input.container = createContainer().register({ rbacService: asValue({ userHasAllFeatures }) })
    expect(await resolveLastContactAccess(input)).toEqual({ ...denied, allowedOrganizationIds: ['org-1'] })
  })

  it('does no guard, field or channel work when the realm denies every organization', async () => {
    const { input, provider, userHasAllFeatures, getMetadata } = accessFixture()
    const resolve = jest.spyOn(input.container, 'resolve')
    userHasAllFeatures.mockResolvedValue(false)
    expect(await resolveLastContactAccess(input)).toEqual(denied)
    expect(resolve.mock.calls).toEqual([['rbacService']])
    expect(provider.validateCalls).toEqual([])
    expect(provider.decideCalls).toEqual([])
    expect(getMetadata).not.toHaveBeenCalled()
  })

  it('skips even the realm lookup with no organizations or no principal', async () => {
    const { input, userHasAllFeatures } = accessFixture()
    expect(await resolveLastContactAccess({ ...input, organizationIds: [] })).toEqual(denied)
    expect(await resolveLastContactAccess({ ...input, auth: null })).toEqual({ ...denied, viewerUserId: null })
    expect(userHasAllFeatures).not.toHaveBeenCalled()
  })

  it.each([
    { target: 'entity', column: 'entity_id', selected: 'selected-org' },
    { target: 'deal', column: 'deal_id', selected: null },
  ] as const)('checks the interaction subject and $column field uses once for all organizations', async ({ target, column, selected }) => {
    const { input, provider, find } = accessFixture()
    bindRouteFeatureContext(input.request, {
      requireFeatures: ['customers.people.view'], effectiveOrganizationId: selected,
    })
    provider.setFieldLevels(interaction, { occurred_at: 'read_only' })
    provider.setDecision(interaction, (subject) => {
      if (subject.kind !== 'principal' || subject.requiredFeatures[0] !== 'customers.interactions.view') {
        return { kind: 'deny', reason: 'wrong feature' }
      }
      return {
        kind: 'terms', fingerprint: 'own-interactions',
        terms: [{ op: 'eq', column: 'author_user_id', value: subject.userId }],
      }
    })
    find.mockReturnValue({
      tableName: sharedChannelRelation.table,
      properties: Object.fromEntries(Object.entries(sharedChannelRelation.columns).map(([name, field]) =>
        [name, { fieldNames: [field] }],
      )),
    })
    const access = await resolveLastContactAccess({ ...input, target, organizationIds: ['org-1', 'org-2'] })
    const subject = expect.objectContaining({
      kind: 'principal', userId: 'viewer', requiredFeatures: ['customers.interactions.view'], effectiveOrganizationId: selected,
    })
    expect(provider.decideCalls).toEqual([{ entityId: interaction, subject }])
    expect(provider.validateCalls).toEqual([{
      entityId: interaction, subject,
      use: {
        filter: ['interaction_type', 'status', 'occurred_at', column], sort: ['occurred_at'],
        group: [column, 'organization_id'], aggregate: ['occurred_at'], search: [],
      },
    }])
    expect(access.sharedChannelRelation).toEqual(sharedChannelRelation)
    expect(access.accessPredicate?.compile(createRecordingKysely().db)).toMatchObject({
      sql: '"customer_interactions"."author_user_id" = $1', parameters: ['viewer'],
    })
  })

  it('does not validate fields outside the hook scope', async () => {
    const { input, provider } = accessFixture()
    provider.setFieldLevels(E.customers.customer_deal, { occurred_at: 'hidden' })
    expect((await resolveLastContactAccess(input)).allowedOrganizationIds).toEqual(['org-1'])
    expect(provider.validateCalls).toEqual([])
  })

  it('denies the entire aggregate on field denial before resolving rows or channels', async () => {
    const { input, provider, getMetadata } = accessFixture()
    provider.setFieldLevels(interaction, { occurred_at: 'masked' })
    expect(await resolveLastContactAccess({ ...input, organizationIds: ['org-1', 'org-2'] })).toEqual(denied)
    expect(provider.validateCalls).toHaveLength(1)
    expect(provider.decideCalls).toEqual([])
    expect(getMetadata).not.toHaveBeenCalled()
  })

  it('denies an active guard without a subject', async () => {
    const { input, provider, getMetadata } = accessFixture()
    provider.setFieldLevels(interaction, { occurred_at: 'read_only' })
    expect(await resolveLastContactAccess({ ...input, auth: { ...auth, tenantId: null } })).toEqual(denied)
    expect(provider.validateCalls).toEqual([])
    expect(getMetadata).not.toHaveBeenCalled()
  })

  it.each(['realm', 'field', 'row', 'metadata'])('propagates unexpected %s errors', async (source) => {
    const { input, provider, userHasAllFeatures, find } = accessFixture()
    const failure = new Error('[internal] access unavailable')
    provider.setFieldLevels(interaction, { occurred_at: 'read_only' })
    if (source === 'realm') userHasAllFeatures.mockRejectedValue(failure)
    if (source === 'field') jest.spyOn(provider.fieldHook, 'validateQuery').mockRejectedValue(failure)
    if (source === 'row') jest.spyOn(provider.queryHook, 'decide').mockRejectedValue(failure)
    if (source === 'metadata') find.mockImplementation(() => { throw failure })
    await expect(resolveLastContactAccess(input)).rejects.toBe(failure)
  })
})

function parents(count: number) {
  return Array.from({ length: count }, (_value, index) => ({
    id: `aa000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    organizationId: `org-${index % 3 + 1}`,
  }))
}

function aggregateFixture(rowsFor?: RecordedRows) {
  const { db, queries } = createRecordingKysely(rowsFor)
  const getKysely = jest.fn(() => db)
  const access: LastContactAccess = {
    allowedOrganizationIds: ['org-1', 'org-2', 'org-3'], viewerUserId: 'viewer',
    accessPredicate: null, sharedChannelRelation,
  }
  const input: Parameters<typeof loadLastContactedAt>[0] = {
    em: { getKysely } as unknown as EntityManager, target: 'entity', parents: parents(2),
    tenantId: 'selected-tenant', access, requestNow,
  }
  return { input, queries, getKysely }
}

describe('loadLastContactedAt', () => {
  it.each([
    { target: 'entity', column: 'entity_id' },
    { target: 'deal', column: 'deal_id' },
  ] as const)('executes one scoped, visibility-filtered latest-$target lookup per parent with only bound values', async ({ target, column }) => {
    const { input, queries } = aggregateFixture()
    input.access.accessPredicate = sql<SqlBool>`${sql.ref('customer_interactions.owner_user_id')} = ${'authorized'}`
    await loadLastContactedAt({ ...input, target })
    expect(queries).toHaveLength(1)
    expect(queries[0].sql).toBe([
      'select "last_contact_parents"."parent_id", "last_contact_parents"."organization_id", "latest"."occurred_at" as "last_contacted_at"',
      'from unnest($1::uuid[], $2::uuid[]) as last_contact_parents(parent_id, organization_id)',
      'inner join lateral (select "customer_interactions"."occurred_at" from "customer_interactions"',
      'where "customer_interactions"."tenant_id" = $3',
      'and "customer_interactions"."organization_id" = "last_contact_parents"."organization_id"',
      `and "customer_interactions"."${column}" = "last_contact_parents"."parent_id"`,
      'and "customer_interactions"."deleted_at" is null',
      'and "customer_interactions"."interaction_type" in ($4, $5, $6) and "customer_interactions"."status" in ($7, $8)',
      'and "customer_interactions"."occurred_at" is not null and "customer_interactions"."occurred_at" <= $9',
      ...(target === 'deal' ? ['and "customer_interactions"."deal_id" is not null'] : []),
      'and "customer_interactions"."owner_user_id" = $10',
      'and ("interaction_type" != $11 or "visibility" is null or "visibility" != $12 or "author_user_id" = $13',
      'or exists (select 1 as "one" from "customer_email_conversation_shares" as "ces"',
      'where "ces"."tenant_id" = "customer_interactions"."tenant_id"',
      'and "ces"."organization_id" = "customer_interactions"."organization_id"',
      'and "ces"."person_entity_id" = "customer_interactions"."entity_id"',
      'and "ces"."owner_user_id" = "customer_interactions"."author_user_id" and "ces"."deleted_at" is null)',
      'or exists (select 1 as "one" from "mailboxes" as "cc"',
      'where "cc"."mailbox_id" = "customer_interactions"."channel_id"',
      'and "cc"."tenant_key" = "customer_interactions"."tenant_id"',
      'and "cc"."org_key" = "customer_interactions"."organization_id"',
      'and "cc"."sharing" = $14 and "cc"."removed_at" is null and "cc"."owner_id" is distinct from $15))',
      'order by "customer_interactions"."occurred_at" desc limit $16) as "latest" on true',
    ].join(' '))
    expect(queries[0].parameters).toEqual([
      input.parents.map((parent) => parent.id), input.parents.map((parent) => parent.organizationId),
      'selected-tenant', 'call', 'email', 'meeting', 'done', 'completed', requestNow,
      'authorized', 'email', 'private', 'viewer', 'shared', 'viewer', 1,
    ])
  })

  it('omits both sharing checks and the author comparison for an API key', async () => {
    const { input, queries } = aggregateFixture()
    input.access.viewerUserId = null
    await loadLastContactedAt(input)
    expect(queries[0].sql).not.toMatch(/exists|author_user_id|channel_id/)
    expect(queries[0].parameters.slice(-4)).toEqual(['email', 'private', false, 1])
  })

  it('keeps only the conversation share check without channel metadata', async () => {
    const { input, queries } = aggregateFixture()
    input.access.sharedChannelRelation = null
    await loadLastContactedAt(input)
    expect(queries[0].sql).toContain('from "customer_email_conversation_shares" as "ces"')
    expect(queries[0].sql).not.toContain('channel_id')
    expect(queries[0].sql.match(/exists \(/g)).toHaveLength(1)
  })

  it.each([[101, 2], [250, 3]])('batches %i parents across three organizations into %i statements', async (count, statements) => {
    const { input, queries } = aggregateFixture()
    const records = parents(count)
    const result = await loadLastContactedAt({ ...input, parents: [...records, ...records] })
    expect(result.size).toBe(count)
    expect(queries).toHaveLength(statements)
    queries.forEach(({ parameters }, index) => {
      const chunk = records.slice(index * 100, index * 100 + 100)
      expect(parameters).toEqual([
        chunk.map((parent) => parent.id), chunk.map((parent) => parent.organizationId),
        'selected-tenant', 'call', 'email', 'meeting', 'done', 'completed', requestNow,
        'email', 'private', 'viewer', 'shared', 'viewer', 1,
      ])
    })
  })

  it('drops malformed, duplicate and denied parents before building the query or result', async () => {
    const { input, queries } = aggregateFixture()
    const [allowed, forbidden] = input.parents
    input.access.allowedOrganizationIds = [allowed.organizationId]
    input.parents.push(allowed, { ...allowed, id: '' }, { ...allowed, id: 'bad-id' }, { ...allowed, id: `${allowed.id},${forbidden.id}` })
    expect(await loadLastContactedAt(input)).toEqual(new Map([[allowed.id, null]]))
    expect(queries[0].parameters).toEqual([
      [allowed.id], [allowed.organizationId],
      'selected-tenant', 'call', 'email', 'meeting', 'done', 'completed', requestNow,
      'email', 'private', 'viewer', 'shared', 'viewer', 1,
    ])
  })

  it('does not acquire Kysely or execute SQL when no parents qualify', async () => {
    const { input, queries, getKysely } = aggregateFixture()
    expect(await loadLastContactedAt({ ...input, access: denied })).toEqual(new Map())
    expect(await loadLastContactedAt({ ...input, parents: [] })).toEqual(new Map())
    expect(getKysely).not.toHaveBeenCalled()
    expect(queries).toEqual([])
  })

  it('matches PostgreSQL UUID casing while preserving the original parent key', async () => {
    const [parent] = parents(1)
    const { input } = aggregateFixture(() => [
      { parent_id: parent.id, organization_id: parent.organizationId, last_contacted_at: requestNow },
    ])
    input.parents = [{ ...parent, id: parent.id.toUpperCase() }, parent]
    expect(await loadLastContactedAt(input)).toEqual(new Map([[parent.id.toUpperCase(), requestNow.toISOString()]]))
  })

  it('pairs rows with trusted organizations, preserves empty parents and normalizes both driver formats', async () => {
    const records = parents(4)
    const [first, second, mismatched, missing] = records
    const { input } = aggregateFixture(() => [
      { parent_id: first.id, organization_id: first.organizationId, last_contacted_at: new Date('2026-12-18T12:00:00Z') },
      { parent_id: second.id, organization_id: second.organizationId, last_contacted_at: '2026-12-18T12:30:45+02:00' },
      { parent_id: mismatched.id, organization_id: first.organizationId, last_contacted_at: requestNow },
      { parent_id: first.id, organization_id: second.organizationId, last_contacted_at: requestNow },
      { parent_id: parents(5)[4].id, organization_id: second.organizationId, last_contacted_at: requestNow },
    ])
    expect(await loadLastContactedAt({ ...input, parents: records })).toEqual(new Map([
      [first.id, '2026-12-18T12:00:00.000Z'],
      [second.id, '2026-12-18T10:30:45.000Z'],
      [mismatched.id, null],
      [missing.id, null],
    ]))
  })

  it('propagates later chunk failures without returning partial results', async () => {
    const failure = new Error('[internal] database unavailable')
    const rowsFor = jest.fn().mockReturnValueOnce([]).mockImplementationOnce(() => { throw failure })
    const { input } = aggregateFixture(rowsFor)
    await expect(loadLastContactedAt({ ...input, parents: parents(101) })).rejects.toBe(failure)
  })
})

describe('InteractionRecencyError', () => {
  it('has a fixed name and message and no cause', () => {
    const error = new InteractionRecencyError()
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('InteractionRecencyError')
    expect(error.message).toBe('[internal] interaction recency failed')
    expect(error).not.toHaveProperty('cause')
  })
})
