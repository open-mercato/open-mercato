const mockEmitDataExitEvent = jest.fn(async () => undefined)
const mockFindOneWithDecryption = jest.fn()
const mockBuildSubjectPrivacyRegistry = jest.fn(() => ({ classes: [] }))
const mockBuildErasurePlanItems = jest.fn(() => [])
const mockEnsureRunItems = jest.fn(async () => undefined)
const mockRecordSubjectErasureDsrAction = jest.fn(async () => undefined)
const mockExecuteSubjectErasure = jest.fn()
const mockFinalizeErasureRun = jest.fn()

jest.mock('../events', () => {
  const actual = jest.requireActual<typeof import('../events')>('../events')
  return {
    ...actual,
    emitDataExitEvent: (...args: unknown[]) => mockEmitDataExitEvent(...(args as [])),
  }
})

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...(args as [])),
}))

jest.mock('../lib/subjectRegistry', () => ({
  buildSubjectPrivacyRegistry: (...args: unknown[]) => mockBuildSubjectPrivacyRegistry(...(args as [])),
  resolvePrivacyHandler: jest.fn(),
}))

jest.mock('../lib/subjectErasureExecutor', () => ({
  buildErasurePlanItems: (...args: unknown[]) => mockBuildErasurePlanItems(...(args as [])),
  executeSubjectErasure: (...args: unknown[]) => mockExecuteSubjectErasure(...(args as [])),
}))

jest.mock('../lib/runStore', () => ({
  ...jest.requireActual<typeof import('../lib/runStore')>('../lib/runStore'),
  ensureRunItems: (...args: unknown[]) => mockEnsureRunItems(...(args as [])),
  finalizeErasureRun: (...args: unknown[]) => mockFinalizeErasureRun(...(args as [])),
}))

jest.mock('../lib/subjectAudit', () => ({
  recordSubjectErasureDsrAction: (...args: unknown[]) => mockRecordSubjectErasureDsrAction(...(args as [])),
}))

import { projectClientEventPayload } from '@open-mercato/events/client-event-payload'
import { getDeclaredEvent } from '@open-mercato/shared/modules/events'
import type { DataExitRun } from '../data/entities'
import { eventsConfig } from '../events'
import { createDbRunPorts } from '../lib/runService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const RUN_ID = '33333333-3333-4333-8333-333333333333'
const SUBJECT_ID = '44444444-4444-4444-8444-444444444444'
const CERT_HASH = 'a'.repeat(64)

const FORBIDDEN_CLIENT_FIELDS = [
  'subjects',
  'certificateSha256',
  'certificateHash',
  'mode',
  'policy',
  'incompleteClasses',
  'requestedByUserId',
  'identifiers',
  'subjectRequest',
]

describe('data_exit client event payload projection', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('declares a safe clientPayloadFields allowlist on every clientBroadcast event', () => {
    const broadcastEvents = eventsConfig.events.filter((event) => event.clientBroadcast === true)
    expect(broadcastEvents.length).toBeGreaterThanOrEqual(8)

    for (const event of broadcastEvents) {
      expect(Array.isArray(event.clientPayloadFields)).toBe(true)
      expect(event.clientPayloadFields?.length).toBeGreaterThan(0)
      expect(event.clientPayloadFields).toContain('runId')

      for (const forbidden of FORBIDDEN_CLIENT_FIELDS) {
        expect(event.clientPayloadFields).not.toContain(forbidden)
      }

      const registered = getDeclaredEvent(event.id)
      expect(registered?.clientBroadcast).toBe(true)
      expect(registered?.clientPayloadFields).toEqual(event.clientPayloadFields)
    }
  })

  it('projects data_exit.subject_erasure.completed without subject ids, certificate hash, mode, or policy', () => {
    const definition = getDeclaredEvent('data_exit.subject_erasure.completed')
    expect(definition?.clientPayloadFields).toBeDefined()

    const serverPayload: Record<string, unknown> = {
      runId: RUN_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      status: 'completed',
      mode: 'anonymize',
      policy: 'strict',
      subjects: [{ kind: 'auth:user', id: SUBJECT_ID }],
      deleted: 1,
      anonymized: 3,
      retained: 2,
      certificateSha256: CERT_HASH,
    }

    const projected = projectClientEventPayload(serverPayload, definition!.clientPayloadFields!)

    expect(projected).toEqual({
      runId: RUN_ID,
      status: 'completed',
      deleted: 1,
      anonymized: 3,
      retained: 2,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    expect(projected).not.toHaveProperty('subjects')
    expect(projected).not.toHaveProperty('certificateSha256')
    expect(projected).not.toHaveProperty('mode')
    expect(projected).not.toHaveProperty('policy')
    expect(JSON.stringify(projected)).not.toContain(SUBJECT_ID)
    expect(JSON.stringify(projected)).not.toContain(CERT_HASH)
    // Server payload remains intact for server-side subscribers.
    expect(serverPayload.subjects).toEqual([{ kind: 'auth:user', id: SUBJECT_ID }])
    expect(serverPayload.certificateSha256).toBe(CERT_HASH)
  })

  it('projects data_exit.subject_erasure.requested and incomplete to safe run metadata and counts only', () => {
    const requestedDef = getDeclaredEvent('data_exit.subject_erasure.requested')
    expect(requestedDef?.clientPayloadFields).toBeDefined()

    const requestedProjected = projectClientEventPayload(
      {
        runId: RUN_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        mode: 'hard_delete',
        policy: 'fallback_anonymize',
        subjectCount: 2,
        requiresApproval: true,
        subjects: [{ kind: 'auth:user', id: SUBJECT_ID }],
        certificateSha256: CERT_HASH,
      },
      requestedDef!.clientPayloadFields!,
    )

    expect(requestedProjected).toEqual({
      runId: RUN_ID,
      subjectCount: 2,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    expect(JSON.stringify(requestedProjected)).not.toContain(SUBJECT_ID)
    expect(JSON.stringify(requestedProjected)).not.toContain(CERT_HASH)

    const incompleteDef = getDeclaredEvent('data_exit.subject_erasure.incomplete')
    expect(incompleteDef?.clientPayloadFields).toBeDefined()

    const incompleteProjected = projectClientEventPayload(
      {
        runId: RUN_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        status: 'incomplete',
        mode: 'anonymize',
        deleted: 0,
        anonymized: 1,
        retained: 0,
        incompleteCount: 1,
        incompleteClasses: ['customers.people'],
        subjects: [{ kind: 'auth:user', id: SUBJECT_ID }],
      },
      incompleteDef!.clientPayloadFields!,
    )

    expect(incompleteProjected).toEqual({
      runId: RUN_ID,
      status: 'incomplete',
      deleted: 0,
      anonymized: 1,
      retained: 0,
      incompleteCount: 1,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    expect(incompleteProjected).not.toHaveProperty('incompleteClasses')
    expect(incompleteProjected).not.toHaveProperty('mode')
    expect(incompleteProjected).not.toHaveProperty('subjects')
  })

  it.each([
    'data_exit.run.queued',
    'data_exit.run.started',
    'data_exit.run.completed',
    'data_exit.run.failed',
    'data_exit.run.cancelled',
  ] as const)('projects %s without leaking requestedByUserId', (eventId) => {
    const definition = getDeclaredEvent(eventId)
    expect(definition?.clientPayloadFields).toBeDefined()

    const projected = projectClientEventPayload(
      {
        runId: RUN_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        status: 'completed',
        requestedByUserId: SUBJECT_ID,
        errorCode: 'storage_unavailable',
        resumed: false,
        totals: { records: 4, files: 1, bytes: 512, parts: 1 },
      },
      definition!.clientPayloadFields!,
    )

    expect(projected.runId).toBe(RUN_ID)
    expect(projected.status).toBe('completed')
    expect(projected).not.toHaveProperty('requestedByUserId')
    expect(projected).not.toHaveProperty('errorCode')
    expect(JSON.stringify(projected)).not.toContain(SUBJECT_ID)
  })

  it('emits full server payloads from executeErasure while browser projection keeps only safe fields', async () => {
    const fakeEm = {
      fork: () => ({
        find: jest.fn(async () => []),
      }),
    }
    const fakeContainer = {
      resolve: (key: string) => {
        if (key === 'em') return fakeEm
        return undefined
      },
    } as never

    const run = {
      id: RUN_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      kind: 'subject_anonymize',
      erasurePolicy: 'strict',
      requestedByUserId: '55555555-5555-4555-8555-555555555555',
      subjectRequest: {
        subjects: [{ kind: 'auth:user', id: SUBJECT_ID }],
        identifiers: [{ kind: 'email', value: 'person@example.com' }],
      },
    } as unknown as DataExitRun

    mockFindOneWithDecryption.mockResolvedValue(run)

    const ports = createDbRunPorts(fakeContainer, {
      maxParallelRuns: 1,
      batchDelayMs: 0,
    } as never)

    // 1. Completed erasure
    mockExecuteSubjectErasure.mockResolvedValueOnce({
      status: 'completed',
      items: [],
      checkpoint: { filesToDelete: [] },
      scrubbedSubjectRequest: null,
      report: {
        subjects: [{ kind: 'auth:user', id: SUBJECT_ID }],
        certificateSha256: CERT_HASH,
      },
      reportExpiresAt: new Date('2027-01-01T00:00:00.000Z'),
      errorCode: null,
      totals: { deleted: 1, anonymized: 2, retained: 0 },
      blockers: [],
    })
    mockFinalizeErasureRun.mockResolvedValueOnce({ status: 'completed', errorCode: null })

    await ports.executeErasure!(run, {
      leaseId: 'lease-1',
      now: () => new Date('2026-12-27T00:00:00.000Z'),
      onProgress: jest.fn(async () => undefined),
    })

    expect(mockEmitDataExitEvent).toHaveBeenCalledTimes(1)
    const [completedEventId, completedPayload, completedOptions] = mockEmitDataExitEvent.mock.calls[0] as unknown as [
      string,
      Record<string, unknown>,
      Record<string, unknown>,
    ]
    expect(completedEventId).toBe('data_exit.subject_erasure.completed')
    expect(completedOptions).toEqual({ persistent: true, tenantId: TENANT_ID, organizationId: ORG_ID })
    // Full server payload stays intact for server subscribers/audit.
    expect(completedPayload).toMatchObject({
      runId: RUN_ID,
      status: 'completed',
      subjects: [{ kind: 'auth:user', id: SUBJECT_ID }],
      certificateSha256: CERT_HASH,
      deleted: 1,
      anonymized: 2,
      retained: 0,
    })

    const completedBrowserPayload = projectClientEventPayload(
      completedPayload,
      getDeclaredEvent('data_exit.subject_erasure.completed')!.clientPayloadFields!,
    )
    expect(completedBrowserPayload).toEqual({
      runId: RUN_ID,
      status: 'completed',
      deleted: 1,
      anonymized: 2,
      retained: 0,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })

    // 2. Incomplete erasure
    mockEmitDataExitEvent.mockClear()
    mockExecuteSubjectErasure.mockResolvedValueOnce({
      status: 'incomplete',
      items: [{ classId: 'customers.people', status: 'incomplete' }],
      checkpoint: { filesToDelete: [] },
      scrubbedSubjectRequest: null,
      report: null,
      reportExpiresAt: null,
      errorCode: 'class_failed',
      totals: { deleted: 0, anonymized: 1, retained: 1 },
      blockers: [],
    })
    mockFinalizeErasureRun.mockResolvedValueOnce({ status: 'incomplete', errorCode: 'class_failed' })

    await ports.executeErasure!(run, {
      leaseId: 'lease-2',
      now: () => new Date('2026-12-27T00:00:00.000Z'),
      onProgress: jest.fn(async () => undefined),
    })

    expect(mockEmitDataExitEvent).toHaveBeenCalledTimes(1)
    const [incompleteEventId, incompletePayload] = mockEmitDataExitEvent.mock.calls[0] as unknown as [
      string,
      Record<string, unknown>,
    ]
    expect(incompleteEventId).toBe('data_exit.subject_erasure.incomplete')
    expect(incompletePayload).toMatchObject({
      runId: RUN_ID,
      status: 'incomplete',
      incompleteClasses: ['customers.people'],
      incompleteCount: 1,
    })

    const incompleteBrowserPayload = projectClientEventPayload(
      incompletePayload,
      getDeclaredEvent('data_exit.subject_erasure.incomplete')!.clientPayloadFields!,
    )
    expect(incompleteBrowserPayload).toEqual({
      runId: RUN_ID,
      status: 'incomplete',
      deleted: 0,
      anonymized: 1,
      retained: 1,
      incompleteCount: 1,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
  })
})
