/** @jest-environment node */
import { NextRequest } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import {
  DATA_EXPORT_ACTION_LABEL_FALLBACK,
  DATA_EXPORT_COMMAND_ID,
} from '@open-mercato/shared/lib/crud/export-audit'
import {
  registerTelemetryRuntime,
  resetTelemetryRuntime,
  type TelemetryRuntime,
} from '@open-mercato/shared/lib/telemetry/runtime'
import { ExportServiceError } from '../../services/export-service'
import { GET as exportSubmission } from '../submissions/[submissionId]/export/route'
import { GET as exportSubject } from '../subjects/[subjectType]/[subjectId]/export/route'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const API_KEY_ID = '44444444-4444-4444-8444-444444444444'
const SUBMISSION_ID = 'bc24adf9-c445-4f07-8c4f-079bab6b3950'
const SUBMISSION_ID_2 = 'ce35bef0-d556-4a18-9d50-18acbc7c4a61'
const SUBJECT_ID = '5d8f0c2a-7a4b-4f1e-9a53-2c1d9e8b7a60'

const mockExportSubmission = jest.fn()
const mockExportSubject = jest.fn()
const mockFormsAuditorLog = jest.fn(async () => {})
const mockActionLogService = { log: jest.fn(async () => ({ id: 'audit-1' })) }
let actionLogRegistered = true

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    hasRegistration: (name: string) => {
      if (name === 'actionLogService') return actionLogRegistered
      return name === 'formsExportService' || name === 'formsAccessAuditLogger' || name === 'em'
    },
    resolve: (name: string) => {
      if (name === 'formsExportService') {
        return {
          exportSubmission: mockExportSubmission,
          exportSubject: mockExportSubject,
        }
      }
      if (name === 'formsAccessAuditLogger') return { log: mockFormsAuditorLog }
      if (name === 'em') return {}
      if (name === 'actionLogService') {
        if (!actionLogRegistered) throw new Error('AwilixResolutionError: Could not resolve actionLogService')
        return mockActionLogService
      }
      return undefined
    },
  })),
}))

function makeTelemetryRuntime(reportError: jest.Mock): TelemetryRuntime {
  return {
    canUseGlobalTracePropagation: () => false,
    captureTraceContext: () => ({}),
    continueTrace: (_carrier, _name, fn) => fn(),
    recordHttpDuration: () => {},
    reportError,
    shutdown: async () => {},
  }
}

describe('forms export routes — value-free export audit evidence (Phase 4)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    actionLogRegistered = true
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_ID,
    })
    mockActionLogService.log.mockResolvedValue({ id: 'audit-1' })
    mockExportSubmission.mockResolvedValue({
      document: {
        submissions: [{
          id: SUBMISSION_ID,
          answers: { full_name: 'Jane Doe', email: 'jane.doe@example.test' },
        }],
      },
      submissionIds: [SUBMISSION_ID],
    })
    mockExportSubject.mockResolvedValue({
      document: {
        subjectId: SUBJECT_ID,
        submissions: [
          { id: SUBMISSION_ID, answers: { full_name: 'Jane Doe', email: 'jane.doe@example.test' } },
          { id: SUBMISSION_ID_2, answers: { notes: 'Confidential health note' } },
        ],
      },
      submissionIds: [SUBMISSION_ID, SUBMISSION_ID_2],
    })
  })

  afterEach(() => {
    resetTelemetryRuntime()
  })

  it('records one value-free data.export entry for single-submission export without PII or ids', async () => {
    const res = await exportSubmission(
      new NextRequest('https://app.example.test/api/forms/submissions/export?locale=en'),
      { params: { submissionId: SUBMISSION_ID } },
    )

    expect(res.status).toBe(200)
    expect(await res.text()).toContain('jane.doe@example.test')
    expect(mockActionLogService.log).toHaveBeenCalledTimes(1)

    const entry = mockActionLogService.log.mock.calls[0][0]
    expect(entry).toEqual({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      actorUserId: USER_ID,
      commandId: DATA_EXPORT_COMMAND_ID,
      actionLabel: DATA_EXPORT_ACTION_LABEL_FALLBACK,
      resourceKind: 'forms:form_submission',
      context: {
        format: 'json',
        scope: 'full',
        rowCount: 1,
        filtered: true,
      },
    })
    const serialized = JSON.stringify(entry)
    expect(serialized).not.toContain('Jane Doe')
    expect(serialized).not.toContain('jane.doe@example.test')
    expect(serialized).not.toContain(SUBMISSION_ID)
    expect(serialized).not.toContain('forms-submission-')
    expect(entry).not.toHaveProperty('resourceId')
  })

  it('records one value-free data.export entry for per-subject export across multiple submissions', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: `api_key:${API_KEY_ID}`,
      isApiKey: true,
      keyId: API_KEY_ID,
      tenantId: TENANT_ID,
      orgId: ORG_ID,
    })

    const res = await exportSubject(
      new NextRequest('https://app.example.test/api/forms/subjects/customer/export'),
      { params: { subjectType: 'customer:person', subjectId: SUBJECT_ID } },
    )

    expect(res.status).toBe(200)
    expect(await res.text()).toContain('Confidential health note')
    expect(mockFormsAuditorLog).toHaveBeenCalledTimes(2)
    expect(mockActionLogService.log).toHaveBeenCalledTimes(1)

    const entry = mockActionLogService.log.mock.calls[0][0]
    expect(entry).toEqual({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      actorUserId: `api_key:${API_KEY_ID}`,
      commandId: DATA_EXPORT_COMMAND_ID,
      actionLabel: DATA_EXPORT_ACTION_LABEL_FALLBACK,
      resourceKind: 'forms:form_submission',
      context: {
        format: 'json',
        scope: 'full',
        rowCount: 2,
        filtered: true,
      },
    })
    const serialized = JSON.stringify(entry)
    expect(serialized).not.toContain('Jane Doe')
    expect(serialized).not.toContain('jane.doe@example.test')
    expect(serialized).not.toContain('Confidential health note')
    expect(serialized).not.toContain(SUBJECT_ID)
    expect(serialized).not.toContain(SUBMISSION_ID)
    expect(serialized).not.toContain('customer:person')
    expect(entry).not.toHaveProperty('resourceId')
  })

  it.each([
    [
      'submission export',
      () => exportSubmission(
        new NextRequest('https://app.example.test/api/forms/submissions/export'),
        { params: { submissionId: SUBMISSION_ID } },
      ),
    ],
    [
      'subject export',
      () => exportSubject(
        new NextRequest('https://app.example.test/api/forms/subjects/customer/export'),
        { params: { subjectType: 'customer', subjectId: SUBJECT_ID } },
      ),
    ],
  ])('returns 200 without logging or reportError when actionLogService is not registered (%s)', async (_label, run) => {
    actionLogRegistered = false
    const reportError = jest.fn()
    registerTelemetryRuntime(makeTelemetryRuntime(reportError))

    const res = await run()

    expect(res.status).toBe(200)
    expect(mockActionLogService.log).not.toHaveBeenCalled()
    expect(reportError).not.toHaveBeenCalled()
  })

  it.each([
    [
      'submission export',
      () => exportSubmission(
        new NextRequest('https://app.example.test/api/forms/submissions/export'),
        { params: { submissionId: SUBMISSION_ID } },
      ),
    ],
    [
      'subject export',
      () => exportSubject(
        new NextRequest('https://app.example.test/api/forms/subjects/customer/export'),
        { params: { subjectType: 'customer', subjectId: SUBJECT_ID } },
      ),
    ],
  ])('preserves the 200 response and calls reportError when actionLogService.log rejects (%s)', async (_label, run) => {
    const reportError = jest.fn()
    registerTelemetryRuntime(makeTelemetryRuntime(reportError))
    const failure = new Error('action_logs unavailable')
    mockActionLogService.log.mockRejectedValueOnce(failure)

    const res = await run()

    expect(res.status).toBe(200)
    expect(await res.text()).toContain('jane.doe@example.test')
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledWith(failure, expect.objectContaining({
      module: 'shared',
      code: 'shared.data_export_audit_log_failed',
    }))
  })

  it('does not write an export entry when submission export returns 404 or subject export fails validation', async () => {
    mockExportSubmission.mockRejectedValueOnce(new ExportServiceError('NOT_FOUND', 'Missing submission'))
    const missingRes = await exportSubmission(
      new NextRequest('https://app.example.test/api/forms/submissions/export'),
      { params: { submissionId: SUBMISSION_ID } },
    )
    expect(missingRes.status).toBe(404)

    const invalidSubjectRes = await exportSubject(
      new NextRequest('https://app.example.test/api/forms/subjects/customer/export'),
      { params: { subjectType: 'customer', subjectId: 'not-a-uuid' } },
    )
    expect(invalidSubjectRes.status).toBe(422)
    expect(mockActionLogService.log).not.toHaveBeenCalled()
  })
})
