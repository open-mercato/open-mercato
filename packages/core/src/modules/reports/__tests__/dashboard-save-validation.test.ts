const loadScopedReportMock = jest.fn()
const loadDatasetMock = jest.fn()
const resolveAccessForUserMock = jest.fn()

jest.mock('../lib/report-access', () => ({
  loadScopedReport: (...args: unknown[]) => loadScopedReportMock(...args),
  canRunReport: jest.fn(async () => true),
}))
jest.mock('../lib/datasets-registry', () => ({
  loadDataset: (...args: unknown[]) => loadDatasetMock(...args),
}))
jest.mock('../lib/access', () => ({
  resolveAccessForUser: (...args: unknown[]) => resolveAccessForUserMock(...args),
  buildFolderAclContext: jest.fn(),
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { assertMeasureTilesValid, assertRecordListParametersDeclared, assertRecordListTilesVisible } from '../commands/shared'

const scope = { tenantId: 't1', organizationId: 'o1' }
const em = {} as EntityManager
const ctx = { auth: { sub: 'u1', tenantId: 't1', orgId: 'o1' }, container: {} } as unknown as CommandRuntimeContext

const dataset = {
  id: 'customers.entities',
  fields: [
    { key: 'id', kind: 'uuid' },
    { key: 'kind', kind: 'text' },
    { key: 'status', kind: 'text' },
  ],
}

const report = {
  id: 'r1',
  definitionJson: { type: 'grouped', fields: ['kind'], groupBy: ['kind'], measures: [{ field: 'id', aggregation: 'count', alias: 'n' }], filters: [], sort: [] },
}

function recordList(config: Record<string, unknown>) {
  return { tiles: [{ id: 'l', kind: 'record_list', x: 0, y: 0, w: 1, h: 1, recordList: { datasetId: 'customers.entities', filters: [], sort: [], limit: 10, ...config } }] }
}

function measureTile(kind: 'metric' | 'gauge', measure: string) {
  const config = kind === 'metric' ? { metric: { measure } } : { gauge: { measure, min: 0, max: 10 } }
  return { id: 'm', kind, reportId: 'r1', x: 0, y: 0, w: 1, h: 1, ...config }
}

async function caught(promise: Promise<unknown>): Promise<CrudHttpError> {
  try {
    await promise
  } catch (err) {
    return err as CrudHttpError
  }
  throw new Error('expected a rejection')
}

beforeEach(() => {
  loadScopedReportMock.mockReset().mockResolvedValue(report)
  loadDatasetMock.mockReset().mockResolvedValue(dataset)
  resolveAccessForUserMock.mockReset().mockResolvedValue({ userId: 'u1', tenantId: 't1', organizationId: 'o1', userFeatures: new Set(['reports.view']), roleIds: new Set() })
})

describe('dashboard save rejects tile configs that cannot run (DASH-07)', () => {
  it('rejects record-list columns, filters and sort fields the dataset does not declare', async () => {
    const column = await caught(assertRecordListTilesVisible(ctx, em, recordList({ columns: ['nope'] }), scope))
    expect(column).toBeInstanceOf(CrudHttpError)
    expect(column).toMatchObject({ status: 400, body: { code: 'tile_field_unknown', fields: ['nope'], tileId: 'l' } })
    const filter = await caught(assertRecordListTilesVisible(ctx, em, recordList({ columns: ['kind'], filters: [{ kind: 'group', op: 'and', children: [{ kind: 'literal', field: 'ghost', op: 'eq', value: 1 }] }] }), scope))
    expect(filter).toMatchObject({ status: 400, body: { fields: ['ghost'] } })
    const sort = await caught(assertRecordListTilesVisible(ctx, em, recordList({ columns: ['kind'], sort: [{ field: 'later', dir: 'asc' }] }), scope))
    expect(sort).toMatchObject({ status: 400, body: { fields: ['later'] } })
    await expect(assertRecordListTilesVisible(ctx, em, recordList({ columns: ['kind', 'status'], sort: [{ field: 'id', dir: 'asc' }] }), scope)).resolves.toBeUndefined()
  })

  it('rejects metric and gauge measures that are not part of the report', async () => {
    for (const kind of ['metric', 'gauge'] as const) {
      const err = await caught(assertMeasureTilesValid(em, { tiles: [measureTile(kind, 'nope')] }, scope))
      expect(err).toMatchObject({ status: 400, body: { code: 'tile_measure_not_found', tileIds: ['m'] } })
      await expect(assertMeasureTilesValid(em, { tiles: [measureTile(kind, 'n')] }, scope)).resolves.toBeUndefined()
    }
  })

  it('does not re-check unchanged measure tiles, so a later report edit never blocks unrelated saves', async () => {
    const layout = { tiles: [measureTile('metric', 'gone')] }
    await expect(assertMeasureTilesValid(em, layout, scope, layout)).resolves.toBeUndefined()
    expect(loadScopedReportMock).not.toHaveBeenCalled()
  })

  it('rejects record-list parameter filters on parameters the dashboard does not declare', () => {
    const layout = recordList({ columns: ['kind'], filters: [{ kind: 'parameter', field: 'kind', op: 'eq', parameter: 'k' }] })
    expect(() => assertRecordListParametersDeclared(layout, [])).toThrow(CrudHttpError)
    expect(() => assertRecordListParametersDeclared(layout, [{ key: 'k', kind: 'string' }])).not.toThrow()
  })
})
