jest.mock('@open-mercato/shared/lib/email/send', () => ({ sendEmail: jest.fn() }))

import { buildPreviewTable } from '../workers/reports-schedule-execute'
import { exportErrorCode, resolveExportLocale } from '../lib/export-job'
import { ExportStorageError } from '../lib/export-storage'
import { ReportPdfError } from '../lib/pdf/render'
import { SCHEDULE_FORMATS } from '../data/validators'
import type { ExecutionResult } from '../lib/execute'

describe('scheduled PDF delivery', () => {
  it('offers PDF as a schedule format', () => {
    expect(SCHEDULE_FORMATS).toContain('pdf')
  })

  it('previews rows under translated column labels', () => {
    const result: ExecutionResult = {
      mode: 'sync',
      rows: [{ status: 'open', order_count: 3 }],
      total: 1,
      meta: {
        duration_ms: 0,
        truncated: false,
        cap: 1,
        fields: ['status', 'order_count'],
        columns: [{ key: 'status', kind: 'string', labelKey: 'x.status' }] as never,
      },
    }
    const table = buildPreviewTable(result, 'en', 'UTC', (key, fallback) => (key === 'x.status' ? 'Status' : fallback))
    expect(table.headers).toEqual(['Status', 'Order Count'])
    expect(table.rows).toHaveLength(1)
  })

  it('maps export failures to stable codes and request locales to supported ones', () => {
    expect(exportErrorCode(new ExportStorageError('export_file_too_large'))).toBe('export_file_too_large')
    expect(exportErrorCode(new ReportPdfError('pdf_timeout'))).toBe('pdf_timeout')
    expect(exportErrorCode(new Error('x'))).toBe('export_failed')
    expect(resolveExportLocale('pl')).toBe('pl')
    expect(resolveExportLocale('xx')).toBe(resolveExportLocale(undefined))
  })
})
