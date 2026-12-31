import { generatorPlugins } from '../generators'
import {
  collectConditionFields,
  embedVisibilitySchema,
  evaluateEmbedCondition,
  passesEmbedFeatureRule,
  readEmbedVisibility,
  type EmbedCondition,
} from '../lib/embed-visibility'
import {
  buildEmbedRenderItems,
  embedBelongsToHost,
  readEmbedPlacement,
  readEmbedSize,
  type EmbedRenderArtifactLoader,
  type EmbedRenderSource,
} from '../lib/embed-render'
import {
  buildEmbedSavePayload,
  buildVisibility,
  conditionOpTakesValue,
  conditionToDraft,
  draftToCondition,
} from '../lib/embed-configurator'
import { embedVisibleToUser } from '../lib/embed-access'
import { __setEmbedHostDeclarations, listEmbedHosts } from '../lib/embed-hosts-registry'
import { compactHeadline } from '../widgets/injection/record-embed-host/CompactReportChart'
import { embeddedDashboardLayout } from '../widgets/injection/record-embed-host/EmbeddedDashboard'
import { filterEmbedsForRecord } from '../widgets/injection/record-embed-host/widget.client'
import { coreEmbedHostDeclarations, coreEmbedHosts } from './support/embed-hosts'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))

const REPORT_A = '11111111-1111-4111-8111-111111111111'
const REPORT_B = '33333333-3333-4333-8333-333333333333'
const DASHBOARD = '44444444-4444-4444-8444-444444444444'
const COMPANY_SPOT = 'detail:customers.company:after-header'
const companyHost = coreEmbedHosts.find((host) => host.spotId === COMPANY_SPOT)!

const company = {
  company: { id: 'c-1', status: 'Active', lifecycleStage: 'customer', tags: ['vip', 'eu'], createdAt: '2026-01-10' },
  profile: { industry: 'Retail', sizeBucket: '' },
  customFields: { arr: '1200' },
}

describe('embed visibility conditions', () => {
  const rule = (field: string, op: string, value?: unknown) =>
    ({ kind: 'rule', field, op, value }) as EmbedCondition

  it('treats no condition and empty groups as visible', () => {
    expect(evaluateEmbedCondition(null, company)).toBe(true)
    expect(evaluateEmbedCondition({ kind: 'group', op: 'or', children: [] }, company)).toBe(true)
  })

  it('evaluates equality, lists and contains case-insensitively, including array fields', () => {
    expect(evaluateEmbedCondition(rule('company.status', 'eq', 'active'), company)).toBe(true)
    expect(evaluateEmbedCondition(rule('company.status', 'ne', 'active'), company)).toBe(false)
    expect(evaluateEmbedCondition(rule('company.lifecycleStage', 'in', ['lead', 'Customer']), company)).toBe(true)
    expect(evaluateEmbedCondition(rule('company.lifecycleStage', 'nin', 'lead, customer'), company)).toBe(false)
    expect(evaluateEmbedCondition(rule('company.tags', 'eq', 'VIP'), company)).toBe(true)
    expect(evaluateEmbedCondition(rule('profile.industry', 'contains', 'tai'), company)).toBe(true)
  })

  it('evaluates emptiness and numeric / date ordering', () => {
    expect(evaluateEmbedCondition(rule('profile.sizeBucket', 'is_null'), company)).toBe(true)
    expect(evaluateEmbedCondition(rule('profile.industry', 'is_not_null'), company)).toBe(true)
    expect(evaluateEmbedCondition(rule('customFields.arr', 'gte', 1000), company)).toBe(true)
    expect(evaluateEmbedCondition(rule('customFields.arr', 'lt', '1000'), company)).toBe(false)
    expect(evaluateEmbedCondition(rule('company.createdAt', 'gt', '2025-12-31'), company)).toBe(true)
    expect(evaluateEmbedCondition(rule('company.status', 'gt', 5), company)).toBe(false)
  })

  it('combines groups with and / or', () => {
    const condition: EmbedCondition = {
      kind: 'group',
      op: 'and',
      children: [
        rule('company.status', 'eq', 'active'),
        { kind: 'group', op: 'or', children: [rule('profile.industry', 'eq', 'Banking'), rule('customFields.arr', 'gt', 100)] },
      ],
    }
    expect(evaluateEmbedCondition(condition, company)).toBe(true)
    expect(collectConditionFields(condition)).toEqual(['company.status', 'profile.industry', 'customFields.arr'])
  })

  it('validates the stored visibility shape and bounds its depth', () => {
    expect(embedVisibilitySchema.safeParse({ requiredFeatures: ['sales.view'] }).success).toBe(true)
    let deep: EmbedCondition = rule('company.status', 'eq', 'x')
    for (let level = 0; level < 6; level += 1) deep = { kind: 'group', op: 'and', children: [deep] }
    expect(embedVisibilitySchema.safeParse({ condition: deep }).success).toBe(false)
    expect(readEmbedVisibility({ condition: { kind: 'rule', field: 'x', op: 'bogus' } })).toEqual({})
    expect(readEmbedVisibility(null)).toEqual({})
  })

  it('applies required features through the supplied (wildcard-aware) check', () => {
    expect(passesEmbedFeatureRule({}, () => false)).toBe(true)
    expect(passesEmbedFeatureRule({ requiredFeatures: ['sales.view'] }, (feature) => feature === 'sales.view')).toBe(true)
    expect(passesEmbedFeatureRule({ requiredFeatures: ['sales.view', 'sales.edit'] }, (feature) => feature === 'sales.view')).toBe(false)
    expect(embedVisibleToUser({ enabled: true, visibilityJson: { requiredFeatures: ['sales.view'] } }, new Set(['sales.*']))).toBe(true)
    expect(embedVisibleToUser({ enabled: true, visibilityJson: { requiredFeatures: ['sales.view'] } }, new Set(['reports.view']))).toBe(false)
    expect(embedVisibleToUser({ enabled: false, visibilityJson: null }, new Set(['*']))).toBe(false)
  })

  it('filters render items by the loaded record on the client', () => {
    const items = [
      { id: 'a', condition: null },
      { id: 'b', condition: rule('company.status', 'eq', 'inactive') },
    ] as unknown as Parameters<typeof filterEmbedsForRecord>[0]
    expect(filterEmbedsForRecord(items, company).map((item) => item.id)).toEqual(['a'])
  })
})

describe('buildEmbedRenderItems', () => {
  const embed = (overrides: Partial<EmbedRenderSource>): EmbedRenderSource => ({
    id: 'e',
    hostSpotId: COMPANY_SPOT,
    artifactType: 'report',
    artifactId: REPORT_A,
    paramBindingsJson: { companyId: { source: 'record-field', recordField: 'company.id' } },
    displayTitle: null,
    position: 0,
    placement: null,
    size: null,
    collapsed: false,
    visibilityJson: null,
    enabled: true,
    updatedAt: new Date('2026-12-01T10:00:00.000Z'),
    ...overrides,
  })

  function loader(): EmbedRenderArtifactLoader & { loadReport: jest.Mock; loadDashboard: jest.Mock } {
    const reports: Record<string, { name: string; canView: boolean }> = {
      [REPORT_A]: { name: 'Orders by month', canView: true },
      [REPORT_B]: { name: 'Hidden folder report', canView: false },
    }
    return {
      loadReport: jest.fn(async (id: string) => reports[id]
        ? { canView: reports[id].canView, report: { id, name: reports[id].name, definition: null, parameters: [], datasetId: null } }
        : null),
      loadDashboard: jest.fn(async (id: string) => id === DASHBOARD
        ? {
            canView: true,
            dashboard: {
              id,
              name: 'Account health',
              parametersJson: [],
              layoutJson: {
                tiles: [
                  { id: 't1', kind: 'report', reportId: REPORT_A, x: 0, y: 0, w: 6, h: 3 },
                  { id: 't2', kind: 'report', reportId: REPORT_B, x: 6, y: 0, w: 6, h: 3 },
                  { id: 't3', kind: 'text', x: 0, y: 3, w: 12, h: 2, text: { markdown: '# Notes' } },
                ],
              },
            },
          }
        : null),
    }
  }

  it('keeps enabled embeds of the host, in position order, defaulting placement and size', async () => {
    const artifacts = loader()
    const items = await buildEmbedRenderItems({
      embeds: [
        embed({ id: 'second', position: 2, size: 'tall', displayTitle: 'Revenue' }),
        embed({ id: 'first', position: 1 }),
        embed({ id: 'disabled', enabled: false }),
        embed({ id: 'other-host', hostSpotId: 'detail:customers.person:after-header' }),
      ],
      host: companyHost,
      hasFeature: () => true,
      loader: artifacts,
    })
    expect(items.map((item) => [item.id, item.title, item.placement, item.size])).toEqual([
      ['first', 'Orders by month', 'bottom', 'normal'],
      ['second', 'Revenue', 'bottom', 'tall'],
    ])
    expect(items[0].updatedAt).toBe('2026-12-01T10:00:00.000Z')
    expect(artifacts.loadReport).toHaveBeenCalledTimes(1)
  })

  it('renders embeds stored with a legacy placement in the bottom section', async () => {
    const productHost = coreEmbedHosts.find((host) => host.hostEntityId === 'catalog.product')!
    const items = await buildEmbedRenderItems({
      embeds: [
        embed({ id: 'tab', hostSpotId: productHost.spotId, placement: 'tab' }),
        embed({ id: 'hdr', hostSpotId: productHost.spotId, placement: 'after-header' }),
        embed({ id: 'bottom', hostSpotId: productHost.spotId, placement: 'bottom' }),
      ],
      host: productHost,
      placement: 'bottom',
      hasFeature: () => true,
      loader: loader(),
    })
    expect(items.map((item) => [item.id, item.placement])).toEqual([['tab', 'bottom'], ['hdr', 'bottom'], ['bottom', 'bottom']])
  })

  it('omits embeds hidden by required features or folder ACL instead of returning error cards', async () => {
    const items = await buildEmbedRenderItems({
      embeds: [
        embed({ id: 'gated', visibilityJson: { requiredFeatures: ['sales.view'] } }),
        embed({ id: 'acl', artifactId: REPORT_B }),
        embed({ id: 'missing', artifactId: '55555555-5555-4555-8555-555555555555' }),
        embed({ id: 'ok', visibilityJson: { condition: { kind: 'rule', field: 'company.status', op: 'eq', value: 'active' } } }),
      ],
      host: companyHost,
      hasFeature: (feature) => feature !== 'sales.view',
      loader: loader(),
    })
    expect(items.map((item) => item.id)).toEqual(['ok'])
    expect(items[0].condition).toEqual({ kind: 'rule', field: 'company.status', op: 'eq', value: 'active' })
  })

  it('ships a dashboard layout with only the tile reports the viewer may open', async () => {
    const [item] = await buildEmbedRenderItems({
      embeds: [embed({ id: 'dash', artifactType: 'dashboard', artifactId: DASHBOARD })],
      host: companyHost,
      hasFeature: () => true,
      loader: loader(),
    })
    expect(item.title).toBe('Account health')
    expect(item.dashboard?.tiles.map((tile) => tile.id)).toEqual(['t1', 't2', 't3'])
    expect(Object.keys(item.dashboard?.reports ?? {})).toEqual([REPORT_A])
    expect(item.dashboard?.tiles[2].text).toEqual({ markdown: '# Notes' })
  })

  it('reads stored placement, size and host aliases defensively', () => {
    expect(readEmbedPlacement('bottom')).toBe('bottom')
    expect(readEmbedPlacement('sidebar')).toBe('bottom')
    expect(readEmbedPlacement('footer')).toBe('bottom')
    expect(readEmbedSize('compact')).toBe('compact')
    expect(readEmbedSize(undefined)).toBe('normal')
    expect(embedBelongsToHost({ hostSpotId: 'legacy' }, { ...companyHost, aliases: ['legacy'] })).toBe(true)
  })
})

describe('embed configurator helpers', () => {
  it('round-trips a one-level condition through the dialog rows', () => {
    const draft = conditionToDraft({
      kind: 'group',
      op: 'or',
      children: [
        { kind: 'rule', field: 'company.status', op: 'in', value: ['a', 'b'] },
        { kind: 'rule', field: 'profile.industry', op: 'is_null' },
      ],
    })
    expect(draft).toEqual({
      match: 'or',
      rows: [
        { field: 'company.status', op: 'in', value: 'a, b' },
        { field: 'profile.industry', op: 'is_null', value: '' },
      ],
    })
    expect(draftToCondition(draft)).toEqual({
      kind: 'group',
      op: 'or',
      children: [
        { kind: 'rule', field: 'company.status', op: 'in', value: ['a', 'b'] },
        { kind: 'rule', field: 'profile.industry', op: 'is_null' },
      ],
    })
  })

  it('drops incomplete rows and empty visibility', () => {
    expect(draftToCondition({ match: 'and', rows: [{ field: '', op: 'eq', value: 'x' }, { field: 'a', op: 'eq', value: ' ' }] })).toBeNull()
    expect(buildVisibility(' , ', { match: 'and', rows: [] })).toBeNull()
    expect(buildVisibility('sales.view, sales.edit', { match: 'and', rows: [] })).toEqual({ requiredFeatures: ['sales.view', 'sales.edit'] })
    expect(conditionOpTakesValue('is_not_null')).toBe(false)
    expect(conditionOpTakesValue('gte')).toBe(true)
  })

  it('builds the save payload with a trimmed or null title', () => {
    const payload = buildEmbedSavePayload({
      id: null,
      hostSpotId: COMPANY_SPOT,
      artifactType: 'report',
      artifactId: REPORT_A,
      paramBindings: {},
      displayTitle: '   ',
      placement: 'bottom',
      size: 'compact',
      collapsed: true,
      visibility: null,
    })
    expect(payload).toEqual({
      hostSpotId: COMPANY_SPOT,
      artifactType: 'report',
      artifactId: REPORT_A,
      paramBindings: {},
      displayTitle: null,
      placement: 'bottom',
      size: 'compact',
      collapsed: true,
      visibility: null,
    })
    expect(buildEmbedSavePayload({ ...payload, id: 'e1', displayTitle: ' X ' } as never)).toMatchObject({ id: 'e1', displayTitle: 'X' })
  })
})

describe('compact and dashboard embeds', () => {
  it('headlines a one-row summary value, otherwise the total', () => {
    expect(compactHeadline([{ revenue: 42 }], 1, { type: 'summary' } as never)).toEqual({ key: 'revenue', value: 42 })
    expect(compactHeadline([{ a: 1 }, { a: 2 }], 2, { type: 'summary' } as never)).toEqual({ key: null, value: 2 })
    expect(compactHeadline([], 0, null)).toEqual({ key: null, value: 0 })
  })

  it('lays an embedded dashboard out with its own grid for the measured width', () => {
    const tiles = [
      { id: 'b', kind: 'report', reportId: null, title: null, mode: 'inline', x: 6, y: 0, w: 6, h: 2, text: null },
      { id: 'c', kind: 'report', reportId: null, title: null, mode: 'inline', x: 0, y: 2, w: 12, h: 2, text: null },
      { id: 'a', kind: 'report', reportId: null, title: null, mode: 'inline', x: 0, y: 0, w: 6, h: 2, text: null },
    ]
    const dashboard = { grid: { cols: 12, rowHeight: 80, gap: 8 }, tiles }
    const rects = (width: number) => embeddedDashboardLayout(dashboard, width).tiles.map((tile) => [tile.id, tile.x, tile.y, tile.w])
    expect(embeddedDashboardLayout(dashboard, 1200).breakpoint).toBe('lg')
    expect(rects(1200)).toEqual([['a', 0, 0, 6], ['b', 6, 0, 6], ['c', 0, 2, 12]])
    expect(embeddedDashboardLayout(dashboard, 700)).toMatchObject({ breakpoint: 'md', cols: 6 })
    expect(rects(700)).toEqual([['a', 0, 0, 3], ['b', 3, 0, 3], ['c', 0, 2, 6]])
    expect(embeddedDashboardLayout(dashboard, 320)).toMatchObject({ breakpoint: 'sm', cols: 1 })
    expect(rects(320).map(([id]) => id)).toEqual(['a', 'b', 'c'])
  })

  it('uses a stored tablet layout of the dashboard', () => {
    const tiles = [
      { id: 'a', kind: 'report', reportId: null, title: null, mode: 'inline', x: 0, y: 0, w: 6, h: 2, text: null },
      { id: 'b', kind: 'report', reportId: null, title: null, mode: 'inline', x: 6, y: 0, w: 6, h: 2, text: null },
    ]
    const layout = embeddedDashboardLayout({
      grid: { cols: 12, rowHeight: 80, gap: 8 },
      tiles,
      breakpoints: { md: [{ id: 'a', x: 0, y: 0, w: 6, h: 2 }, { id: 'b', x: 0, y: 2, w: 6, h: 2 }] },
    }, 700)
    expect(layout.tiles.map((tile) => [tile.id, tile.y, tile.w])).toEqual([['a', 0, 6], ['b', 2, 6]])
  })
})

describe('embed host registry', () => {
  afterEach(() => __setEmbedHostDeclarations(null))

  it('reads declarations through the test seam and falls back to the generated registry', async () => {
    __setEmbedHostDeclarations(coreEmbedHostDeclarations)
    expect((await listEmbedHosts()).map((host) => host.hostEntityId)).toEqual([
      'customers.person',
      'customers.company',
      'customers.deal',
      'sales.order',
      'sales.quote',
      'catalog.product',
    ])
    __setEmbedHostDeclarations(null)
    expect(await listEmbedHosts()).toEqual([])
  })

  it('generates a registry module collecting reportEmbedHosts from extension-points files', () => {
    const plugin = generatorPlugins.find((candidate) => candidate.id === 'reports.embed-hosts')!
    expect(plugin.conventionFile).toBe('extension-points.ts')
    const entry = plugin.configExpr('REPORTS_EMBED_HOSTS_customers', 'customers')
    expect(entry).toContain("moduleId: 'customers'")
    expect(entry).toContain('reportEmbedHosts')
    // Host modules declare their hosts `as const`, so the generated cast must accept
    // a readonly array; a mutable cast fails `next build` type checking (TS2352).
    expect(entry).toContain('reportEmbedHosts?: readonly ReportEmbedHostDeclaration[]')
    const output = plugin.buildOutput({
      importSection: "import * as REPORTS_EMBED_HOSTS_customers from '@open-mercato/core/modules/customers/extension-points'",
      entriesLiteral: entry,
    })
    expect(output).toContain('export const allReportEmbedHosts')
    expect(output).toContain('export const reportEmbedHostConfigEntries')
  })
})
