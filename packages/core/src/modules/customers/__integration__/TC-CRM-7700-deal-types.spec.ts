import { randomUUID } from 'node:crypto'
import { expect, test as base, type APIRequestContext, type APIResponse } from '@playwright/test'
import { z } from 'zod'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import {
  apiRequestWithSelectedOrg, createOrganizationFixture, createRoleFixture, createUserFixture, deleteOrganizationIfExists,
  deleteRoleIfExists, deleteUserIfExists, setRoleAclFeatures,
} from '@open-mercato/core/modules/core/__integration__/helpers/authFixtures'
import {
  createCompanyFixture, createDealFixture, createPipelineFixture, createPipelineStageFixture, deleteEntityByBody,
  deleteEntityIfExists, readJsonSafe,
} from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'
import { withClient } from '@open-mercato/core/modules/core/__integration__/helpers/dbFixtures'
import { deleteGeneralEntityIfExists, getTokenContext } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
import { expectOperation, redoOk, undoOk } from '@open-mercato/core/helpers/integration/undoHarness'
import { OPTIMISTIC_LOCK_CONFLICT_CODE, OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { serializeTree, type FilterOperator } from '@open-mercato/shared/lib/query/advanced-filter'
import { CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE } from '../lib/dictionaries'
import { isReservedTagCategoryKind } from '../lib/reservedTagCategoryKinds'

export const integrationMeta = {
  dependsOnModules: ['customers', 'directory', 'auth', 'audit_logs', 'query_index', 'configs', 'example'],
  optionalModules: ['upgrade_actions'],
}

const deals = '/api/customers/deals'
const dictionaries = '/api/customers/dictionaries'
const dictionary = `${dictionaries}/deal_types`
const kindSettings = `${dictionaries}/kind-settings`
const sortModes = '/api/customers/settings/dictionary-sort-modes'
const customDictionary = `${dictionaries}/deal-types`
const upgradeAction = 'customers.seed-deal-types'
const defaults = ['cross_sell', 'new_business', 'renewal', 'upsell']
const idSchema = z.object({ id: z.string().uuid() })
const listSchema = z.object({
  items: z.array(idSchema.extend({ deal_type: z.string().nullable(), pipeline_stage_id: z.string().nullable().optional() })),
  total: z.number(),
})
const detailSchema = z.object({
  deal: z.looseObject({ id: z.string(), dealType: z.string().nullable(), updatedAt: z.string() }),
})
const aggregateSchema = z.object({
  perStage: z.array(z.object({
    stageId: z.string(), count: z.number(),
    byCurrency: z.array(z.object({ currency: z.string(), count: z.number(), total: z.number() })),
  })),
})
const entrySchema = idSchema.extend({
  value: z.string(), label: z.string(), organizationId: z.string(), isInherited: z.boolean(),
})
const dictionarySchema = z.object({ items: entrySchema.array(), sortMode: z.string() })
const settingSchema = idSchema.extend({
  kind: z.string(), selectionMode: z.enum(['multi', 'single']), visibleInTags: z.boolean(), sortOrder: z.number(),
})
const exportSchema = z.array(z.object({ Id: z.string(), 'Deal Type': z.string().nullable() }))
type Scope = ReturnType<typeof getTokenContext>
type Cleanup = (action: () => Promise<unknown>, tier?: number) => void
type DealInput = Parameters<typeof createDealFixture>[2]

async function status(response: APIResponse, expected = 200) {
  expect(response.status(), `${response.url()} ${await response.text()}`).toBe(expected)
  return response
}

async function json<Schema extends z.ZodType>(response: APIResponse, schema: Schema, expected = 200): Promise<z.output<Schema>> {
  await status(response, expected)
  return schema.parse(await readJsonSafe(response))
}

function tokens(...values: string[]) {
  const params = new URLSearchParams()
  for (const value of values) params.append('dealType', value)
  return params.toString()
}

function tree(operator: FilterOperator, value: unknown = null) {
  return new URLSearchParams(serializeTree({ root: {
    id: 'root', type: 'group', combinator: 'and',
    children: [{ id: 'type', type: 'rule', field: 'deal_type', operator, value }],
  } })).toString()
}

class DealApi {
  constructor(
    readonly request: APIRequestContext,
    readonly token: string,
    readonly scope: Scope,
    readonly cleanup: Cleanup,
  ) {}

  send(method: string, path: string, data?: Record<string, unknown>, version?: string) {
    return apiRequest(this.request, method, path, {
      token: this.token, data, retryTransport: false,
      headers: version ? { [OPTIMISTIC_LOCK_HEADER_NAME]: version } : undefined,
    })
  }

  trackDeal(id: string) {
    this.cleanup(() => deleteEntityIfExists(this.request, this.token, deals, id))
    return id
  }

  async deal(dealType?: string | null, fields: Partial<DealInput> = {}) {
    return this.trackDeal(await createDealFixture(this.request, this.token, {
      title: `Deal types ${randomUUID()}`, dealType, ...fields,
    }))
  }

  async detail(id: string) {
    return (await json(await this.send('GET', `${deals}/${id}`), detailSchema)).deal
  }

  async list(query = '') {
    return json(await this.send('GET', `${deals}?${query}`), listSchema)
  }

  async expectIds(query: string, ids: string[]) {
    const { items, total } = await this.list(query)
    expect(total).toBe(ids.length)
    expect(items.map(({ id }) => id).sort()).toEqual([...ids].sort())
  }

  async aggregate(query: string) {
    return (await json(await this.send('GET', `${deals}/aggregate?${query}`), aggregateSchema)).perStage
  }

  async exported(query: string) {
    return json(await this.send('GET', `${deals}?format=json&exportScope=view&${query}`), exportSchema)
  }

  async dictionary(path = dictionary) {
    return json(await this.send('GET', `${path}?labels=base`), dictionarySchema)
  }

  async entry(value: string, path = dictionary) {
    return json(await this.send('POST', path, { value, label: value }), entrySchema, 201)
  }

  async settings() {
    return (await json(await this.send('GET', kindSettings), z.object({ items: settingSchema.array() }))).items
  }

  async setting(kind: string) {
    return json(await this.send('PATCH', kindSettings, {
      kind, visibleInTags: true, selectionMode: 'multi', sortOrder: 17,
    }), settingSchema)
  }

  async lane(label: string) {
    const pipelineId = await createPipelineFixture(this.request, this.token, { name: `Pipeline ${randomUUID()}` })
    this.cleanup(() => deleteEntityByBody(this.request, this.token, '/api/customers/pipelines', pipelineId), 1)
    return this.stage(pipelineId, label, 0)
  }

  async stage(pipelineId: string, label: string, order: number) {
    const pipelineStageId = await createPipelineStageFixture(this.request, this.token, { pipelineId, label, order })
    this.cleanup(() => deleteEntityByBody(this.request, this.token, '/api/customers/pipeline-stages', pipelineStageId), 0)
    return { pipelineId, pipelineStageId }
  }
}

async function completeFixtureSetup<const Results extends readonly unknown[]>(
  jobs: Results,
): Promise<{ -readonly [Index in keyof Results]: Awaited<Results[Index]> }> {
  await Promise.allSettled(jobs)
  return Promise.all(jobs)
}

class FixtureScopes {
  constructor(
    readonly request: APIRequestContext,
    readonly root: string,
    readonly tenantId: string,
    readonly cleanup: Cleanup,
    private readonly orgScopes: Scope[] = [],
  ) {}

  async tenant() {
    const response = await apiRequest(this.request, 'POST', '/api/directory/tenants', {
      token: this.root, data: { name: `Deal types ${randomUUID()}` },
    })
    const { id } = await json(response, idSchema, 201)
    this.cleanup(() => deleteGeneralEntityIfExists(this.request, this.root, '/api/directory/tenants', id), 6)
    return id
  }

  async organization(tenantId = this.tenantId, parentId?: string): Promise<Scope> {
    const organizationId = await createOrganizationFixture(this.request, this.root, {
      tenantId, parentId, name: `Deal types ${randomUUID()}`,
    })
    this.orgScopes.push({ tenantId, organizationId })
    this.cleanup(() => deleteOrganizationIfExists(this.request, this.root, organizationId), parentId ? 4 : 5)
    return { tenantId, organizationId }
  }

  async user(
    scope: Scope,
    features: string[] = ['customers.*', 'example.view', 'audit_logs.undo_self', 'audit_logs.redo_self'],
    organizations: string[] | null = [scope.organizationId],
  ) {
    const email = `dt-${randomUUID()}@example.test`
    const password = `Fixture-${randomUUID()}!7`
    const userId = await createUserFixture(this.request, this.root, { email, password, organizationId: scope.organizationId, roles: [] })
    this.cleanup(() => deleteUserIfExists(this.request, this.root, userId), 2)
    await status(await apiRequest(this.request, 'PUT', '/api/auth/users/acl', {
      token: this.root, data: { userId, tenantId: scope.tenantId, organizations, features, isSuperAdmin: false },
    }))
    const token = await withCredentialIsolatedRequest((login) => getAuthToken(login, email, password))
    expect(getTokenContext(token)).toEqual(scope)
    return new DealApi(this.request, token, scope, this.cleanup)
  }

  async splitGrantManager(home: Scope) {
    const roleIds = await completeFixtureSetup([
      [['customers.deals.view'], null],
      [['customers.deals.view', 'customers.settings.manage'], [home.organizationId]],
    ].map(async ([features, organizations]) => {
      const roleId = await createRoleFixture(this.request, this.root, { name: `dt-${randomUUID()}`, tenantId: home.tenantId })
      this.cleanup(() => deleteRoleIfExists(this.request, this.root, roleId), 2)
      await setRoleAclFeatures(this.request, this.root, {
        roleId,
        features: [...(features as string[])],
        organizations: organizations ? [...(organizations as string[])] : null,
      })
      return roleId
    }))
    const email = `dt-${randomUUID()}@example.test`
    const password = `Fixture-${randomUUID()}!7`
    const userId = await createUserFixture(this.request, this.root, { email, password, organizationId: home.organizationId, roles: roleIds })
    this.cleanup(() => deleteUserIfExists(this.request, this.root, userId), 2)
    const token = await withCredentialIsolatedRequest((login) => getAuthToken(login, email, password))
    return new DealApi(this.request, token, home, this.cleanup)
  }
}

const test = base.extend<{ scopes: FixtureScopes; api: DealApi }>({
  scopes: async ({ request }, provideFixture, testInfo) => {
    const [root, admin] = await Promise.all([
      withCredentialIsolatedRequest((login) => getAuthToken(login, 'superadmin')),
      withCredentialIsolatedRequest((login) => getAuthToken(login, 'admin')),
    ])
    const buckets = new Map<number, Array<() => Promise<unknown>>>()
    const addCleanup: Cleanup = (action, tier = 0) => {
      const list = buckets.get(tier) ?? []
      list.push(action)
      buckets.set(tier, list)
    }
    const orgScopes: Scope[] = []
    try {
      await provideFixture(new FixtureScopes(request, root, getTokenContext(admin).tenantId, addCleanup, orgScopes))
    } finally {
      const failures: unknown[] = []
      const runTier = async (tier: number) => {
        const actions = buckets.get(tier) ?? []
        if (actions.length === 0) return
        const results = await Promise.allSettled(actions.map((action) => action()))
        for (const result of results) {
          if (result.status === 'rejected') failures.push(result.reason)
        }
      }
      await runTier(0)
      await runTier(1)
      await runTier(2)
      if (orgScopes.length > 0) {
        try {
          const orgIds = orgScopes.map((s) => s.organizationId)
          await withClient(async (client) => {
            await client.query('delete from customer_dictionary_entries where organization_id = any($1::uuid[])', [orgIds])
            await client.query('delete from customer_dictionary_kind_settings where organization_id = any($1::uuid[])', [orgIds])
            await client.query('delete from customer_settings where organization_id = any($1::uuid[])', [orgIds])
          })
        } catch (error) {
          failures.push(error)
        }
      }
      await runTier(4)
      await runTier(5)
      await runTier(6)
      if (testInfo.status === testInfo.expectedStatus) {
        expect(failures, 'Fixture cleanup failures').toEqual([])
      }
    }
  },
  api: async ({ scopes }, provideFixture) => provideFixture(await scopes.user(await scopes.organization())),
})

test.describe('TC-CRM-7700-DT-01 writes and reads', () => {
  test('round-trips explicit, absent, unknown and boundary values', async ({ api }) => {
    const unknown = `Unconfigured-${randomUUID()}`
    const long = 'a'.repeat(150)
    const typed = await api.deal(unknown)
    const explicitNull = await api.deal(null)
    const omitted = await api.deal()
    for (const [id, expected] of [[typed, unknown], [explicitNull, null], [omitted, null]] as const) {
      expect((await api.detail(id)).dealType).toBe(expected)
      expect((await api.list(`id=${id}`)).items).toMatchObject([{ id, deal_type: expected }])
    }
    for (const [fields, expected] of [
      [{ dealType: long }, long], [{ title: 'Revised' }, long], [{ dealType: null }, null],
      [{ deal_type: 'Snake,Case' }, 'Snake,Case'], [{ dealType: '  ' }, null],
    ] as const) {
      await status(await api.send('PUT', deals, { id: typed, ...fields }))
      expect((await api.detail(typed)).dealType).toBe(expected)
    }
    for (const method of ['POST', 'PUT']) {
      const response = await api.send(method, deals, {
        ...(method === 'PUT' ? { id: typed } : { title: 'Invalid deal type' }), dealType: 'a'.repeat(151),
      })
      if (method === 'POST' && response.status() === 201) api.trackDeal((await json(response, idSchema, 201)).id)
      expect(await readJsonSafe(await status(response, 400))).toMatchObject({ fieldErrors: { dealType: expect.any(String) } })
    }
    expect((await api.detail(typed)).dealType).toBeNull()
  })

  test('reclassifies a closed deal without emitting another closure or changing its other fields', async ({ api }) => {
    const lane = await api.lane('Won')
    const id = await api.deal('upsell', { ...lane, valueAmount: 123, valueCurrency: 'USD', status: 'open' })
    const closureEvents = async () => {
      const captured = await json(await api.send('GET', '/api/example/qa-events?prefix=customers.deal.'), z.object({
        items: z.array(z.object({ event: z.string(), payload: z.record(z.string(), z.unknown()) })),
      }))
      return captured.items.filter(({ payload, event }) =>
        payload.id === id && (event === 'customers.deal.won' || event === 'customers.deal.lost'),
      ).map(({ event }) => event)
    }
    expect(await closureEvents()).toEqual([])
    await status(await api.send('PUT', deals, { id, status: 'won', closureOutcome: 'won', ...lane }))
    await expect.poll(closureEvents).toEqual(['customers.deal.won'])
    const before = await api.detail(id)
    expect(before).toMatchObject({ status: 'won', closureOutcome: 'won', ...lane, pipelineStage: expect.stringMatching(/\S/) })
    expect(Number(before.valueAmount)).toBe(123)
    const storedStage = () => withClient(async (client) => (await client.query(
      'select pipeline_stage from customer_deals where tenant_id = $1 and organization_id = $2 and id = $3',
      [api.scope.tenantId, api.scope.organizationId, id],
    )).rows)
    expect(await storedStage()).toEqual([{ pipeline_stage: before.pipelineStage }])
    await status(await api.send('PUT', deals, { id, dealType: 'renewal' }))
    const after = await api.detail(id)
    expect(after.updatedAt).not.toBe(before.updatedAt)
    expect(after).toEqual({ ...before, updatedAt: after.updatedAt, dealType: 'renewal' })
    expect(await storedStage()).toEqual([{ pipeline_stage: before.pipelineStage }])
    expect(await closureEvents()).toEqual(['customers.deal.won'])
  })
})

async function predateDealTypes(scope: Scope, ids: string[], legacyNull: string) {
  await withClient(async (client) => {
    const params = [scope.tenantId, scope.organizationId, ids]
    const indexRows = `from entity_indexes where tenant_id = $1 and organization_id = $2
      and entity_type = 'customers:customer_deal' and entity_id = any($3::text[]) and deleted_at is null`
    await expect.poll(async () => (await client.query(`select entity_id ${indexRows}`, params)).rowCount).toBe(ids.length)
    await client.query(
      `update entity_indexes set doc = doc - 'deal_type'
       where tenant_id = $1 and organization_id = $2 and entity_type = 'customers:customer_deal'
         and entity_id = any($3::text[]) and deleted_at is null and doc ? 'deal_type'`, params,
    )
    const documents = await client.query<{ entity_id: string; has_type: boolean }>(
      `select entity_id, doc ? 'deal_type' as has_type ${indexRows}`, params,
    )
    expect(documents.rows.map(({ entity_id }) => entity_id).sort()).toEqual([...ids].sort())
    for (const row of documents.rows) expect(row.has_type, row.entity_id).toBe(false)
    const changed = await client.query(
      'update customer_deals set deal_type = null where id = $1 and tenant_id = $2 and organization_id = $3',
      [legacyNull, scope.tenantId, scope.organizationId],
    )
    expect(changed.rowCount).toBe(1)
  })
}

test.describe('TC-CRM-7700-DT-02 filters', () => {
  test('matches repeated, case-sensitive and comma-containing tokens and validates empty filters', async ({ api }) => {
    const mixed = await api.deal('Renewal')
    const lower = await api.deal('renewal')
    const comma = await api.deal('up,sell')
    const partial = await api.deal('sell')
    const empty = await api.deal()
    await api.expectIds(tokens('Renewal', 'up,sell'), [mixed, comma])
    await api.expectIds(tokens('renewal'), [lower])
    await api.expectIds(tokens('up,sell'), [comma])
    await api.expectIds('dealTypeEmpty=true', [empty])
    await api.expectIds('dealTypeEmpty=false', [mixed, lower, comma, partial])
    await api.expectIds(`dealTypeEmpty=false&${tokens('Renewal')}`, [mixed])
    for (const path of [deals, `${deals}/aggregate`]) {
      await status(await api.send('GET', `${path}?${tokens(...Array<string>(33).fill('renewal'))}`), 400)
      const contradiction = await status(await api.send('GET', `${path}?dealTypeEmpty=true&dealType=renewal`), 400)
      const body = await readJsonSafe(contradiction)
      if (path === deals) expect(body).toMatchObject({ error: expect.any(String), code: 'deal_type_empty_with_tokens' })
      else expect(body).toEqual({ error: expect.any(String) })
    }
  })

  test('filters legacy index documents before counting and paginating', async ({ api }) => {
    const upsell = await api.deal('upsell', { valueAmount: 1 })
    const empty = await api.deal(null, { valueAmount: 2 })
    const renewal = await api.deal('renewal', { valueAmount: 3 })
    const omitted = await api.deal(undefined, { valueAmount: 4 })
    const legacy = await api.deal('old-value', { valueAmount: 5 })
    await predateDealTypes(api.scope, [upsell, empty, renewal, omitted, legacy], legacy)
    await api.expectIds('', [upsell, empty, renewal, omitted, legacy])
    await api.expectIds(tree('is_none_of', ['upsell']), [empty, renewal, omitted, legacy])
    await api.expectIds(tree('is_any_of', ['upsell']), [upsell])
    await api.expectIds(tree('is', 'missing'), [])
    for (const filter of ['dealTypeEmpty=true', tree('is_empty')]) {
      const query = `${filter}&sortField=valueAmount&sortDir=asc&pageSize=2`
      const first = await api.list(`${query}&page=1`)
      const second = await api.list(`${query}&page=2`)
      expect([first.total, second.total]).toEqual([3, 3])
      expect(first.items).toMatchObject([{ id: empty, deal_type: null }, { id: omitted, deal_type: null }])
      expect(second.items).toMatchObject([{ id: legacy, deal_type: null }])
    }
    const malformed = tree('contains', 'upsell')
    for (const suffix of ['', '&format=json&exportScope=view']) {
      await status(await api.send('GET', `${deals}?${malformed}${suffix}`), 400)
    }
  })
})

async function changeAmountInDatabase(api: DealApi, id: string, amount: number) {
  const result = await withClient((client) => client.query(
    'update customer_deals set value_amount = $1 where id = $2 and tenant_id = $3 and organization_id = $4',
    [amount, id, api.scope.tenantId, api.scope.organizationId],
  ))
  expect(result.rowCount).toBe(1)
}

function laneTotal(stageId: string, count: number, total: number) {
  return { stageId, count, byCurrency: [{ currency: 'USD', count, total }] }
}

test.describe('TC-CRM-7700-DT-03 list and aggregate cache parity', () => {
  test('keeps distinct lane totals for each filter and invalidates a proven cache hit', async ({ api }) => {
    const lane = await api.lane('Evaluation')
    const other = await api.stage(lane.pipelineId, 'Review', 1)
    const create = (type: string | null, amount: number, stage = lane) =>
      api.deal(type, { ...stage, valueAmount: amount, valueCurrency: 'USD' })
    const upsell = await create('upsell', 10)
    const renewal = await create('renewal', 20, other)
    const comma = await create('upsell,renewal', 40, other)
    const empty = await create(null, 80)
    const query = (filter: string) => `pipelineId=${lane.pipelineId}&${filter}`
    const single = query(tokens('upsell'))
    const warmed = [laneTotal(lane.pipelineStageId, 1, 10)]
    expect(await api.aggregate(single)).toEqual(warmed)
    await changeAmountInDatabase(api, upsell, 11)
    expect(await api.aggregate(single)).toEqual(warmed)

    for (const [filter, expectedIds, expectedLanes] of [
      [tokens('upsell'), [upsell], [[lane.pipelineStageId, 10]]],
      [tokens('upsell', 'renewal'), [upsell, renewal], [[lane.pipelineStageId, 11], [other.pipelineStageId, 20]]],
      [tokens('upsell,renewal'), [comma], [[other.pipelineStageId, 40]]],
      ['dealTypeEmpty=true', [empty], [[lane.pipelineStageId, 80]]],
    ] as const) {
      const result = await api.list(query(filter))
      expect(result.items.map(({ id }) => id).sort()).toEqual([...expectedIds].sort())
      expect(result.total).toBe(expectedIds.length)
      const aggregate = await api.aggregate(query(filter))
      expect(aggregate).toHaveLength(expectedLanes.length)
      for (const [stageId, amount] of expectedLanes) {
        const count = result.items.filter((item) => item.pipeline_stage_id === stageId).length
        expect(aggregate).toContainEqual(laneTotal(stageId, count, amount))
      }
    }
    await status(await api.send('PUT', deals, { id: renewal, dealType: 'upsell' }))
    await api.expectIds(single, [upsell, renewal])
    const invalidated = await api.aggregate(single)
    expect(invalidated).toHaveLength(2)
    expect(invalidated).toEqual(expect.arrayContaining([
      laneTotal(lane.pipelineStageId, 1, 11), laneTotal(other.pipelineStageId, 1, 20),
    ]))
  })
})

test.describe('TC-CRM-7700-DT-04 current-view export', () => {
  test('exports the type column and only matching rows, including matches beyond the first page', async ({ api }) => {
    const first = await api.deal('Partner,EU', { valueAmount: 1 })
    await api.deal('Partner', { valueAmount: 2 })
    const second = await api.deal('Partner,EU', { valueAmount: 3 })
    await api.deal()
    const rows = await api.exported(`${tree('is', 'Partner,EU')}&pageSize=1&sortField=valueAmount&sortDir=asc`)
    expect(rows).toEqual([{ Id: first, 'Deal Type': 'Partner,EU' }, { Id: second, 'Deal Type': 'Partner,EU' }])
  })
})

test.describe('TC-CRM-7700-DT-05 tenant and organization isolation', () => {
  test('scopes deals, aggregates, exports and effective dictionaries across warm reads', async ({ scopes }) => {
    const [parent, foreignTenant] = await completeFixtureSetup([
      scopes.organization(),
      scopes.tenant(),
    ])
    const [parentApi, firstScope, siblingScope, foreignScope] = await completeFixtureSetup([
      scopes.user(parent),
      scopes.organization(parent.tenantId, parent.organizationId),
      scopes.organization(parent.tenantId, parent.organizationId),
      scopes.organization(foreignTenant),
    ])
    const sharedType = 'scoped renewal'
    const [inherited, ...records] = await completeFixtureSetup([
      parentApi.entry('inherited'),
      ...([
        [firstScope, 'first', [10]],
        [siblingScope, 'sibling', [25, 30]],
        [foreignScope, 'foreign', [70, 80, 90]],
      ] as const).map(async ([scope, label, amounts]) => {
        const [writer, reader] = await completeFixtureSetup([
          scopes.user(scope),
          scopes.user(scope, ['customers.deals.view']),
        ])
        const [entry, ...ids] = await completeFixtureSetup([
          writer.entry(label),
          ...amounts.map((amount) => writer.deal(sharedType, { valueAmount: amount, valueCurrency: 'USD' })),
        ])
        return { reader, ids, entry, total: amounts.reduce<number>((sum, amount) => sum + amount, 0) }
      }),
    ])
    const filter = tokens(sharedType)
    const check = async ({ reader, ids, entry, total }: typeof records[number]) => {
      const expected = [entry]
      if (reader.scope.tenantId === parent.tenantId) expected.push({ ...inherited, isInherited: true })
      const checkEntries = async (response: APIResponse) => {
        const { items } = await json(response, dictionarySchema)
        expect(items).toHaveLength(expected.length)
        for (const item of expected) expect(items).toContainEqual(item)
      }
      const [, agg, baseDict, orgDict, ...otherDicts] = await Promise.all([
        reader.expectIds(filter, ids),
        reader.aggregate(filter),
        reader.send('GET', dictionary),
        reader.send('GET', `${dictionary}?organizationId=${reader.scope.organizationId}`),
        ...records
          .filter((candidate) => candidate.reader !== reader)
          .map((other) => reader.send('GET', `${dictionary}?organizationId=${other.reader.scope.organizationId}`)),
      ])
      expect(agg).toEqual([laneTotal('__unassigned', ids.length, total)])
      await checkEntries(baseDict)
      await checkEntries(orgDict)
      for (const denied of otherDicts) {
        if (denied.status() !== 403) await checkEntries(denied)
      }
    }
    await Promise.all(records.map(async (record) => {
      await check(record)
      const [rows, detail, ...crossOrg] = await Promise.all([
        record.reader.exported(`${filter}&sortField=valueAmount&sortDir=asc`),
        record.reader.detail(record.ids[0]),
        ...records
          .filter((candidate) => candidate !== record)
          .map((other) => record.reader.send('GET', `${deals}/${other.ids[0]}`)),
      ])
      expect(rows).toEqual(record.ids.map((Id) => ({ Id, 'Deal Type': sharedType })))
      expect(detail.dealType).toBe(sharedType)
      for (const denied of crossOrg) {
        await status(denied, 404)
      }
    }))
    await Promise.all([...records].reverse().map((record) => check(record)))
  })

  test('requires a concrete organization for deal types when all organizations are selected', async ({ scopes }) => {
    const [home, other] = await completeFixtureSetup([scopes.organization(), scopes.organization()])
    const [homeUser, otherUser, reader] = await completeFixtureSetup([
      scopes.user(home),
      scopes.user(other),
      scopes.user(home, ['customers.deals.view', 'customers.settings.manage'], null),
    ])
    const [homeEntry, otherEntry] = await completeFixtureSetup([
      homeUser.entry('home only'),
      otherUser.entry('other only'),
    ])
    const read = (path: string) => apiRequestWithSelectedOrg(reader.request, 'GET', path, { token: reader.token, selectedOrgId: '__all__' })
    const write = (method: string, path: string, data?: unknown) =>
      apiRequestWithSelectedOrg(reader.request, method, path, { token: reader.token, selectedOrgId: '__all__', data })

    const [allOrganizations, ...rejectedResponses] = await Promise.all([
      read(`${dictionary}?labels=base`),
      write('POST', dictionary, { value: 'all organizations write', label: 'All organizations write' }),
      write('PATCH', `${dictionary}/${homeEntry.id}`, { label: 'Renamed from all organizations' }),
      write('DELETE', `${dictionary}/${homeEntry.id}`),
      write('PATCH', sortModes, { dictionarySortModes: { deal_types: 'label_desc' } }),
    ])
    await status(allOrganizations, 400)
    expect(await readJsonSafe(allOrganizations)).toMatchObject({ code: CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE })
    for (const rejected of rejectedResponses) {
      expect(await readJsonSafe(await status(rejected, 400))).toMatchObject({ code: CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE })
    }
    const [otherRead, homeRead, statusesRead] = await Promise.all([
      read(`${dictionary}?labels=base&organizationId=${other.organizationId}`),
      reader.send('GET', `${dictionary}?labels=base`),
      read(`${dictionaries}/statuses?labels=base`),
    ])
    expect((await json(otherRead, dictionarySchema)).items).toEqual([otherEntry])
    expect((await json(homeRead, dictionarySchema)).items).toEqual([homeEntry])
    await status(statusesRead)
  })

  test('rejects deal type writes in all organizations when settings management is granted only in the home organization', async ({ scopes }) => {
    const home = await scopes.organization()
    const [homeUser, manager] = await completeFixtureSetup([
      scopes.user(home),
      scopes.splitGrantManager(home),
    ])
    const homeEntry = await homeUser.entry('split home')
    const inScope = (selectedOrgId: string) => (method: string, path: string, data?: unknown) =>
      apiRequestWithSelectedOrg(manager.request, method, path, { token: manager.token, selectedOrgId, data })
    const all = inScope('__all__')
    const selected = inScope(home.organizationId)

    const rejectedResponses = await Promise.all([
      all('POST', dictionary, { value: 'split all write', label: 'Split all write' }),
      all('PATCH', `${dictionary}/${homeEntry.id}`, { label: 'Renamed from all organizations' }),
      all('DELETE', `${dictionary}/${homeEntry.id}`),
      all('PATCH', sortModes, { dictionarySortModes: { deal_types: 'label_desc' } }),
      all('GET', `${dictionary}?labels=base`),
    ])
    for (const rejected of rejectedResponses) {
      expect(await readJsonSafe(await status(rejected, 400))).toMatchObject({ code: CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE })
    }
    expect((await json(await selected('GET', `${dictionary}?labels=base`), dictionarySchema)).items).toEqual([homeEntry])
    const created = await json(await selected('POST', dictionary, { value: 'split home write', label: 'Split home write' }), entrySchema, 201)
    expect(created).toMatchObject({ value: 'split home write', organizationId: home.organizationId })
    await status(await selected('PATCH', sortModes, { dictionarySortModes: { deal_types: 'label_desc' } }))
    expect(await json(await selected('GET', `${dictionary}?labels=base`), dictionarySchema)).toEqual({
      sortMode: 'label_desc', items: [created, homeEntry],
    })
  })
})

test.describe('TC-CRM-7700-DT-06 optimistic locking and undo', () => {
  test('rejects a stale type edit and restores the original value on undo', async ({ api }) => {
    const id = await api.deal('renewal')
    const { updatedAt } = await api.detail(id)
    const changed = await status(await api.send('PUT', deals, { id, dealType: 'upsell' }, updatedAt))
    const operation = expectOperation(changed, 'deal type update')
    expect((await api.detail(id)).dealType).toBe('upsell')
    const stale = await status(await api.send('PUT', deals, { id, dealType: 'cross_sell' }, updatedAt), 409)
    expect(await readJsonSafe(stale)).toMatchObject({ code: OPTIMISTIC_LOCK_CONFLICT_CODE })
    expect((await api.detail(id)).dealType).toBe('upsell')
    await undoOk(api.request, api.token, operation.undoToken, 'deal type update')
    expect((await api.detail(id)).dealType).toBe('renewal')
  })

  test('invalidates both filtered reads on create undo and restores one typed deal on redo', async ({ api }) => {
    const created = await api.send('POST', deals, {
      title: 'Undo typed creation', dealType: 'renewal', valueAmount: 20, valueCurrency: 'USD',
    })
    const id = api.trackDeal((await json(created, idSchema, 201)).id)
    const operation = expectOperation(created, 'typed deal creation')
    const filter = tokens('renewal')
    const present = async () => {
      await api.expectIds(filter, [id])
      expect(await api.aggregate(filter)).toEqual([laneTotal('__unassigned', 1, 20)])
    }
    await present()
    const setTypeInDatabase = async (dealType: string) => {
      const changed = await withClient((client) => client.query(
        'update customer_deals set deal_type = $1 where id = $2 and tenant_id = $3 and organization_id = $4',
        [dealType, id, api.scope.tenantId, api.scope.organizationId],
      ))
      expect(changed.rowCount).toBe(1)
    }
    await setTypeInDatabase('cache probe')
    await api.expectIds(filter, [])
    expect(await api.aggregate(filter)).toEqual([laneTotal('__unassigned', 1, 20)])
    await setTypeInDatabase('renewal')
    await present()
    const logId = await undoOk(api.request, api.token, operation.undoToken, 'typed deal creation')
    await api.expectIds(filter, [])
    expect(await api.aggregate(filter)).toEqual([])
    await status(await api.send('GET', `${deals}/${id}`), 404)
    await redoOk(api.request, api.token, logId, 'typed deal creation')
    await present()
    expect((await api.detail(id)).dealType).toBe('renewal')
  })
})

test.describe('TC-CRM-7700-DT-07 dictionary administration', () => {
  test('edits the label, token and sort mode while existing deals keep their token', async ({ api }) => {
    const created = await api.entry('partner')
    const entryPath = `${dictionary}/${created.id}`
    expect((await api.dictionary()).items).toEqual([created])
    const id = await api.deal(created.value)
    await status(await api.send('PATCH', entryPath, { label: 'Partner referral' }))
    const relabeled = { ...created, label: 'Partner referral' }
    expect((await api.dictionary()).items).toEqual([relabeled])
    await status(await api.send('PATCH', entryPath, { value: 'referral' }))
    const renamed = { ...created, value: 'referral', label: 'referral' }
    expect((await api.dictionary()).items).toEqual([renamed])
    expect((await api.detail(id)).dealType).toBe('partner')

    const second = await api.entry('Agency')
    const path = '/api/customers/settings/dictionary-sort-modes'
    const sort = { dictionarySortModes: { deal_types: 'label_desc' } }
    await status(await api.send('PATCH', path, sort))
    expect(await readJsonSafe(await status(await api.send('GET', path)))).toMatchObject(sort)
    expect(await api.dictionary()).toEqual({ sortMode: 'label_desc', items: [renamed, second] })
    await status(await api.send('DELETE', entryPath))
    expect((await api.dictionary()).items).toEqual([second])
    expect((await api.detail(id)).dealType).toBe('partner')
  })

  test('renames a deal type token by case alone while keeping its label, and leaves statuses unchanged', async ({ api }) => {
    const created = await api.entry('retail')
    const entryPath = `${dictionary}/${created.id}`
    await status(await api.send('PATCH', entryPath, { label: 'Retail accounts' }))
    await status(await api.send('PATCH', entryPath, { value: 'RETAIL' }))
    expect((await api.dictionary()).items).toEqual([{ ...created, value: 'RETAIL', label: 'Retail accounts' }])

    const statuses = `${dictionaries}/statuses`
    const statusEntry = await api.entry('qualified', statuses)
    await status(await api.send('PATCH', `${statuses}/${statusEntry.id}`, { value: 'QUALIFIED' }))
    expect((await api.dictionary(statuses)).items).toContainEqual(statusEntry)
  })

  test('permits a deals-only reader to load options and rejects dictionary writes', async ({ api, scopes }) => {
    const entry = await api.entry('local')
    const reader = await scopes.user(api.scope, ['customers.deals.view'])
    expect((await reader.dictionary()).items).toEqual([entry])
    const path = `${dictionary}/${entry.id}`
    await status(await reader.send('POST', dictionary, { value: 'blocked' }), 403)
    await status(await reader.send('PATCH', path, { label: 'Blocked' }), 403)
    await status(await reader.send('DELETE', path), 403)
    expect((await api.dictionary()).items).toEqual([entry])
  })

  test('a child settings administrator can edit only locally owned entries', async ({ api: parent, scopes }) => {
    const child = await scopes.user(await scopes.organization(parent.scope.tenantId, parent.scope.organizationId), ['customers.settings.manage'])
    const sibling = await scopes.user(await scopes.organization(parent.scope.tenantId, parent.scope.organizationId))
    const inherited = await parent.entry('root option')
    const siblingEntry = await sibling.entry('sibling option')
    const own = await child.entry('child option')
    const inheritedView = { ...inherited, isInherited: true }
    expect((await child.dictionary()).items).toEqual(expect.arrayContaining([inheritedView, own]))
    for (const [owner, entry] of [[parent, inherited], [sibling, siblingEntry]] as const) {
      const path = `${dictionary}/${entry.id}`
      await status(await child.send('PATCH', path, { label: 'Wrong owner' }), 404)
      await status(await child.send('DELETE', path), 404)
      expect((await owner.dictionary()).items).toContainEqual(entry)
    }
    await status(await child.send('PATCH', `${dictionary}/${own.id}`, { label: 'Local edit' }))
    const entries = (await child.dictionary()).items
    expect(entries).toHaveLength(2)
    expect(entries).toEqual(expect.arrayContaining([inheritedView, { ...own, label: 'Local edit' }]))
  })
})

const upgrades = test.extend<{ upgradeOrg: (parent?: Scope) => Promise<DealApi> }>({
  upgradeOrg: async ({ scopes }, provideFixture) => {
    const inventory = await json(await apiRequest(scopes.request, 'GET', '/api/configs/modules', { token: scopes.root }), z.object({
      modules: z.array(z.object({ id: z.string() })),
    }))
    test.skip(!inventory.modules.some(({ id }) => id === 'upgrade_actions'), 'Requires the upgrade_actions module.')
    const probe = await apiRequest(scopes.request, 'POST', '/api/configs/upgrade-actions', { token: scopes.root, data: { actionId: '' } })
    expect([400, 403]).toContain(probe.status())
    test.skip(probe.status() === 403, 'Requires the app server to run with UPGRADE_ACTIONS_ENABLED=true.')
    await provideFixture(async (parent) => {
      const scope = await scopes.organization(parent?.tenantId, parent?.organizationId)
      scopes.cleanup(() => withClient((client) => client.query(
        'delete from upgrade_action_runs where tenant_id = $1 and organization_id = $2',
        [scope.tenantId, scope.organizationId],
      )))
      return scopes.user(scope, ['customers.*', 'configs.manage'])
    })
  },
})

async function runUpgrade(api: DealApi, expected: 'completed' | 'already_completed' = 'completed') {
  const response = await apiRequestWithSelectedOrg(api.request, 'POST', '/api/configs/upgrade-actions', {
    token: api.token, selectedOrgId: api.scope.organizationId, data: { actionId: upgradeAction },
  })
  expect(await readJsonSafe(await status(response))).toMatchObject({ status: expected })
}

async function expectDefaults(api: DealApi, owner = api.scope.organizationId) {
  const { items } = await api.dictionary()
  expect(items.map(({ value }) => value).sort()).toEqual(defaults)
  for (const entry of items) {
    expect(entry.organizationId).toBe(owner)
    expect(entry.isInherited).toBe(owner !== api.scope.organizationId)
  }
  return items
}

async function localVocabularyCounts({ tenantId, organizationId }: Scope) {
  return withClient(async (client) => {
    const result = await client.query<{ entries: number; settings: number }>(
      `select
        (select count(*)::int from customer_dictionary_entries where tenant_id = $1 and organization_id = $2) as entries,
        (select count(*)::int from customer_dictionary_kind_settings where tenant_id = $1 and organization_id = $2) as settings`,
      [tenantId, organizationId],
    )
    return result.rows[0]
  })
}

upgrades.describe('TC-CRM-7700-DT-08 upgrade seeding and inheritance', () => {
  upgrades('seeds once and preserves a deliberately emptied vocabulary when the action runs again', async ({ upgradeOrg }) => {
    const root = await upgradeOrg()
    expect((await root.dictionary()).items).toEqual([])
    await runUpgrade(root)
    const entries = await expectDefaults(root)
    const markers = await root.settings()
    expect(markers).toEqual([expect.objectContaining({ kind: 'deal_type', selectionMode: 'single', visibleInTags: false })])
    await runUpgrade(root, 'already_completed')
    expect(await expectDefaults(root)).toEqual(entries)
    for (const { id } of entries) await status(await root.send('DELETE', `${dictionary}/${id}`))
    expect((await root.dictionary()).items).toEqual([])
    const deleted = await withClient((client) => client.query(
      'delete from upgrade_action_runs where tenant_id = $1 and organization_id = $2 and action_id = $3',
      [root.scope.tenantId, root.scope.organizationId, upgradeAction],
    ))
    expect(deleted.rowCount).toBe(1)
    await runUpgrade(root)
    expect((await root.dictionary()).items).toEqual([])
    expect(await root.settings()).toEqual(markers)
    expect(await localVocabularyCounts(root.scope)).toEqual({ entries: 0, settings: 1 })
  })

  upgrades('invalidates a child vocabulary on root seed and skips local writes on a child run', async ({ upgradeOrg }) => {
    const root = await upgradeOrg()
    const child = await upgradeOrg(root.scope)
    expect((await child.dictionary()).items).toEqual([])
    await runUpgrade(root)
    await expectDefaults(child, root.scope.organizationId)
    const id = await child.deal('renewal')
    await child.expectIds(tokens('renewal'), [id])
    await runUpgrade(child)
    await expectDefaults(child, root.scope.organizationId)
    expect(await child.settings()).toEqual([])
    expect(await localVocabularyCounts(child.scope)).toEqual({ entries: 0, settings: 0 })
  })
})

function visibleTagKinds(settings: z.infer<typeof settingSchema>[]) {
  return settings.filter(({ kind, visibleInTags }) => visibleInTags && !isReservedTagCategoryKind(kind)).map(({ kind }) => kind)
}

upgrades.describe('TC-CRM-7700-DT-09 coexistence and collisions', () => {
  upgrades('keeps the assigned hyphenated tag and plural kind setting alongside separate native defaults', async ({ upgradeOrg }) => {
    const root = await upgradeOrg()
    const entry = await root.entry('legacy offer', customDictionary)
    const custom = await root.setting('deal-types')
    const plural = await root.setting('deal_types')
    const company = await createCompanyFixture(root.request, root.token, 'Company with legacy tag')
    root.cleanup(() => deleteEntityIfExists(root.request, root.token, '/api/customers/companies', company))
    const category = 'crmTagCategory:deal-types'
    const assignment = { [category]: [entry.value] }
    await status(await root.send('PUT', '/api/customers/companies', { id: company, customFields: assignment }))
    const expectAssignment = async () => {
      const response = await root.send('GET', `/api/customers/companies/${company}`)
      const { customFields } = await json(response, z.object({ customFields: z.record(z.string(), z.unknown()) }))
      const assigned = customFields[category]
      expect(Array.isArray(assigned) ? assigned : [assigned]).toEqual([entry.value])
    }
    await runUpgrade(root)
    await expectDefaults(root)
    expect((await root.dictionary(customDictionary)).items).toEqual([entry])
    const settings = await root.settings()
    expect(settings).toEqual(expect.arrayContaining([custom, plural]))
    expect(visibleTagKinds(settings)).toEqual(['deal-types'])
    await expectAssignment()
    await status(await root.send('PATCH', `${customDictionary}/${entry.id}`, { label: 'Edited legacy offer' }))
    expect((await root.dictionary(customDictionary)).items).toEqual([{ ...entry, label: 'Edited legacy offer' }])
    await expectAssignment()
  })

  upgrades('treats a pre-existing singular kind setting as the root marker', async ({ upgradeOrg }) => {
    const root = await upgradeOrg()
    const marker = await root.setting('deal_type')
    expect((await root.dictionary()).items).toEqual([])
    await runUpgrade(root)
    expect((await root.dictionary()).items).toEqual([])
    expect(await localVocabularyCounts(root.scope)).toEqual({ entries: 0, settings: 1 })
    const settings = await root.settings()
    expect(settings).toEqual([marker])
    expect(visibleTagKinds(settings)).toEqual([])
  })
})
