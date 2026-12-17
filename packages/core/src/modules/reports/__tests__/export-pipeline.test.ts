jest.mock('../lib/execute', () => ({
  ...jest.requireActual('../lib/execute'),
  executeReport: jest.fn(),
}))
jest.mock('../lib/report-access', () => ({
  canRunReport: jest.fn(async () => true),
  canViewDashboard: jest.fn(async () => true),
  loadScopedReport: jest.fn(),
  loadScopedDashboard: jest.fn(),
}))
jest.mock('../lib/datasets-registry', () => ({ loadDataset: jest.fn(async () => ({ id: 'ds' })) }))
jest.mock('../lib/field-redact', () => {
  class FieldAclDeniedError extends Error {
    code = 'FIELD_ACL_DENIED'
    fields: string[] = []
  }
  return { FieldAclDeniedError, validateDefinitionAgainstAcl: jest.fn(), redactHiddenDetailFields: jest.fn((definition: unknown) => definition) }
})
jest.mock('../lib/export-storage', () => ({
  ...jest.requireActual('../lib/export-storage'),
  storeExportFile: jest.fn(),
  releaseExportFile: jest.fn(),
}))

import type { ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { executeReport, type ExecutionResult } from '../lib/execute'
import { buildReportRowsFile, ExportCancelledError, EXPORT_PAGE_SIZE, streamFlatListPages, type ExportRunInput } from '../lib/export-build'
import { canDownloadExecutionFile, isExecutionFileOwner } from '../lib/export-access'
import { canRunReport, loadScopedDashboard, loadScopedReport } from '../lib/report-access'
import { FieldAclDeniedError, validateDefinitionAgainstAcl } from '../lib/field-redact'
import { releaseExportFile, storeExportFile } from '../lib/export-storage'
import { buildEmailAttachments } from '../lib/email-attachments'
import { storeScheduleLinkFiles } from '../lib/schedule-files'
import { releaseExpiredExportFiles } from '../workers/reports-executions-prune'
import { createMemorySink, exportBodyBytes } from '../lib/export-writers'
import { readZip } from './support/zip'

const mockedExecute = executeReport as jest.MockedFunction<typeof executeReport>

const definition: ReportDefinition = { type: 'flat_list', fields: ['id', 'n'], filters: [], sort: [] }
const input = {
  queryEngine: {} as ExportRunInput['queryEngine'],
  dataset: { id: 'ds', fields: [] } as unknown as ExportRunInput['dataset'],
  definition,
  userFeatures: new Set(['reports.view']),
  tenantId: 't1',
  organizationId: 'o1',
} satisfies ExportRunInput

function pagesOf(total: number) {
  const all = Array.from({ length: total }, (_, index) => ({ id: `r${index}`, n: index }))
  mockedExecute.mockImplementation(async (_engine, args) => {
    const start = args.cursor ? Number(args.cursor) : 0
    const pageSize = args.pageSize ?? EXPORT_PAGE_SIZE
    const rows = all.slice(start, start + pageSize)
    const next = start + rows.length
    return {
      mode: 'sync',
      rows,
      total,
      meta: { duration_ms: 0, truncated: false, cap: pageSize, fields: ['id', 'n'], nextCursor: next < total ? String(next) : undefined },
    } as ExecutionResult
  })
}

beforeEach(() => jest.clearAllMocks())

describe('keyset export streaming', () => {
  it('reads every page with the cursor and reports progress per page', async () => {
    pagesOf(250)
    const seen: number[] = []
    const out = await streamFlatListPages(input, async (_page, readSoFar) => {
      seen.push(readSoFar)
    })
    expect(out).toEqual({ read: 250, total: 250, totalIsFloor: false })
    expect(seen).toEqual([100, 200, 250])
    expect(mockedExecute.mock.calls.map(([, args]) => args.cursor)).toEqual([undefined, '100', '200'])
  })

  it('stops at maxRows and on cancellation', async () => {
    pagesOf(250)
    const capped = await streamFlatListPages(input, async () => {}, { maxRows: 150 })
    expect(capped.read).toBe(150)
    let calls = 0
    await expect(
      streamFlatListPages(input, async () => {}, { isCancelled: () => ++calls > 1 }),
    ).rejects.toBeInstanceOf(ExportCancelledError)
  })

  it('forwards aggregateDeps and the timeout to every page (SQL-paged flat lists need them)', async () => {
    pagesOf(150)
    const aggregateDeps = { em: {}, container: { resolve: jest.fn() } } as unknown as NonNullable<ExportRunInput['aggregateDeps']>
    await streamFlatListPages({ ...input, aggregateDeps, timeoutMs: 600_000 }, async () => {})
    expect(mockedExecute).toHaveBeenCalledTimes(2)
    for (const [, args] of mockedExecute.mock.calls) {
      expect(args.aggregateDeps).toBe(aggregateDeps)
      expect(args.timeoutMs).toBe(600_000)
    }
  })

  it('builds an uncapped CSV across pages and an XLSX workbook', async () => {
    pagesOf(230)
    const progress: number[] = []
    const csv = await buildReportRowsFile(input, 'csv', { sink: createMemorySink(), onProgress: (processed) => { progress.push(processed) } })
    expect(csv.rowCount).toBe(230)
    expect((await exportBodyBytes(csv.body)).toString('utf8').trim().split(/\r?\n/)).toHaveLength(231)
    expect(progress).toContain(230)
    const xlsx = await buildReportRowsFile(input, 'xlsx', { sheetName: 'Rows', maxRowsPerSheet: 100 })
    expect(Object.keys(readZip(await exportBodyBytes(xlsx.body))).filter((name) => name.startsWith('xl/worksheets/'))).toHaveLength(3)
  })
})

describe('export file access', () => {
  const access = { userId: 'u1', tenantId: 't1', organizationId: 'o1', userFeatures: new Set(['reports.view', 'reports.export']) } as never
  const em = {} as never

  it('owners are the requester, or the recipients of the scheduled run that stored the file', () => {
    expect(isExecutionFileOwner({ requestedByUserId: 'u1', scheduleId: null, resultMetaJson: null }, 'u1')).toBe(true)
    expect(isExecutionFileOwner({ requestedByUserId: 'owner', scheduleId: null, resultMetaJson: { recipientUserIds: ['u1'] } }, 'u1')).toBe(false)
    expect(isExecutionFileOwner({ requestedByUserId: 'owner', scheduleId: 's1', resultMetaJson: { recipientUserIds: ['u1'] } }, 'u1')).toBe(true)
  })

  it('re-checks folder and field ACL live for report files', async () => {
    ;(loadScopedReport as jest.Mock).mockResolvedValue({ id: 'r1', datasetId: 'ds', definitionJson: definition })
    const execution = { requestedByUserId: 'u1', scheduleId: null, resultMetaJson: { definition }, reportId: 'r1', dashboardId: null }
    expect(await canDownloadExecutionFile(em, execution, access)).toBe(true)
    ;(canRunReport as jest.Mock).mockResolvedValueOnce(false)
    expect(await canDownloadExecutionFile(em, execution, access)).toBe(false)
    ;(validateDefinitionAgainstAcl as jest.Mock).mockImplementationOnce(() => {
      throw new FieldAclDeniedError('denied' as never)
    })
    expect(await canDownloadExecutionFile(em, execution, access)).toBe(false)
  })

  it('checks the dashboard and every rendered tile report for dashboard files', async () => {
    ;(loadScopedDashboard as jest.Mock).mockResolvedValue({ id: 'd1' })
    ;(loadScopedReport as jest.Mock).mockImplementation(async (_em, id: string) => (id === 'gone' ? null : { id, datasetId: 'ds', definitionJson: definition }))
    const base = { requestedByUserId: 'u1', scheduleId: null, reportId: null, dashboardId: 'd1' }
    expect(await canDownloadExecutionFile(em, { ...base, resultMetaJson: { renderedReportIds: ['r1', 'r2'] } }, access)).toBe(true)
    expect(await canDownloadExecutionFile(em, { ...base, resultMetaJson: { renderedReportIds: ['r1', 'gone'] } }, access)).toBe(false)
    expect(await canDownloadExecutionFile(em, { ...base, requestedByUserId: 'other', resultMetaJson: {} }, access)).toBe(false)
  })
})

function fakeEm() {
  const created: Array<Record<string, unknown>> = []
  let seq = 0
  return {
    created,
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => {
      const row = { id: `00000000-0000-4000-8000-00000000000${++seq}`, ...data }
      created.push(row)
      return row
    }),
    persist: jest.fn(),
    flush: jest.fn(async () => {}),
    find: jest.fn(),
  }
}

describe('scheduled delivery link fallback', () => {
  it('reports the base64 size and keeps the omitted artifacts for links', () => {
    const big = { body: Buffer.alloc(900), contentType: 'application/pdf', fileExtension: 'pdf' }
    const small = { body: 'a,b\n', contentType: 'text/csv', fileExtension: 'csv' }
    const built = buildEmailAttachments('Q1 Sales', [small, big], 1000)
    expect(built.attachments.map((entry) => entry.filename)).toEqual(['Q1_Sales.csv'])
    expect(built.omitted).toEqual(['pdf'])
    expect(built.omittedArtifacts).toEqual([big])
    expect(built.baseName).toBe('Q1_Sales')
  })

  it('stores each omitted file on an execution owned by the recipient group and links to the download route', async () => {
    const em = fakeEm()
    ;(storeExportFile as jest.Mock).mockResolvedValueOnce({ attachmentId: 'a1', fileSize: 900 }).mockRejectedValueOnce(new Error('export_file_too_large'))
    const links = await storeScheduleLinkFiles({
      container: { resolve: jest.fn() as never },
      em: em as never,
      baseUrl: 'https://app.example.com',
      baseName: 'Q1_Sales',
      artifacts: [
        { body: Buffer.alloc(900), contentType: 'application/pdf', fileExtension: 'pdf' },
        { body: 'x', contentType: 'text/csv', fileExtension: 'csv' },
      ],
      scope: { tenantId: 't1', organizationId: 'o1' },
      reportId: 'r1',
      scheduleId: 's1',
      ownerUserId: 'owner',
      recipientUserIds: ['u1', 'u2'],
      definition,
      paramsHash: 'h',
      rowCount: 5,
    })
    expect(links).toEqual([{ label: 'Q1_Sales.pdf', url: `https://app.example.com/api/reports/executions/${em.created[0].id}/download` }])
    expect(em.created[0]).toMatchObject({
      status: 'completed',
      scheduleId: 's1',
      format: 'pdf',
      resultAttachmentId: 'a1',
      resultMetaJson: { recipientUserIds: ['u1', 'u2'] },
    })
    expect(em.created[1]).toMatchObject({ status: 'failed', format: 'csv' })
    expect(isExecutionFileOwner(em.created[0] as never, 'u2')).toBe(true)
  })

  it('stores nothing without recipients that can sign in', async () => {
    const em = fakeEm()
    const links = await storeScheduleLinkFiles({
      container: { resolve: jest.fn() as never },
      em: em as never,
      baseUrl: 'https://app.example.com',
      baseName: 'x',
      artifacts: [{ body: 'x', contentType: 'text/csv', fileExtension: 'csv' }],
      scope: { tenantId: 't1', organizationId: 'o1' },
      reportId: 'r1',
      scheduleId: 's1',
      ownerUserId: 'owner',
      recipientUserIds: [],
      definition,
      paramsHash: 'h',
      rowCount: 1,
    })
    expect(links).toEqual([])
    expect(em.create).not.toHaveBeenCalled()
  })
})

describe('retention prune', () => {
  it('releases expired files and keeps executions whose file could not be released', async () => {
    const em = fakeEm()
    em.find.mockResolvedValue([
      { id: 'e1', tenantId: 't1', organizationId: 'o1', resultAttachmentId: 'a1' },
      { id: 'e2', tenantId: 't1', organizationId: 'o1', resultAttachmentId: 'a2' },
      { id: 'e3', tenantId: 't1', organizationId: 'o1', resultAttachmentId: 'a3' },
    ])
    ;(releaseExportFile as jest.Mock)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('storage down'))
    const out = await releaseExpiredExportFiles(em as never, { resolve: jest.fn() as never }, new Date(), { tenantId: 't1' })
    expect(out).toEqual({ releasedExecutionIds: ['e1'], failed: 2 })
    expect(em.find.mock.calls[0][1]).toMatchObject({ tenantId: 't1', resultAttachmentId: { $ne: null } })
  })
})
