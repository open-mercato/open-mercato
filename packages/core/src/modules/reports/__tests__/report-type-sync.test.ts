jest.mock('../commands/shared', () => ({
  assertDefinitionSavable: jest.fn(async () => undefined),
  loadAclContext: jest.fn(async () => ({ folder: { id: 'f1' }, acl: { userFeatures: new Set(['reports.author']) }, access: {} })),
  requireTenant: () => ({ tenantId: 't1', organizationId: 'o1', userId: 'u1' }),
}))
jest.mock('../lib/folder-acl', () => ({ canEditFolder: () => true, resolveArtifactPermission: () => 'edit' }))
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

import { updateReportCommand } from '../commands/report'
import { reportCreateSchema } from '../data/validators'

const FOLDER = '00000000-0000-4000-8000-000000000001'
const REPORT = '00000000-0000-4000-8000-000000000002'

describe('BUILDER-11: report type always equals the definition type', () => {
  test('create rejects a type that differs from definition.type', () => {
    const parsed = reportCreateSchema.safeParse({
      folderId: FOLDER,
      name: 'x',
      type: 'summary',
      datasetId: 'customers.deals',
      definition: { type: 'flat_list', fields: ['id'], filters: [], sort: [] },
    })
    expect(parsed.success).toBe(false)
    if (!parsed.success) expect(parsed.error.issues[0].path).toEqual(['type'])
  })

  test('create accepts a matching type', () => {
    expect(
      reportCreateSchema.safeParse({
        folderId: FOLDER,
        name: 'x',
        type: 'flat_list',
        datasetId: 'customers.deals',
        definition: { type: 'flat_list', fields: ['id'], filters: [], sort: [] },
      }).success,
    ).toBe(true)
  })

  test('update with a new definition moves the type column along', async () => {
    const report = { id: REPORT, folderId: FOLDER, ownerUserId: 'u1', datasetId: 'customers.deals', type: 'flat_list', definitionJson: { type: 'flat_list' }, version: 1, tenantId: 't1', organizationId: 'o1' }
    const em = { findOne: jest.fn(async () => report), flush: jest.fn(async () => undefined) }
    const services: Record<string, unknown> = { em: { fork: () => em }, dataEngine: {} }
    const ctx = { container: { resolve: (name: string) => services[name] } } as never
    await updateReportCommand.execute(
      {
        id: REPORT,
        definition: { type: 'grouped', fields: [], groupBy: ['status'], measures: [{ field: 'id', aggregation: 'count', alias: 'n' }], filters: [], sort: [] },
      } as never,
      ctx,
    )
    expect(report.type).toBe('grouped')
    expect(report.definitionJson.type).toBe('grouped')
  })
})
