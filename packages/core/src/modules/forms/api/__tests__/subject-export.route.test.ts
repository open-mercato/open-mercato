import { NextRequest } from 'next/server'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { GET } from '../subjects/[subjectType]/[subjectId]/export/route'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: 'staff', tenantId: 'tenant', orgId: 'org' })),
}))

const mockExportSubject = jest.fn(async () => ({ document: {}, submissionIds: [] }))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (name: string) => {
      if (name === 'formsExportService') return { exportSubject: mockExportSubject }
      if (name === 'formsAccessAuditLogger') return { log: jest.fn() }
      if (name === 'em') return {}
      throw new Error(`Unexpected dependency: ${name}`)
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  getTelemetryRuntime: jest.fn(),
}))

it('emits a safe filename for a subject type containing filename punctuation', async () => {
  const subjectId = 'bc24adf9-c445-4f07-8c4f-079bab6b3950'
  const response = await GET(new NextRequest('https://app.example.test/export'), {
    params: { subjectId, subjectType: 'customer:person' },
  })

  expect(response.status).toBe(200)
  expect(response.headers.get('content-disposition')).toBe(
    `attachment; filename="forms-export-customer_person-${subjectId}.json"; filename*=UTF-8''forms-export-customer_person-${subjectId}.json`,
  )
})

it('keeps the export error envelope and reports a synthetic export failure', async () => {
  const error = new Error('Synthetic export diagnostic')
  const reportError = jest.fn()
  jest.mocked(getTelemetryRuntime).mockReturnValueOnce({ reportError } as ReturnType<typeof getTelemetryRuntime>)
  mockExportSubject.mockRejectedValueOnce(error)
  const request = new NextRequest('https://app.example.test/export', {
    headers: { 'x-request-id': 'invalid request id' },
  })

  const response = await GET(request, {
    params: { subjectId: 'bc24adf9-c445-4f07-8c4f-079bab6b3950', subjectType: 'customer:person' },
  })
  const requestId = response.headers.get('x-request-id')

  expect(response.status).toBe(500)
  expect(requestId).toMatch(/^[a-f0-9-]{36}$/)
  expect(await response.json()).toEqual({
    error: 'forms.errors.internal',
    message: 'Internal server error',
    requestId,
  })
  expect(reportError).toHaveBeenCalledTimes(1)
  expect(reportError).toHaveBeenCalledWith(error, {
    module: 'forms',
    code: 'forms.subject_export_failed',
    attributes: { requestId },
  })
})
