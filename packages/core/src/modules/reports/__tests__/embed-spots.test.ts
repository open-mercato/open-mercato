import type { EntityManager } from '@mikro-orm/postgresql'
import type { ParameterDef } from '@open-mercato/shared/modules/reports/dsl'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { defineReportEmbedHosts } from '@open-mercato/shared/modules/reports/embed-hosts'
import { injectionTable } from '../widgets/injection-table'
import { coreEmbedHosts as EMBED_HOST_SPOTS } from './support/embed-hosts'
import {
  EMBED_PLACEMENT_WIDGET_IDS,
  REPORT_EMBED_PLACEMENTS,
  buildEmbedHostList,
  findUnindexedBindingFields,
  normalizeEmbedHost,
  resolveEmbedHost,
  sampleDetailUrl,
  draftsToBindings,
  suggestBindingDraft,
  getEmbedHostSpot as getHost,
  getEmbedHostSpotForEntity as getHostForEntity,
  isKnownEmbedSpot as isKnown,
  readParameterDefs,
  readSampleDetail,
  resolveEmbedParams,
  validateEmbedConfig as validate,
  withHostRecordId,
} from '../lib/embed-spots'
import { embedCreateSchema, embedUpdateSchema } from '../data/validators'
import { assertValidEmbedTarget } from '../commands/embed'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))
jest.mock('../lib/datasets-registry', () => ({
  listAllDatasets: jest.fn(async () => [
    { id: 'sales.orders', large: true, indexedFields: ['id', 'organization_id'] },
  ]),
}))

const hosts = EMBED_HOST_SPOTS
const getEmbedHostSpot = (spotId: string | null | undefined) => getHost(hosts, spotId)
const getEmbedHostSpotForEntity = (entity: string | null | undefined) => getHostForEntity(hosts, entity)
const isKnownEmbedSpot = (spotId: string | null | undefined) => isKnown(hosts, spotId)
const validateEmbedConfig = (input: Omit<Parameters<typeof validate>[0], 'hosts'>) => validate({ hosts, ...input })

const mockedFindOne = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>

const PERSON_SPOT = 'detail:customers.person:after-header'
const COMPANY_SPOT = 'detail:customers.company:after-header'
const ARTIFACT_ID = '6f1c6a52-1f4e-4c8c-9a43-1f0d4f3f2b11'

const params: ParameterDef[] = [
  { key: 'companyId', kind: 'fk', required: true },
  { key: 'region', kind: 'string' },
]

describe('embed host-spot registry', () => {
  it('injects one placement widget into every declared placement spot, and nowhere else', () => {
    for (const placement of REPORT_EMBED_PLACEMENTS) {
      const widgetId = EMBED_PLACEMENT_WIDGET_IDS[placement]
      const injectedSpots = Object.entries(injectionTable)
        .filter(([, slots]) => {
          const list = Array.isArray(slots) ? slots : [slots]
          return list.some((slot) => (typeof slot === 'string' ? slot : slot.widgetId) === widgetId)
        })
        .map(([spotId]) => spotId)
        .sort()
      const declared = EMBED_HOST_SPOTS.map((spot) => spot.placements[placement]).filter((spot): spot is string => !!spot).sort()
      expect(declared).toEqual(injectedSpots)
    }
  })

  it('renders every host in an existing bottom-of-page spot and keeps the legacy spot id as the identity key', () => {
    expect(REPORT_EMBED_PLACEMENTS).toEqual(['bottom'])
    const bottomSpots = Object.fromEntries(EMBED_HOST_SPOTS.map((spot) => [spot.spotId, spot.placements.bottom]))
    expect(bottomSpots).toEqual({
      'detail:customers.person:after-header': 'detail:customers.person:footer',
      'detail:customers.company:after-header': 'detail:customers.company:footer',
      'detail:customers.deal:after-header': 'detail:customers.deal:footer',
      'detail:sales.order:after-header': 'sales.document.detail.order:details',
      'detail:sales.quote:after-header': 'sales.document.detail.quote:details',
      'crud-form:catalog.product': 'crud-form:catalog.product',
    })
    for (const spot of EMBED_HOST_SPOTS) {
      expect(Object.keys(spot.placements)).toEqual(['bottom'])
    }
  })

  it('injects only the host widget: no after-header, tab or sidebar spots, no tab / sidebar widgets', () => {
    const spots = Object.keys(injectionTable)
    expect(spots.some((spot) => spot.endsWith(':after-header') || spot.endsWith(':tabs') || spot.endsWith(':sidebar'))).toBe(false)
    const widgetIds = new Set(Object.values(injectionTable).flatMap((slots) => {
      const list = Array.isArray(slots) ? slots : [slots]
      return list.map((slot) => (typeof slot === 'string' ? slot : slot.widgetId))
    }))
    expect([...widgetIds]).toEqual(['reports.injection.record-embed-host'])
  })

  it('gives every spot a label key, a host entity and labelled host fields', () => {
    for (const spot of EMBED_HOST_SPOTS) {
      expect(spot.labelKey).toMatch(/^reports\.embedSpots\./)
      expect(spot.hostEntityId).toMatch(/^[a-z_]+\.[a-z_]+$/)
      expect(spot.fields.length).toBeGreaterThan(0)
      for (const field of spot.fields) {
        expect(field.labelKey).toMatch(/^reports\.embedSpots\.fields\./)
        expect(field.label.length).toBeGreaterThan(0)
      }
      expect(new Set(spot.fields.map((field) => field.path)).size).toBe(spot.fields.length)
    }
  })

  it('looks spots up by id and by host entity', () => {
    expect(getEmbedHostSpot(PERSON_SPOT)?.hostEntityId).toBe('customers.person')
    expect(getEmbedHostSpotForEntity('customers.company')?.spotId).toBe(COMPANY_SPOT)
    expect(isKnownEmbedSpot('detail:customers.task:after-header')).toBe(false)
    expect(isKnownEmbedSpot(undefined)).toBe(false)
  })
})

describe('resolveEmbedParams', () => {
  it('reads dotted record fields and literal values', () => {
    const data = { company: { id: 'c-1' }, profile: { industry: '' } }
    expect(
      resolveEmbedParams(
        {
          companyId: { source: 'record-field', recordField: 'company.id' },
          industry: { source: 'record-field', recordField: 'profile.industry' },
          region: { source: 'literal', value: 'EMEA' },
        },
        data,
      ),
    ).toEqual({ companyId: 'c-1', region: 'EMEA' })
  })
})

describe('validateEmbedConfig', () => {
  it('accepts a spot with every required parameter bound', () => {
    expect(
      validateEmbedConfig({
        hostSpotId: COMPANY_SPOT,
        paramBindings: {
          companyId: { source: 'record-field', recordField: 'company.id' },
          region: { source: 'literal', value: 'EMEA' },
        },
        parameters: params,
      }),
    ).toEqual([])
  })

  it('rejects an unknown spot id', () => {
    const issues = validateEmbedConfig({ hostSpotId: 'detail:sales.invoice:after-header', parameters: [] })
    expect(issues.map((issue) => issue.code)).toEqual(['unknown_spot'])
  })

  it('rejects a host entity that does not match the spot', () => {
    const issues = validateEmbedConfig({
      hostSpotId: PERSON_SPOT,
      hostEntityId: 'customers.company',
      parameters: [],
    })
    expect(issues.map((issue) => issue.code)).toEqual(['entity_mismatch'])
  })

  it('rejects bindings to parameters the artifact does not declare', () => {
    const issues = validateEmbedConfig({
      hostSpotId: COMPANY_SPOT,
      paramBindings: {
        companyId: { source: 'record-field', recordField: 'company.id' },
        ownerId: { source: 'record-field', recordField: 'company.ownerUserId' },
      },
      parameters: params,
    })
    expect(issues).toEqual([
      expect.objectContaining({ code: 'undeclared_parameter', param: 'ownerId', path: 'paramBindings.ownerId' }),
    ])
  })

  it('blocks a required parameter left unbound', () => {
    const issues = validateEmbedConfig({ hostSpotId: COMPANY_SPOT, paramBindings: {}, parameters: params })
    expect(issues).toEqual([expect.objectContaining({ code: 'required_parameter_unbound', param: 'companyId' })])
  })

  it('treats a required parameter with a default value as satisfied', () => {
    const issues = validateEmbedConfig({
      hostSpotId: COMPANY_SPOT,
      parameters: [{ key: 'range', kind: 'date_range', required: true, defaultValue: 'last_30_days' }],
    })
    expect(issues).toEqual([])
  })

  it('rejects record fields the host entity does not expose but allows custom fields', () => {
    const issues = validateEmbedConfig({
      hostSpotId: PERSON_SPOT,
      paramBindings: {
        companyId: { source: 'record-field', recordField: 'company.id' },
        region: { source: 'record-field', recordField: 'customFields.region' },
      },
      parameters: params,
    })
    expect(issues.map((issue) => `${issue.code}:${issue.param}`)).toEqual(['unknown_record_field:companyId'])
  })

  it('rejects an empty fixed value', () => {
    const issues = validateEmbedConfig({
      hostSpotId: COMPANY_SPOT,
      paramBindings: {
        companyId: { source: 'record-field', recordField: 'company.id' },
        region: { source: 'literal', value: '  ' },
      },
      parameters: params,
    })
    expect(issues.map((issue) => issue.code)).toEqual(['empty_literal'])
  })
})

describe('readParameterDefs', () => {
  it('keeps well-formed entries only', () => {
    expect(readParameterDefs([{ key: 'a', kind: 'string' }, { key: 1 }, null, 'x'])).toEqual([{ key: 'a', kind: 'string' }])
    expect(readParameterDefs(null)).toEqual([])
  })
})

describe('embed schemas', () => {
  const base = {
    hostSpotId: COMPANY_SPOT,
    artifactType: 'report' as const,
    artifactId: ARTIFACT_ID,
  }

  it('accepts a registered spot without an explicit host entity', () => {
    expect(embedCreateSchema.safeParse(base).success).toBe(true)
  })

  it('leaves the spot registry check to the command and validates placement, size and visibility', () => {
    expect(embedCreateSchema.safeParse({ ...base, hostSpotId: 'detail:customers.task:after-header' }).success).toBe(true)
    expect(embedCreateSchema.safeParse({ ...base, hostSpotId: '' }).success).toBe(false)
    expect(embedCreateSchema.safeParse({ ...base, placement: 'footer' }).success).toBe(false)
    expect(embedCreateSchema.safeParse({ ...base, placement: 'tab' }).success).toBe(false)
    expect(embedCreateSchema.safeParse({ ...base, placement: 'after-header' }).success).toBe(false)
    expect(embedCreateSchema.safeParse({ ...base, placement: 'bottom', size: 'tall', collapsed: true }).success).toBe(true)
    expect(embedUpdateSchema.safeParse({ id: ARTIFACT_ID, size: 'huge' }).success).toBe(false)
    expect(embedUpdateSchema.safeParse({ id: ARTIFACT_ID, visibility: null }).success).toBe(true)
    expect(embedCreateSchema.safeParse({
      ...base,
      visibility: { requiredFeatures: ['sales.view'], condition: { kind: 'rule', field: 'company.status', op: 'eq', value: 'active' } },
    }).success).toBe(true)
    expect(embedCreateSchema.safeParse({
      ...base,
      visibility: { condition: { kind: 'rule', field: 'company.status', op: 'regex', value: '.*' } },
    }).success).toBe(false)
  })

  it('accepts literal and record-field bindings', () => {
    const parsed = embedCreateSchema.safeParse({
      ...base,
      paramBindings: {
        companyId: { source: 'record-field', recordField: 'company.id' },
        region: { source: 'literal', value: 'EMEA' },
      },
    })
    expect(parsed.success).toBe(true)
  })
})

describe('assertValidEmbedTarget', () => {
  const em = {} as EntityManager
  const scope = { tenantId: 't-1', organizationId: 'o-1' }

  beforeEach(() => mockedFindOne.mockReset())

  async function captureError(promise: Promise<unknown>): Promise<CrudHttpError> {
    try {
      await promise
    } catch (err) {
      if (err instanceof CrudHttpError) return err
      throw err
    }
    throw new Error('[internal] expected CrudHttpError')
  }

  it('derives the host entity from the spot when bindings are valid', async () => {
    mockedFindOne.mockResolvedValueOnce({ parametersJson: params })
    await expect(
      assertValidEmbedTarget(em, scope, {
        hostSpotId: COMPANY_SPOT,
        artifactType: 'report',
        artifactId: ARTIFACT_ID,
        paramBindings: { companyId: { source: 'record-field', recordField: 'company.id' } },
      }, hosts),
    ).resolves.toMatchObject({ hostEntityId: 'customers.company', unindexedFields: [] })
  })

  it('rejects a binding to an undeclared parameter with a 400', async () => {
    mockedFindOne.mockResolvedValueOnce({ parametersJson: params })
    const err = await captureError(
      assertValidEmbedTarget(em, scope, {
        hostSpotId: COMPANY_SPOT,
        artifactType: 'dashboard',
        artifactId: ARTIFACT_ID,
        paramBindings: {
          companyId: { source: 'record-field', recordField: 'company.id' },
          stage: { source: 'literal', value: 'won' },
        },
      }, hosts),
    )
    expect(err.status).toBe(400)
    expect(err.body).toEqual(expect.objectContaining({ code: 'EMBED_INVALID' }))
  })

  it('rejects an unknown spot with a 400', async () => {
    mockedFindOne.mockResolvedValueOnce({ parametersJson: [] })
    const err = await captureError(
      assertValidEmbedTarget(em, scope, {
        hostSpotId: 'detail:customers.task:after-header',
        artifactType: 'report',
        artifactId: ARTIFACT_ID,
        paramBindings: {},
      }, hosts),
    )
    expect(err.status).toBe(400)
  })

  it('rejects an artifact outside the caller scope', async () => {
    mockedFindOne.mockResolvedValueOnce(null)
    const err = await captureError(
      assertValidEmbedTarget(em, scope, {
        hostSpotId: COMPANY_SPOT,
        artifactType: 'report',
        artifactId: ARTIFACT_ID,
        paramBindings: {},
      }, hosts),
    )
    expect(err.status).toBe(400)
    expect(err.body).toEqual(expect.objectContaining({ code: 'EMBED_ARTIFACT_NOT_FOUND' }))
  })
})

describe('configurator drafts', () => {
  const companySpot = getEmbedHostSpot(COMPANY_SPOT)

  it('pre-binds fk parameters to a matching host id field', () => {
    expect(suggestBindingDraft(companySpot, { key: 'companyId', kind: 'fk' })).toEqual({ source: 'record-field', recordField: 'company.id' })
    expect(suggestBindingDraft(companySpot, { key: 'ownerUserId', kind: 'fk' })).toEqual({ source: 'record-field', recordField: 'company.ownerUserId' })
    expect(suggestBindingDraft(companySpot, { key: 'region', kind: 'string' })).toEqual({ source: 'none' })
  })

  it('keeps an existing binding', () => {
    expect(suggestBindingDraft(companySpot, { key: 'region', kind: 'string' }, { source: 'literal', value: 'EMEA' }))
      .toEqual({ source: 'literal', value: 'EMEA' })
  })

  it('omits unbound rows when building bindings', () => {
    expect(draftsToBindings({
      a: { source: 'none' },
      b: { source: 'record-field', recordField: 'company.id' },
      c: { source: 'literal', value: 3 },
    })).toEqual({ b: { source: 'record-field', recordField: 'company.id' }, c: { source: 'literal', value: 3 } })
  })
})

describe('record page spots', () => {
  it('registers the deal, sales document and catalog product pages', () => {
    expect(getEmbedHostSpotForEntity('customers.deal')?.spotId).toBe('detail:customers.deal:after-header')
    expect(getEmbedHostSpotForEntity('sales.order')?.spotId).toBe('detail:sales.order:after-header')
    expect(getEmbedHostSpotForEntity('sales.quote')?.spotId).toBe('detail:sales.quote:after-header')
    expect(getEmbedHostSpotForEntity('catalog.product')?.spotId).toBe('crud-form:catalog.product')
    expect(new Set(EMBED_HOST_SPOTS.map((spot) => spot.hostEntityId)).size).toBe(EMBED_HOST_SPOTS.length)
  })

  it('binds deal parameters to the deal payload, including the first linked company', () => {
    const dealSpot = getEmbedHostSpot('detail:customers.deal:after-header')
    const data = { deal: { id: 'deal-1', ownerUserId: 'user-1' }, companies: [{ id: 'company-9' }], people: [] }
    expect(resolveEmbedParams({
      dealId: { source: 'record-field', recordField: 'deal.id' },
      companyId: { source: 'record-field', recordField: 'companies.0.id' },
      personId: { source: 'record-field', recordField: 'people.0.id' },
    }, data)).toEqual({ dealId: 'deal-1', companyId: 'company-9' })
    expect(suggestBindingDraft(dealSpot, { key: 'ownerUserId', kind: 'fk' })).toEqual({ source: 'record-field', recordField: 'deal.ownerUserId' })
    expect(suggestBindingDraft(dealSpot, { key: 'dealId', kind: 'fk' })).toEqual({ source: 'record-field', recordField: 'deal.id' })
  })

  it('pre-binds a customerId parameter to the sales document customer', () => {
    const orderSpot = getEmbedHostSpot('detail:sales.order:after-header')
    expect(suggestBindingDraft(orderSpot, { key: 'customerId', kind: 'fk' })).toEqual({ source: 'record-field', recordField: 'customerEntityId' })
    expect(suggestBindingDraft(orderSpot, { key: 'orderId', kind: 'fk' })).toEqual({ source: 'record-field', recordField: 'id' })
  })

  it('accepts a product embed bound to the product id', () => {
    expect(validateEmbedConfig({
      hostSpotId: 'crud-form:catalog.product',
      hostEntityId: 'catalog.product',
      paramBindings: { productId: { source: 'record-field', recordField: 'id' } },
      parameters: [{ key: 'productId', kind: 'fk', required: true }],
    })).toEqual([])
  })

  it('unwraps list-shaped sample responses', () => {
    const orderSpot = getEmbedHostSpot('detail:sales.order:after-header')!
    const personSpot = getEmbedHostSpot(PERSON_SPOT)!
    expect(readSampleDetail(orderSpot, { items: [{ id: 'o-1' }] })).toEqual({ id: 'o-1' })
    expect(readSampleDetail(orderSpot, { items: [] })).toBeNull()
    expect(readSampleDetail(personSpot, { person: { id: 'p-1' } })).toEqual({ person: { id: 'p-1' } })
  })

  it('fills a missing top-level id from the host context', () => {
    expect(withHostRecordId({ title: 'Mug' }, 'prod-1')).toEqual({ title: 'Mug', id: 'prod-1' })
    expect(withHostRecordId({ id: 'own' }, 'prod-1')).toEqual({ id: 'own' })
    expect(withHostRecordId(null, 'prod-1')).toEqual({ id: 'prod-1' })
    expect(withHostRecordId({ title: 'Mug' }, null)).toEqual({ title: 'Mug' })
  })
})

describe('host registry normalization', () => {
  it('normalizes a declaration: custom-field wildcard, placements, defaults', () => {
    const [declaration] = defineReportEmbedHosts([{
      spotId: 'detail:example.thing:after-header',
      hostEntityId: 'example.thing',
      placements: { bottom: 'detail:example.thing:footer' },
      bindableFields: [
        { path: 'id', kind: 'id' },
        { path: 'customFields.*', kind: 'custom_field' },
      ],
    }])
    const host = normalizeEmbedHost(declaration)
    expect(host).toMatchObject({
      spotId: 'detail:example.thing:after-header',
      aliases: [],
      labelKey: 'reports.embedSpots.example.thing',
      placements: { bottom: 'detail:example.thing:footer' },
      sampleDetailShape: 'record',
      sampleListPath: null,
      allowsCustomFields: true,
      fields: [{ path: 'id', kind: 'id', labelKey: 'reports.embedSpots.fields.id', label: 'id' }],
    })
    expect(sampleDetailUrl(host, 'x')).toBeNull()
  })

  it('rejects a declaration without a bottom placement', () => {
    expect(() => defineReportEmbedHosts([{
      spotId: 'a',
      hostEntityId: 'example.thing',
      placements: { 'after-header': 'b' } as never,
      bindableFields: [],
    }])).toThrow('[internal]')
  })

  it('keeps the first declaration of a spot and resolves aliases and placement spots', () => {
    const list = buildEmbedHostList(defineReportEmbedHosts([
      { spotId: 's1', aliases: ['legacy:s1'], hostEntityId: 'example.a', placements: { bottom: 's1:footer' }, bindableFields: [] },
      { spotId: 's1', hostEntityId: 'example.dup', placements: { bottom: 's1' }, bindableFields: [] },
    ]))
    expect(list).toHaveLength(1)
    expect(getHost(list, 'legacy:s1')?.hostEntityId).toBe('example.a')
    expect(getHost(list, 's1:footer')?.spotId).toBe('s1')
    expect(resolveEmbedHost(list, { spot: 'nope', entity: 'example.a' })?.spotId).toBe('s1')
    expect(resolveEmbedHost(list, { spot: null, entity: null })).toBeUndefined()
  })

  it('fills the sample detail URL template', () => {
    expect(sampleDetailUrl(getEmbedHostSpot(COMPANY_SPOT)!, 'a b')).toBe('/api/customers/companies/a%20b')
  })
})

describe('placement and condition validation', () => {
  it('accepts the bottom placement on every host and rejects a removed one', () => {
    for (const spot of EMBED_HOST_SPOTS) {
      expect(validateEmbedConfig({ hostSpotId: spot.spotId, parameters: [], placement: 'bottom' })).toEqual([])
    }
    const issues = validateEmbedConfig({
      hostSpotId: 'crud-form:catalog.product',
      parameters: [],
      placement: 'tab' as never,
    })
    expect(issues).toEqual([expect.objectContaining({ code: 'unsupported_placement', param: 'tab' })])
  })

  it('rejects condition fields the host does not expose, allowing custom fields', () => {
    const issues = validateEmbedConfig({
      hostSpotId: COMPANY_SPOT,
      parameters: [],
      condition: {
        kind: 'group',
        op: 'and',
        children: [
          { kind: 'rule', field: 'company.status', op: 'eq', value: 'active' },
          { kind: 'rule', field: 'customFields.tier', op: 'eq', value: 'gold' },
          { kind: 'rule', field: 'company.secret', op: 'is_null' },
        ],
      },
    })
    expect(issues).toEqual([expect.objectContaining({ code: 'unknown_condition_field', param: 'company.secret' })])
  })

  it('pre-binds an fk parameter to a matching fk host field', () => {
    expect(suggestBindingDraft(getEmbedHostSpot(PERSON_SPOT), { key: 'companyId', kind: 'fk' }))
      .toEqual({ source: 'record-field', recordField: 'profile.companyEntityId' })
  })
})

describe('findUnindexedBindingFields', () => {
  const definition = {
    filters: [
      { kind: 'parameter', field: 'customer_id', parameter: 'companyId' },
      { kind: 'group', children: [{ kind: 'parameter', field: 'id', parameter: 'orderId' }, { kind: 'parameter', field: 'channel', parameter: 'channel' }] },
      { kind: 'literal', field: 'status' },
    ],
  }
  const bindings = {
    companyId: { source: 'record-field' as const, recordField: 'company.id' },
    orderId: { source: 'record-field' as const, recordField: 'id' },
    channel: { source: 'literal' as const, value: 'web' },
  }

  it('lists record-bound filter fields a large dataset does not index', () => {
    expect(findUnindexedBindingFields(definition, { large: true, indexedFields: ['id'] }, bindings)).toEqual(['customer_id'])
  })

  it('ignores small datasets, literal bindings and missing inputs', () => {
    expect(findUnindexedBindingFields(definition, { large: false }, bindings)).toEqual([])
    expect(findUnindexedBindingFields(definition, { large: true, indexedFields: ['id', 'customer_id'] }, bindings)).toEqual([])
    expect(findUnindexedBindingFields(null, { large: true }, bindings)).toEqual([])
    expect(findUnindexedBindingFields(definition, null, bindings)).toEqual([])
  })

  it('collapses new embeds whose bindings hit unindexed fields', async () => {
    mockedFindOne.mockReset()
    mockedFindOne.mockResolvedValueOnce({ parametersJson: [{ key: 'companyId', kind: 'fk' }], datasetId: 'sales.orders', definitionJson: definition })
    await expect(assertValidEmbedTarget({} as EntityManager, { tenantId: 't-1', organizationId: 'o-1' }, {
      hostSpotId: COMPANY_SPOT,
      artifactType: 'report',
      artifactId: ARTIFACT_ID,
      paramBindings: { companyId: { source: 'record-field', recordField: 'company.id' } },
    }, hosts)).resolves.toMatchObject({ unindexedFields: ['customer_id'] })
  })
})
