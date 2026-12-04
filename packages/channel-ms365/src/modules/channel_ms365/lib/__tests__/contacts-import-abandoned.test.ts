const reportErrorMock = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: reportErrorMock }),
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import { handleContactsImportAbandoned, type ContactsImportAbandonedDeps } from '../contacts-import-abandoned'
import type { ContactImportProgressPort } from '../contact-import-reconciliation'
import type { ContactImportLeaseState } from '../contact-import-store'
import { contactsImportErrorFallback } from '../contacts-import-messages'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const IMPORT_ID = '44444444-4444-4444-8444-444444444444'
const ATTEMPT_ID = '55555555-5555-4555-8555-555555555555'
const SCOPE = { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID }
const INFO = { jobId: 'bull-1', reason: 'stalled' }

function payload() {
  return { importId: IMPORT_ID, scope: { ...SCOPE, userId: USER_ID } }
}

function envelope() {
  return { id: 'bull-1', payload: payload(), createdAt: '2026-12-04T10:00:00.000Z' }
}

function leaseState(overrides: Partial<ContactImportLeaseState> = {}): ContactImportLeaseState {
  return {
    id: IMPORT_ID,
    userId: USER_ID,
    status: 'running',
    attemptId: ATTEMPT_ID,
    progressJobId: 'job-1',
    cancelRequestedAt: null,
    leaseExpired: false,
    dead: false,
    ...overrides,
  }
}

function harness(input: {
  state: ContactImportLeaseState | null
  abandoned?: { status: 'failed' | 'cancelled'; progressJobId: string | null } | null
  job?: { status: string; cancelRequestedAt?: Date | null } | null
  enqueueError?: Error
}) {
  const em = {} as EntityManager
  const progress = {
    getJob: jest.fn(async () => input.job ?? null),
    failJob: jest.fn(async () => ({})),
    markCancelled: jest.fn(async () => ({})),
  }
  const readContactImportLeaseState = jest.fn(async () => input.state)
  const abandonContactImportAtOnce = jest.fn(async () => input.abandoned ?? null)
  const enqueueRecheck = jest.fn(async () => {
    if (input.enqueueError) throw input.enqueueError
    return 'recheck-1'
  })
  const deps = {
    em,
    progressService: progress as unknown as ContactImportProgressPort,
    enqueueRecheck,
    store: { readContactImportLeaseState, abandonContactImportAtOnce },
  } as unknown as ContactsImportAbandonedDeps
  return { em, deps, progress, readContactImportLeaseState, abandonContactImportAtOnce, enqueueRecheck }
}

describe('handleContactsImportAbandoned', () => {
  beforeEach(() => {
    reportErrorMock.mockReset()
  })

  it('fails a queued row at once and fails its progress job as abandoned', async () => {
    const h = harness({
      state: leaseState({ status: 'queued', attemptId: null }),
      abandoned: { status: 'failed', progressJobId: 'job-1' },
    })

    expect(await handleContactsImportAbandoned(envelope(), INFO, h.deps)).toBe('failed')
    expect(h.readContactImportLeaseState).toHaveBeenCalledWith(h.em, { ...SCOPE, importId: IMPORT_ID })
    expect(h.abandonContactImportAtOnce).toHaveBeenCalledWith(h.em, {
      ...SCOPE,
      importId: IMPORT_ID,
      seenStatus: 'queued',
      seenAttemptId: null,
      jobCancelRequested: false,
    })
    expect(h.progress.failJob).toHaveBeenCalledWith(
      'job-1',
      { errorMessage: contactsImportErrorFallback('abandoned') },
      expect.objectContaining({ tenantId: TENANT_ID, organizationId: ORGANIZATION_ID, userId: USER_ID }),
    )
    expect(h.progress.markCancelled).not.toHaveBeenCalled()
    expect(h.enqueueRecheck).not.toHaveBeenCalled()
  })

  it('schedules exactly one re-check for a running row refreshed less than 5 minutes ago', async () => {
    const h = harness({ state: leaseState() })

    expect(await handleContactsImportAbandoned(envelope(), INFO, h.deps)).toBe('recheck_enqueued')
    expect(h.enqueueRecheck).toHaveBeenCalledTimes(1)
    expect(h.enqueueRecheck).toHaveBeenCalledWith(payload())
    expect(h.abandonContactImportAtOnce).not.toHaveBeenCalled()
    expect(h.progress.failJob).not.toHaveBeenCalled()
  })

  it('fails a running row past the 5-minute bound with a compare-and-set on its attempt', async () => {
    const h = harness({
      state: leaseState({ leaseExpired: true, dead: true }),
      abandoned: { status: 'failed', progressJobId: 'job-1' },
    })

    expect(await handleContactsImportAbandoned(envelope(), INFO, h.deps)).toBe('failed')
    expect(h.abandonContactImportAtOnce).toHaveBeenCalledWith(h.em, expect.objectContaining({
      seenStatus: 'running',
      seenAttemptId: ATTEMPT_ID,
      jobCancelRequested: false,
    }))
    expect(h.enqueueRecheck).not.toHaveBeenCalled()
  })

  it('cancels a row whose cancel was requested on the row and marks its job cancelled', async () => {
    const h = harness({
      state: leaseState({ cancelRequestedAt: new Date('2026-12-04T10:00:00.000Z') }),
      abandoned: { status: 'cancelled', progressJobId: 'job-1' },
    })

    expect(await handleContactsImportAbandoned(envelope(), INFO, h.deps)).toBe('cancelled')
    expect(h.enqueueRecheck).not.toHaveBeenCalled()
    expect(h.abandonContactImportAtOnce).toHaveBeenCalledWith(h.em, expect.objectContaining({ jobCancelRequested: true }))
    expect(h.progress.markCancelled).toHaveBeenCalledWith('job-1', expect.objectContaining({ userId: USER_ID }))
    expect(h.progress.failJob).not.toHaveBeenCalled()
  })

  it('treats a cancelled progress job as the cancel signal', async () => {
    const h = harness({
      state: leaseState({ status: 'queued', attemptId: null }),
      job: { status: 'cancelled' },
      abandoned: { status: 'cancelled', progressJobId: 'job-1' },
    })

    expect(await handleContactsImportAbandoned(envelope(), INFO, h.deps)).toBe('cancelled')
    expect(h.abandonContactImportAtOnce).toHaveBeenCalledWith(h.em, expect.objectContaining({ jobCancelRequested: true }))
  })

  it('ignores an envelope without a valid payload', async () => {
    const h = harness({ state: leaseState() })

    expect(await handleContactsImportAbandoned(payload(), INFO, h.deps)).toBe('ignored')
    expect(await handleContactsImportAbandoned({ payload: { importId: 'nope' } }, INFO, h.deps)).toBe('ignored')
    expect(h.readContactImportLeaseState).not.toHaveBeenCalled()
  })

  it('does nothing for a missing or terminal row', async () => {
    const missing = harness({ state: null })
    expect(await handleContactsImportAbandoned(envelope(), INFO, missing.deps)).toBe('noop')

    const terminal = harness({ state: leaseState({ status: 'completed', attemptId: null }) })
    expect(await handleContactsImportAbandoned(envelope(), INFO, terminal.deps)).toBe('noop')
    expect(terminal.abandonContactImportAtOnce).not.toHaveBeenCalled()
    expect(terminal.enqueueRecheck).not.toHaveBeenCalled()
  })

  it('reports a lost compare-and-set as noop without touching the progress job', async () => {
    const h = harness({ state: leaseState({ status: 'queued', attemptId: null }), abandoned: null })

    expect(await handleContactsImportAbandoned(envelope(), INFO, h.deps)).toBe('noop')
    expect(h.progress.failJob).not.toHaveBeenCalled()
    expect(h.progress.markCancelled).not.toHaveBeenCalled()
  })

  it('reports a re-check that could not be scheduled', async () => {
    const h = harness({ state: leaseState(), enqueueError: new Error('redis down') })

    expect(await handleContactsImportAbandoned(envelope(), INFO, h.deps)).toBe('recheck_failed')
    expect(reportErrorMock).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ code: 'channel_ms365.contacts_import_recheck_failed' }),
    )
  })
})
