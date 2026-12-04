const reportErrorMock = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: reportErrorMock }),
}))

import {
  CONTACT_IMPORT_ABANDONED_CODE,
  CONTACT_IMPORT_RECHECK_MARGIN_MS,
  reconcileContactImports,
  resolveContactImportEffectiveErrorCode,
  resolveContactImportEffectiveStatus,
  resolveContactImportRecheckAfterMs,
  runContactImportRetention,
  type ContactImportProgressPort,
} from '../contact-import-reconciliation'
import { createFakeEm, normalizeSql } from './fake-kysely-em'
import { contactsImportErrorFallback } from '../contacts-import-messages'
import { CONTACT_IMPORT_QUEUED_ABANDON_SECONDS } from '../contact-import-bounds'
import type { Ms365ContactImportStatus } from '../../data/entities'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222'
const USER_A = '33333333-3333-4333-8333-333333333333'
const USER_B = '99999999-9999-4999-8999-999999999999'
const SCOPE = { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID }

type CandidateRow = {
  id: string
  user_id: string
  status: 'queued' | 'running'
  progress_job_id: string | null
  cancel_requested_at: string | null
  stale: boolean
}

function candidate(overrides: Partial<CandidateRow> & { id: string }): CandidateRow {
  return {
    user_id: USER_A,
    status: 'running',
    progress_job_id: `job-${overrides.id}`,
    cancel_requested_at: null,
    stale: true,
    ...overrides,
  }
}

function createProgressPort(jobs: Record<string, { status: string; cancelRequestedAt?: Date | null } | null> = {}) {
  const port = {
    getJob: jest.fn(async (jobId: string) => jobs[jobId] ?? null),
    failJob: jest.fn(async () => ({})),
    markCancelled: jest.fn(async () => ({})),
  }
  return { port, typed: port as unknown as ContactImportProgressPort }
}

function isList(sqlText: string) {
  return sqlText.includes('as stale')
}

function isAbandon(sqlText: string) {
  return sqlText.includes("'abandoned'")
}

function isQueuedCancel(sqlText: string) {
  return sqlText.includes("set status = 'cancelled'")
}

describe('reconcileContactImports', () => {
  beforeEach(() => {
    reportErrorMock.mockReset()
  })

  it('abandons stale rows of every user in the organization, clears request_items and fails their jobs', async () => {
    const rows = [candidate({ id: 'a', user_id: USER_A }), candidate({ id: 'b', user_id: USER_B, status: 'queued' })]
    const { em, queries } = createFakeEm((query) => {
      const text = normalizeSql(query.sql)
      if (isList(text)) return rows
      if (isAbandon(text)) return [{ status: 'failed', progress_job_id: `job-${query.parameters[2]}` }]
      return []
    })
    const { port, typed } = createProgressPort({ 'job-a': { status: 'failed' }, 'job-b': { status: 'pending' } })

    const result = await reconcileContactImports(em, { scope: SCOPE, progressService: typed })

    expect(result).toEqual({ failed: ['a', 'b'], cancelled: [] })
    const abandons = queries.filter((query) => isAbandon(normalizeSql(query.sql)))
    expect(abandons.map((query) => [query.parameters[2], query.parameters[5]])).toEqual([
      ['a', 'running'],
      ['b', 'queued'],
    ])
    for (const query of abandons) expect(normalizeSql(query.sql)).toContain('request_items = null')
    expect(port.failJob).toHaveBeenCalledWith('job-a', { errorMessage: contactsImportErrorFallback(CONTACT_IMPORT_ABANDONED_CODE) }, {
      ...SCOPE,
      userId: USER_A,
    })
    expect(port.failJob).toHaveBeenCalledWith('job-b', { errorMessage: contactsImportErrorFallback(CONTACT_IMPORT_ABANDONED_CODE) }, {
      ...SCOPE,
      userId: USER_B,
    })
    expect(normalizeSql(queries[0].sql)).not.toContain('user_id = $')
  })

  it('restricts the candidate list to the caller when a user id is given', async () => {
    const { em, queries } = createFakeEm(() => [])

    await reconcileContactImports(em, { scope: SCOPE, userId: USER_A, progressService: null })

    expect(normalizeSql(queries[0].sql)).toContain('and user_id = $5')
    expect(queries[0].parameters[4]).toBe(USER_A)
  })

  it('cancels a stale row whose job has cancelRequestedAt and marks the job cancelled', async () => {
    const { em, queries } = createFakeEm((query) => {
      const text = normalizeSql(query.sql)
      if (isList(text)) return [candidate({ id: 'a' })]
      if (isAbandon(text)) return [{ status: 'cancelled', progress_job_id: 'job-a' }]
      return []
    })
    const { port, typed } = createProgressPort({
      'job-a': { status: 'running', cancelRequestedAt: new Date('2026-12-02T09:00:00Z') },
    })

    const result = await reconcileContactImports(em, { scope: SCOPE, progressService: typed })

    expect(result).toEqual({ failed: [], cancelled: ['a'] })
    const abandon = queries.find((query) => isAbandon(normalizeSql(query.sql)))
    expect(abandon?.parameters.slice(0, 2)).toEqual([true, true])
    expect(port.markCancelled).toHaveBeenCalledWith('job-a', { ...SCOPE, userId: USER_A })
    expect(port.failJob).not.toHaveBeenCalled()
  })

  it('cancels a queued row at once when its pending job was cancelled from the top bar', async () => {
    const { em, queries } = createFakeEm((query) => {
      const text = normalizeSql(query.sql)
      if (isList(text)) return [candidate({ id: 'q', status: 'queued', stale: false })]
      if (isQueuedCancel(text)) return [{ id: 'q', progress_job_id: 'job-q' }]
      return []
    })
    const { port, typed } = createProgressPort({ 'job-q': { status: 'cancelled' } })

    const result = await reconcileContactImports(em, { scope: SCOPE, progressService: typed })

    expect(result).toEqual({ failed: [], cancelled: ['q'] })
    expect(queries.some((query) => isAbandon(normalizeSql(query.sql)))).toBe(false)
    expect(port.markCancelled).not.toHaveBeenCalled()
  })

  it('leaves fresh rows alone and never treats a stale-swept job as proof of death', async () => {
    const { em, queries } = createFakeEm((query) =>
      isList(normalizeSql(query.sql)) ? [candidate({ id: 'a', stale: false })] : [],
    )
    const { port, typed } = createProgressPort({ 'job-a': { status: 'failed' } })

    expect(await reconcileContactImports(em, { scope: SCOPE, progressService: typed })).toEqual({ failed: [], cancelled: [] })
    expect(queries).toHaveLength(1)
    expect(port.failJob).not.toHaveBeenCalled()
  })

  it('does not close a job when the compare-and-set lost to a keepalive', async () => {
    const { em } = createFakeEm((query) => (isList(normalizeSql(query.sql)) ? [candidate({ id: 'a' })] : []))
    const { port, typed } = createProgressPort({ 'job-a': { status: 'running' } })

    expect(await reconcileContactImports(em, { scope: SCOPE, progressService: typed })).toEqual({ failed: [], cancelled: [] })
    expect(port.failJob).not.toHaveBeenCalled()
  })

  it('closes jobs best-effort: progress failures are reported and do not stop reconciliation', async () => {
    const { em } = createFakeEm((query) => {
      const text = normalizeSql(query.sql)
      if (isList(text)) return [candidate({ id: 'a' }), candidate({ id: 'b' })]
      if (isAbandon(text)) return [{ status: 'failed', progress_job_id: `job-${query.parameters[2]}` }]
      return []
    })
    const { port, typed } = createProgressPort()
    port.getJob.mockRejectedValueOnce(new Error('read failed'))
    port.failJob.mockRejectedValueOnce(new Error('close failed'))

    const result = await reconcileContactImports(em, { scope: SCOPE, progressService: typed })

    expect(result.failed).toEqual(['a', 'b'])
    expect(port.failJob).toHaveBeenCalledTimes(2)
    expect(reportErrorMock).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      code: 'channel_ms365.contacts_progress_read_failed',
    }))
    expect(reportErrorMock).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      code: 'channel_ms365.contacts_progress_close_failed',
    }))
  })
})

describe('runContactImportRetention', () => {
  it('reconciles stale rows of other users before purging expired rows and pending links', async () => {
    const { em, queries } = createFakeEm((query) => {
      const text = normalizeSql(query.sql)
      if (isList(text)) return [candidate({ id: 'other', user_id: USER_B })]
      if (isAbandon(text)) return [{ status: 'failed', progress_job_id: 'job-other' }]
      if (text.includes('materialized')) return [{ id: 'expired' }]
      return []
    })
    const { port, typed } = createProgressPort()

    const result = await runContactImportRetention(em, { scope: SCOPE, progressService: typed, maxBatches: 2 })

    expect(result).toEqual({ failed: ['other'], cancelled: [], importsDeleted: 1, linksDeleted: 1 })
    const kinds = queries.map((query) => {
      const text = normalizeSql(query.sql)
      if (isList(text)) return 'list'
      if (isAbandon(text)) return 'abandon'
      if (text.includes('delete from channel_ms365_contact_imports')) return 'purge-imports'
      if (text.includes('delete from channel_ms365_contact_import_links')) return 'purge-links'
      return 'other'
    })
    expect(kinds).toEqual(['list', 'abandon', 'purge-imports', 'purge-links'])
    expect(port.failJob).toHaveBeenCalledWith('job-other', { errorMessage: contactsImportErrorFallback(CONTACT_IMPORT_ABANDONED_CODE) }, {
      ...SCOPE,
      userId: USER_B,
    })
  })
})

describe('resolveContactImportEffectiveStatus', () => {
  const now = new Date('2026-12-02T12:00:00.000Z')
  const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000)

  const row = (status: Ms365ContactImportStatus, createdMinutesAgo: number, updatedMinutesAgo: number = createdMinutesAgo) => ({
    status,
    createdAt: minutesAgo(createdMinutesAgo),
    updatedAt: minutesAgo(updatedMinutesAgo),
  })

  it('returns terminal statuses unchanged', () => {
    expect(resolveContactImportEffectiveStatus(row('completed', 600), null, now)).toBe('completed')
  })

  it('keeps live rows and abandons stale ones by their own bounds', () => {
    expect(resolveContactImportEffectiveStatus(row('running', 60, 4), null, now)).toBe('running')
    expect(resolveContactImportEffectiveStatus(row('running', 60, 6), null, now)).toBe('failed')
    expect(resolveContactImportEffectiveStatus(row('queued', 23 * 60), null, now)).toBe('queued')
    expect(resolveContactImportEffectiveStatus(row('queued', 24 * 60 + 1), null, now)).toBe('failed')
  })

  it('bounds a queued row by created_at, not updated_at', () => {
    expect(resolveContactImportEffectiveStatus(row('queued', 24 * 60 + 1, 1), null, now)).toBe('failed')
    expect(resolveContactImportEffectiveStatus(row('queued', 60, 60 * 30), null, now)).toBe('queued')
  })

  it('reports cancelled for a stale row with a cancel request on the row or the job', () => {
    expect(resolveContactImportEffectiveStatus(
      { ...row('running', 60, 6), cancelRequestedAt: minutesAgo(7) },
      null,
      now,
    )).toBe('cancelled')
    expect(resolveContactImportEffectiveStatus(
      row('running', 60, 6),
      { status: 'running', cancelRequestedAt: minutesAgo(7) },
      now,
    )).toBe('cancelled')
  })

  it('reports cancelled at once for a queued row whose job was cancelled, but not for a swept job', () => {
    expect(resolveContactImportEffectiveStatus(row('queued', 1), { status: 'cancelled' }, now))
      .toBe('cancelled')
    expect(resolveContactImportEffectiveStatus(row('running', 1), { status: 'failed' }, now))
      .toBe('running')
  })
})

describe('resolveContactImportEffectiveErrorCode', () => {
  it('reports abandoned for a non-terminal row read as failed, and nothing for one read as cancelled', () => {
    expect(resolveContactImportEffectiveErrorCode({ status: 'running', errorCode: null }, 'failed')).toBe(CONTACT_IMPORT_ABANDONED_CODE)
    expect(resolveContactImportEffectiveErrorCode({ status: 'queued', errorCode: null }, 'cancelled')).toBeNull()
    expect(resolveContactImportEffectiveErrorCode({ status: 'running', errorCode: null }, 'running')).toBeNull()
  })

  it('returns the stored code of a terminal row', () => {
    expect(resolveContactImportEffectiveErrorCode({ status: 'failed', errorCode: 'channel_changed' }, 'failed')).toBe('channel_changed')
    expect(resolveContactImportEffectiveErrorCode({ status: 'cancelled', errorCode: null }, 'cancelled')).toBeNull()
  })
})

describe('resolveContactImportRecheckAfterMs', () => {
  const now = new Date('2026-12-02T12:00:00.000Z')
  const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000)

  it('counts down to the abandonment bound of the row status, plus the margin', () => {
    expect(resolveContactImportRecheckAfterMs({ status: 'running', createdAt: minutesAgo(60), updatedAt: minutesAgo(1) }, now))
      .toBe(4 * 60_000 + CONTACT_IMPORT_RECHECK_MARGIN_MS)
    expect(resolveContactImportRecheckAfterMs({ status: 'running', createdAt: minutesAgo(60), updatedAt: minutesAgo(10) }, now))
      .toBe(CONTACT_IMPORT_RECHECK_MARGIN_MS)
    expect(resolveContactImportRecheckAfterMs({ status: 'queued', createdAt: now, updatedAt: now }, now))
      .toBe(CONTACT_IMPORT_QUEUED_ABANDON_SECONDS * 1000 + CONTACT_IMPORT_RECHECK_MARGIN_MS)
    expect(resolveContactImportRecheckAfterMs({ status: 'queued', createdAt: minutesAgo(60), updatedAt: now }, now))
      .toBe(CONTACT_IMPORT_QUEUED_ABANDON_SECONDS * 1000 - 60 * 60_000 + CONTACT_IMPORT_RECHECK_MARGIN_MS)
    expect(CONTACT_IMPORT_QUEUED_ABANDON_SECONDS).toBe(24 * 60 * 60)
  })

  it('is null for a terminal row', () => {
    expect(resolveContactImportRecheckAfterMs({ status: 'completed', createdAt: now, updatedAt: now }, now)).toBeNull()
  })
})
