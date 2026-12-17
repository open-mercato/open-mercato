/**
 * PERF-07: the legacy `GET /export` read up to the in-memory cap in the request (155 s
 * for a 1M-row report, then a truncated file). It now follows the POST contract: one
 * page at most in the request, larger CSV / XLSX / JSON results export in the background.
 */
const executeReportMock = jest.fn()
const dispatchExportMock = jest.fn()

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  detectLocale: jest.fn(async () => 'en'),
  loadDictionary: jest.fn(async () => ({})),
}))
jest.mock('../lib/access', () => ({
  resolveReportsRequestAccess: jest.fn(async () => ({
    ok: true,
    auth: {},
    container: { resolve: () => ({}) },
    em: {},
    access: { tenantId: 'tenant_1', organizationId: 'org_1', userId: 'user_1', userFeatures: new Set(['*']) },
  })),
}))
jest.mock('../lib/report-access', () => ({
  canRunReport: jest.fn(async () => true),
  loadScopedReport: jest.fn(async () => ({
    id: REPORT_ID,
    name: 'Orders',
    datasetId: 'sales.orders',
    definitionJson: { type: 'flat_list', fields: ['id'], filters: [], sort: [] },
    parametersJson: null,
  })),
  markArtifactExecuted: jest.fn(async () => undefined),
}))
jest.mock('../lib/datasets-registry', () => ({
  loadDataset: jest.fn(async () => ({ id: 'sales.orders', fields: [{ key: 'id', labelKey: 'id', kind: 'id' }] })),
}))
jest.mock('../lib/field-redact', () => ({
  ...jest.requireActual('../lib/field-redact'),
  validateDefinitionAgainstAcl: jest.fn(),
}))
jest.mock('../lib/execute', () => ({ executeReport: (...args: unknown[]) => executeReportMock(...args) }))
jest.mock('../lib/export-dispatch', () => ({
  SYNC_EXPORT_MAX_BYTES: 1_000_000,
  dispatchExport: (...args: unknown[]) => dispatchExportMock(...args),
}))

const REPORT_ID = '0b5e8f0e-1d1c-4f7a-9f55-0d7f2f0c8b11'

import { GET } from '../api/reports/[id]/export/route'

const page = (nextCursor?: string) => ({
  mode: 'sync',
  rows: [{ id: 'a' }],
  total: nextCursor ? 1_000_000 : 1,
  meta: { duration_ms: 1, truncated: false, cap: 100, pageSize: 100, columns: [{ key: 'id', kind: 'id', labelKey: 'id' }], ...(nextCursor ? { nextCursor } : {}) },
})
const get = (query: string, id = REPORT_ID) =>
  GET(new Request(`http://localhost/api/reports/reports/${id}/export?${query}`), { params: { id } })

beforeEach(() => {
  executeReportMock.mockReset()
  dispatchExportMock.mockReset()
  dispatchExportMock.mockResolvedValue({ executionId: 'exec_1', progressJobId: 'job_1' })
})

test('a large CSV export answers 202 and runs in the background, reading one page in the request', async () => {
  executeReportMock.mockResolvedValue(page('next'))
  const res = await get('format=csv&region=EU')
  expect(res.status).toBe(202)
  expect(await res.json()).toEqual({ mode: 'async', format: 'csv', executionId: 'exec_1', progressJobId: 'job_1' })
  expect(executeReportMock).toHaveBeenCalledTimes(1)
  expect(executeReportMock.mock.calls[0][1]).toMatchObject({ pageSize: 100, readAllPages: false, params: { region: 'EU' } })
  expect(dispatchExportMock.mock.calls[0][0]).toMatchObject({ format: 'csv', params: { region: 'EU' } })
})

test('a small CSV export is served at once', async () => {
  executeReportMock.mockResolvedValue(page())
  const res = await get('format=csv')
  expect(res.status).toBe(200)
  expect(res.headers.get('x-om-report-mode')).toBe('sync')
  expect(dispatchExportMock).not.toHaveBeenCalled()
})

test('a large XML export answers 400 instead of reading the whole report', async () => {
  executeReportMock.mockResolvedValue(page('next'))
  const res = await get('format=xml')
  expect(res.status).toBe(400)
  expect(((await res.json()) as { error: { code: string } }).error.code).toBe('REPORT_EXPORT_TOO_LARGE')
  expect(dispatchExportMock).not.toHaveBeenCalled()
})

test('a non-uuid report id answers 404', async () => {
  const res = await get('format=csv', 'not-a-uuid')
  expect(res.status).toBe(404)
  expect(executeReportMock).not.toHaveBeenCalled()
})
