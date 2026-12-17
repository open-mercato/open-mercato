/**
 * SEC-07: a dashboard PDF tile over a report the viewer cannot run must not print the
 * report's name (the tile run API answers only `forbidden`).
 */
jest.mock('@open-mercato/shared/lib/email/send', () => ({ sendEmail: jest.fn() }))
jest.mock('../lib/report-access', () => ({
  ...jest.requireActual('../lib/report-access'),
  loadScopedReport: jest.fn(),
  canRunReport: jest.fn(),
}))
jest.mock('../lib/datasets-registry', () => ({
  ...jest.requireActual('../lib/datasets-registry'),
  loadDataset: jest.fn(),
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import { resolvePdfReportTile } from '../lib/export-job'
import { canRunReport, loadScopedReport } from '../lib/report-access'
import { loadDataset } from '../lib/datasets-registry'
import type { ReportsAccess } from '../lib/access'

const em = {} as EntityManager
const access = { tenantId: 't1', organizationId: 'o1', userId: 'u1', userFeatures: new Set<string>() } as unknown as ReportsAccess
const translate = (_key: string, fallback?: string) => fallback ?? _key
const report = { id: 'r1', name: 'qa-sec-private-list', datasetId: 'customers.entities' }

describe('dashboard PDF report tile heading', () => {
  beforeEach(() => {
    jest.mocked(loadScopedReport).mockResolvedValue(report as never)
    jest.mocked(loadDataset).mockResolvedValue({ id: 'customers.entities' } as never)
  })

  it('does not print the report name when the viewer cannot run the report', async () => {
    jest.mocked(canRunReport).mockResolvedValue(false)
    const out = await resolvePdfReportTile(em, { reportId: 'r1' }, access, translate)
    expect(out).toEqual({ error: 'forbidden', title: 'Report' })
  })

  it('keeps the tile title for a forbidden tile', async () => {
    jest.mocked(canRunReport).mockResolvedValue(false)
    const out = await resolvePdfReportTile(em, { reportId: 'r1', title: 'Pipeline' }, access, translate)
    expect(out).toEqual({ error: 'forbidden', title: 'Pipeline' })
  })

  it('does not print the report name when the dataset is not visible', async () => {
    jest.mocked(canRunReport).mockResolvedValue(true)
    jest.mocked(loadDataset).mockResolvedValue(null as never)
    const out = await resolvePdfReportTile(em, { reportId: 'r1' }, access, translate)
    expect(out).toEqual({ error: 'forbidden', title: 'Report' })
  })

  it('uses the report name once the viewer may run it', async () => {
    jest.mocked(canRunReport).mockResolvedValue(true)
    const out = await resolvePdfReportTile(em, { reportId: 'r1' }, access, translate)
    expect(out).toMatchObject({ title: 'qa-sec-private-list' })
  })
})
