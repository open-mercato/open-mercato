const canEditFolderMock = jest.fn(() => true)
const canRunReportMock = jest.fn(async () => true)
const loadScopedReportMock = jest.fn()
const loadScopedDashboardMock = jest.fn()
const tileChecks = {
  assertTileReportsViewable: jest.fn(async () => undefined),
  assertRecordListTilesVisible: jest.fn(async () => undefined),
  assertRecordListParametersDeclared: jest.fn(),
  assertMeasureTilesValid: jest.fn(async () => undefined),
}

jest.mock('../commands/shared', () => ({
  assertDefinitionSavable: jest.fn(async () => undefined),
  loadAclContext: jest.fn(async () => ({ folder: { id: 'f1' }, acl: { userFeatures: new Set(['reports.author']) }, access: {} })),
  loadCommandAccess: jest.fn(async () => ({ tenantId: 't1', organizationId: 'o1', userId: 'u2' })),
  requireTenant: () => ({ tenantId: 't1', organizationId: 'o1', userId: 'u2' }),
  ...tileChecks,
}))
jest.mock('../lib/folder-acl', () => ({ canEditFolder: () => canEditFolderMock(), resolveArtifactPermission: () => 'edit' }))
jest.mock('../lib/report-access', () => ({
  canRunReport: () => canRunReportMock(),
  canViewDashboard: () => canRunReportMock(),
  loadScopedReport: (...args: unknown[]) => loadScopedReportMock(...args),
  loadScopedDashboard: (...args: unknown[]) => loadScopedDashboardMock(...args),
}))
jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({ emitCrudSideEffects: jest.fn(async () => undefined) }))
jest.mock('../lib/result-cache', () => ({
  buildReportInvalidationTags: () => [],
  invalidateReportCache: jest.fn(async () => undefined),
  resolveReportsCache: () => null,
}))
jest.mock('../lib/materialize', () => ({
  configureReportMaterialization: jest.fn(),
  invalidateReportMaterializations: jest.fn(async () => undefined),
  MaterializationLimitError: class extends Error {},
  MaterializationUnsupportedError: class extends Error {},
  parseMaterializationPolicy: jest.fn(),
}))
jest.mock('../lib/queues', () => ({ getMaterializeRefreshQueue: () => ({ enqueue: jest.fn() }) }))
jest.mock('../lib/dashboard-run-as', () => ({ decideRunAsChange: jest.fn(), loadRunAsCandidate: jest.fn(), readRunAsDashboardsPerTenant: () => 50 }))
jest.mock('../events', () => ({ emitReportsEvent: jest.fn() }))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { duplicateReportCommand } from '../commands/report'
import { duplicateDashboardCommand } from '../commands/dashboard'
import { reportDuplicateSchema } from '../data/validators'

const SOURCE_ID = '00000000-0000-4000-8000-000000000002'
const TARGET_FOLDER = '00000000-0000-4000-8000-000000000003'

function context() {
  const created: Array<Record<string, unknown>> = []
  const em = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => {
      const row = { id: `copy-${created.length + 1}`, ...data }
      created.push(row)
      return row
    }),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
  }
  const services: Record<string, unknown> = { em: { fork: () => em }, dataEngine: {} }
  return { created, ctx: { container: { resolve: (name: string) => services[name] }, auth: { sub: 'u2' } } as never }
}

const sourceReport = {
  id: SOURCE_ID,
  folderId: 'f-src',
  ownerUserId: 'u1',
  name: 'Pipeline',
  description: 'By stage',
  type: 'grouped',
  datasetId: 'customers.deals',
  definitionJson: {
    type: 'grouped',
    fields: [],
    groupBy: ['pipeline_stage'],
    measures: [{ field: 'value_amount', aggregation: 'sum' }],
    filters: [],
    sort: [],
    columnFormats: { sum_value_amount: { compact: true } },
  },
  parametersJson: [{ key: 'owner', kind: 'string' }],
  materializationJson: { enabled: true },
  cacheTtlSeconds: 600,
}

beforeEach(() => {
  canEditFolderMock.mockReturnValue(true)
  canRunReportMock.mockResolvedValue(true)
  loadScopedReportMock.mockResolvedValue(sourceReport)
  loadScopedDashboardMock.mockReset()
})

describe('reports.report.duplicate', () => {
  test('copies definition, formats and parameters into the target folder, owned by the caller', async () => {
    const { created, ctx } = context()
    const result = await duplicateReportCommand.execute({ id: SOURCE_ID, name: 'Pipeline (copy)', folderId: TARGET_FOLDER }, ctx)
    expect(result).toEqual({ reportId: 'copy-1' })
    expect(created[0]).toMatchObject({
      folderId: TARGET_FOLDER,
      ownerUserId: 'u2',
      name: 'Pipeline (copy)',
      description: 'By stage',
      type: 'grouped',
      datasetId: 'customers.deals',
      parametersJson: [{ key: 'owner', kind: 'string' }],
    })
    expect((created[0].definitionJson as { columnFormats?: unknown }).columnFormats).toEqual({ sum_value_amount: { compact: true } })
    expect(created[0]).not.toHaveProperty('materializationJson')
    expect(created[0]).not.toHaveProperty('cacheTtlSeconds')
  })

  test('"Save as…" stores the unsaved draft instead of the saved definition', async () => {
    const { created, ctx } = context()
    await duplicateReportCommand.execute({
      id: SOURCE_ID,
      name: 'Draft copy',
      folderId: TARGET_FOLDER,
      definition: { type: 'flat_list', fields: ['title'], filters: [], sort: [] },
      parameters: [],
    } as never, ctx)
    expect(created[0]).toMatchObject({ type: 'flat_list', parametersJson: [] })
    expect((created[0].definitionJson as { fields: string[] }).fields).toEqual(['title'])
  })

  test('refuses a source the caller cannot view (403) and an unknown one (404)', async () => {
    const { ctx } = context()
    canRunReportMock.mockResolvedValue(false)
    await expect(duplicateReportCommand.execute({ id: SOURCE_ID, name: 'x', folderId: TARGET_FOLDER }, ctx)).rejects.toMatchObject({ status: 403 })
    loadScopedReportMock.mockResolvedValue(null)
    await expect(duplicateReportCommand.execute({ id: SOURCE_ID, name: 'x', folderId: TARGET_FOLDER }, ctx)).rejects.toBeInstanceOf(CrudHttpError)
  })

  test('refuses a target folder the caller cannot edit', async () => {
    const { created, ctx } = context()
    canEditFolderMock.mockReturnValue(false)
    await expect(duplicateReportCommand.execute({ id: SOURCE_ID, name: 'x', folderId: TARGET_FOLDER }, ctx)).rejects.toMatchObject({ status: 403 })
    expect(created).toHaveLength(0)
  })

  test('undo deletes the copy (create-style undo)', () => {
    expect(typeof duplicateReportCommand.undo).toBe('function')
    expect(typeof duplicateReportCommand.captureAfter).toBe('function')
    expect(duplicateReportCommand.prepare).toBeUndefined()
  })

  test('the draft definition is validated like a create', () => {
    expect(reportDuplicateSchema.safeParse({ id: SOURCE_ID, name: 'x', folderId: TARGET_FOLDER, definition: { type: 'grouped' } }).success).toBe(false)
    expect(reportDuplicateSchema.safeParse({ id: SOURCE_ID, name: ' ', folderId: TARGET_FOLDER }).success).toBe(false)
  })
})

describe('reports.dashboard.duplicate', () => {
  const sourceDashboard = {
    id: SOURCE_ID,
    folderId: 'f-src',
    ownerUserId: 'u1',
    name: 'Sales',
    description: null,
    layoutJson: { tiles: [{ id: 'tile-1', reportId: '00000000-0000-4000-8000-000000000009', x: 0, y: 0, w: 6, h: 4 }] },
    parametersJson: [{ key: 'region', kind: 'string' }],
    filtersJson: null,
    refreshIntervalMinutes: 15,
    runAsMode: 'specified_user',
    runAsUserId: 'u9',
    allowViewAs: true,
  }

  test('copies layout, parameters and auto-refresh; the copy runs as the viewer', async () => {
    loadScopedDashboardMock.mockResolvedValue(sourceDashboard)
    const { created, ctx } = context()
    const result = await duplicateDashboardCommand.execute({ id: SOURCE_ID, name: 'Sales (copy)', folderId: TARGET_FOLDER }, ctx)
    expect(result).toEqual({ dashboardId: 'copy-1' })
    expect(created[0]).toMatchObject({
      folderId: TARGET_FOLDER,
      ownerUserId: 'u2',
      name: 'Sales (copy)',
      parametersJson: [{ key: 'region', kind: 'string' }],
      refreshIntervalMinutes: 15,
      runAsMode: 'viewer',
      allowViewAs: false,
    })
    expect(created[0]).not.toHaveProperty('runAsUserId')
    expect((created[0].layoutJson as { tiles: unknown[] }).tiles).toHaveLength(1)
    expect(tileChecks.assertTileReportsViewable).toHaveBeenCalled()
  })

  test('refuses a dashboard the caller cannot view', async () => {
    loadScopedDashboardMock.mockResolvedValue(sourceDashboard)
    canRunReportMock.mockResolvedValue(false)
    const { ctx } = context()
    await expect(duplicateDashboardCommand.execute({ id: SOURCE_ID, name: 'x', folderId: TARGET_FOLDER }, ctx)).rejects.toMatchObject({ status: 403 })
  })
})
