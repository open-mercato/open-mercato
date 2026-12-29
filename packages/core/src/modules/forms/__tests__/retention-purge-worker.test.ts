/** @jest-environment node */

const emitFormsEvent = jest.fn(async () => undefined)

jest.mock('../events', () => ({
  emitFormsEvent: (...args: unknown[]) => emitFormsEvent(...args),
}))

import { Form, FormSubmission, FormVersion } from '../data/entities'
import {
  FORMS_ACCESS_AUDIT_RETENTION_ENV_VAR,
  FORMS_RETENTION_PURGE_QUEUE,
  FORMS_SUBMISSION_RETENTION_ENABLED_ENV_VAR,
} from '../lib/retention'
import { AnonymizeServiceError } from '../services/anonymize-service'
import handle, { handleFormsRetentionPurgeJob } from '../workers/retention-purge'

const ORG_A = '00000000-0000-0000-0000-000000000001'
const TENANT_A = '00000000-0000-0000-0000-000000000002'
const ORG_B = '00000000-0000-0000-0000-000000000011'
const TENANT_B = '00000000-0000-0000-0000-000000000012'
const FORM_A_ID = '00000000-0000-0000-0000-000000000003'
const VERSION_A_ID = '00000000-0000-0000-0000-000000000004'
const FORM_B_ID = '00000000-0000-0000-0000-000000000013'
const VERSION_B_ID = '00000000-0000-0000-0000-000000000014'

describe('forms retention purge worker', () => {
  beforeEach(() => {
    emitFormsEvent.mockClear()
  })

  it('uses stable keyset pages while full erasure removes rows from the candidate set', async () => {
    const form = {
      id: FORM_A_ID,
      organizationId: ORG_A,
      tenantId: TENANT_A,
      retentionDays: 30,
      deletedAt: new Date('2025-02-01T00:00:00Z'), // soft-deleted form MUST be included
    }
    const version = {
      id: VERSION_A_ID,
      formId: FORM_A_ID,
      organizationId: ORG_A,
      tenantId: TENANT_A,
    }
    const oldDate = new Date('2025-01-01T00:00:00Z')
    const submissions = Array.from({ length: 5 }, (_, index) => ({
      id: `00000000-0000-0000-0000-00000000010${index}`,
      organizationId: ORG_A,
      tenantId: TENANT_A,
      formVersionId: VERSION_A_ID,
      status: 'submitted',
      submittedAt: oldDate,
      updatedAt: oldDate,
      // Include a previously sensitive-only anonymized submission (erasedAt = null)
      anonymizedAt: index === 1 ? new Date('2025-03-01T00:00:00Z') : null,
      erasedAt: null as Date | null,
      // Include a soft-deleted submission
      deletedAt: index === 2 ? new Date('2025-03-02T00:00:00Z') : null,
    }))

    const find = jest.fn(async (EntityClass: unknown, where: Record<string, unknown>, options?: {
      limit?: number
      offset?: number
      orderBy?: Record<string, 'asc' | 'desc'>
    }) => {
      if (EntityClass === Form) {
        expect('deletedAt' in where).toBe(false)
        return [form]
      }
      if (EntityClass === FormVersion) return [version]
      if (EntityClass !== FormSubmission) return []

      expect('deletedAt' in where).toBe(false)
      expect(where.erasedAt).toBeNull()

      const cursor = typeof where.id === 'object' && where.id !== null
        ? (where.id as { $gt?: string }).$gt
        : undefined
      const candidates = submissions
        .filter((submission) => submission.erasedAt === null)
        .filter((submission) => !cursor || submission.id > cursor)
        .sort((left, right) => left.id.localeCompare(right.id))
      return candidates.slice(options?.offset ?? 0, (options?.offset ?? 0) + (options?.limit ?? candidates.length))
    })
    const anonymize = jest.fn(async (submissionId: string) => {
      const submission = submissions.find((candidate) => candidate.id === submissionId)
      if (!submission) throw new Error('[internal] missing test submission')
      const now = new Date()
      submission.anonymizedAt = now
      submission.erasedAt = now
      return { revisionsAnonymized: 1, submissionAnonymizedAt: now, submissionErasedAt: now }
    })
    const resolve = <T,>(name: string): T => {
      if (name === 'em') return { find } as T
      if (name === 'formsAnonymizeService') return { anonymize } as T
      throw new Error(`[internal] unexpected dependency ${name}`)
    }

    await handle(
      {
        payload: {
          scope: { organizationId: ORG_A, tenantId: TENANT_A },
          batchSize: 2,
        },
      } as never,
      { resolve } as never,
    )

    expect(anonymize.mock.calls.map(([submissionId]) => submissionId)).toEqual(
      submissions.map((submission) => submission.id),
    )
    for (const call of anonymize.mock.calls) {
      expect(call[2]).toEqual({ mode: 'erasure' })
    }
    expect(find.mock.calls.filter(([EntityClass]) => EntityClass === FormSubmission)).toHaveLength(3)
    expect(emitFormsEvent).toHaveBeenCalledTimes(5)
  })

  it('isolates per-row AnonymizeServiceError failures, logs submissionId and error code, and continues', async () => {
    const oldDate = new Date('2025-01-01T00:00:00Z')
    const submissions = [
      {
        id: '00000000-0000-0000-0000-000000000201',
        organizationId: ORG_A,
        tenantId: TENANT_A,
        formVersionId: VERSION_A_ID,
        submittedAt: oldDate,
        updatedAt: oldDate,
        anonymizedAt: null,
        erasedAt: null as Date | null,
      },
      {
        id: '00000000-0000-0000-0000-000000000202',
        organizationId: ORG_A,
        tenantId: TENANT_A,
        formVersionId: VERSION_A_ID,
        submittedAt: oldDate,
        updatedAt: oldDate,
        anonymizedAt: null,
        erasedAt: null as Date | null,
      },
      {
        id: '00000000-0000-0000-0000-000000000203',
        organizationId: ORG_A,
        tenantId: TENANT_A,
        formVersionId: VERSION_A_ID,
        submittedAt: oldDate,
        updatedAt: oldDate,
        anonymizedAt: null,
        erasedAt: null as Date | null,
      },
    ]

    const find = jest.fn(async (EntityClass: unknown) => {
      if (EntityClass === Form) {
        return [{ id: FORM_A_ID, organizationId: ORG_A, tenantId: TENANT_A, retentionDays: 30 }]
      }
      if (EntityClass === FormVersion) {
        return [{ id: VERSION_A_ID, formId: FORM_A_ID, organizationId: ORG_A, tenantId: TENANT_A }]
      }
      if (EntityClass === FormSubmission) return submissions
      return []
    })

    const anonymize = jest.fn(async (submissionId: string) => {
      if (submissionId === submissions[1].id) {
        throw new AnonymizeServiceError('REVISION_DECRYPT_FAILED', 'Decryption failed')
      }
      const now = new Date()
      return { revisionsAnonymized: 2, submissionAnonymizedAt: now, submissionErasedAt: now }
    })

    const logger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    }

    const result = await handleFormsRetentionPurgeJob(
      {
        payload: { scope: { organizationId: ORG_A, tenantId: TENANT_A } },
      } as never,
      {
        resolve: <T,>(name: string): T => {
          if (name === 'em') return { find } as T
          if (name === 'formsAnonymizeService') return { anonymize } as T
          throw new Error(`[internal] unexpected ${name}`)
        },
      } as never,
      { logger, continuationQueue: null },
    )

    expect(result.purged).toBe(2)
    expect(result.failed).toBe(1)
    expect(result.revisionsAnonymized).toBe(4)
    expect(anonymize).toHaveBeenCalledTimes(3)
    expect(emitFormsEvent).toHaveBeenCalledTimes(2)
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Failed to erase expired form submission'),
      expect.objectContaining({
        submissionId: submissions[1].id,
        code: 'REVISION_DECRYPT_FAILED',
      }),
    )
  })

  it('runs a system tick across all retention-enabled scopes and prunes aged access audit rows', async () => {
    const oldDate = new Date('2025-01-01T00:00:00Z')
    const execute = jest.fn(async (sql: string) => {
      if (sql.includes('from "forms_form"')) {
        return [
          { tenantId: TENANT_A, organizationId: ORG_A },
          { tenantId: TENANT_B, organizationId: ORG_B },
        ]
      }
      if (sql.includes('delete from "forms_form_access_audit"')) {
        return { affectedRows: 4 }
      }
      return []
    })

    const find = jest.fn(async (EntityClass: unknown, where: Record<string, unknown>) => {
      if (EntityClass === Form) {
        if (where.tenantId === TENANT_A) {
          return [{ id: FORM_A_ID, organizationId: ORG_A, tenantId: TENANT_A, retentionDays: 30 }]
        }
        return [{ id: FORM_B_ID, organizationId: ORG_B, tenantId: TENANT_B, retentionDays: 365 }]
      }
      if (EntityClass === FormVersion) {
        if (where.tenantId === TENANT_A) {
          return [{ id: VERSION_A_ID, formId: FORM_A_ID, organizationId: ORG_A, tenantId: TENANT_A }]
        }
        return [{ id: VERSION_B_ID, formId: FORM_B_ID, organizationId: ORG_B, tenantId: TENANT_B }]
      }
      if (EntityClass === FormSubmission) {
        if (where.tenantId === TENANT_A) {
          return [{
            id: '00000000-0000-0000-0000-000000000301',
            organizationId: ORG_A,
            tenantId: TENANT_A,
            formVersionId: VERSION_A_ID,
            submittedAt: oldDate,
            updatedAt: oldDate,
            anonymizedAt: null,
            erasedAt: null,
          }]
        }
        return [{
          id: '00000000-0000-0000-0000-000000000302',
          organizationId: ORG_B,
          tenantId: TENANT_B,
          formVersionId: VERSION_B_ID,
          // 60 days old — inside tenant B's 365-day retention window
          submittedAt: new Date('2026-03-22T00:00:00Z'),
          updatedAt: new Date('2026-03-22T00:00:00Z'),
          anonymizedAt: null,
          erasedAt: null,
        }]
      }
      return []
    })

    const txEm = { execute }
    const em = {
      find,
      execute,
      transactional: async <T,>(cb: (inner: typeof txEm) => Promise<T>) => cb(txEm),
      fork: () => em,
    }
    const anonymize = jest.fn(async () => ({
      revisionsAnonymized: 1,
      submissionAnonymizedAt: new Date('2026-05-21T00:00:00Z'),
      submissionErasedAt: new Date('2026-05-21T00:00:00Z'),
    }))

    const result = await handleFormsRetentionPurgeJob(
      { payload: {} } as never,
      {
        resolve: <T,>(name: string): T => {
          if (name === 'em') return em as unknown as T
          if (name === 'formsAnonymizeService') return { anonymize } as unknown as T
          throw new Error(`[internal] unexpected ${name}`)
        },
      } as never,
      {
        now: new Date('2026-05-21T00:00:00Z'),
        continuationQueue: null,
        logReport: false,
      },
    )

    expect(result.kind).toBe('system')
    expect(result.scopesProcessed).toBe(2)
    expect(result.purged).toBe(1)
    expect(result.accessAudit?.affected).toBe(4)
    expect(anonymize).toHaveBeenCalledTimes(1)
    expect(anonymize).toHaveBeenCalledWith(
      '00000000-0000-0000-0000-000000000301',
      { tenantId: TENANT_A, organizationId: ORG_A },
      { mode: 'erasure' },
    )
  })

  it('honors OM_FORMS_SUBMISSION_RETENTION_ENABLED=false and access-audit 0 opt-off', async () => {
    const execute = jest.fn()
    const find = jest.fn()
    const anonymize = jest.fn()
    const em = {
      find,
      execute,
      transactional: jest.fn(),
      fork: () => em,
    }

    const result = await handleFormsRetentionPurgeJob(
      { payload: {} } as never,
      {
        resolve: <T,>(name: string): T => {
          if (name === 'em') return em as unknown as T
          if (name === 'formsAnonymizeService') return { anonymize } as unknown as T
          throw new Error(`[internal] unexpected ${name}`)
        },
      } as never,
      {
        env: {
          [FORMS_SUBMISSION_RETENTION_ENABLED_ENV_VAR]: 'false',
          [FORMS_ACCESS_AUDIT_RETENTION_ENV_VAR]: '0',
        },
        continuationQueue: null,
        logReport: false,
      },
    )

    expect(result.submissionsDisabled).toBe(true)
    expect(result.purged).toBe(0)
    expect(result.accessAudit?.disabled).toBe(true)
    expect(execute).not.toHaveBeenCalled()
    expect(find).not.toHaveBeenCalled()
    expect(anonymize).not.toHaveBeenCalled()
  })

  it('enqueues one coalesced continuation when the shared time budget runs out', async () => {
    const oldDate = new Date('2025-01-01T00:00:00Z')
    const submissions = Array.from({ length: 4 }, (_, idx) => ({
      id: `00000000-0000-0000-0000-00000000040${idx}`,
      organizationId: ORG_A,
      tenantId: TENANT_A,
      formVersionId: VERSION_A_ID,
      submittedAt: oldDate,
      updatedAt: oldDate,
      anonymizedAt: null,
      erasedAt: null as Date | null,
    }))

    let nowMs = 1_000
    const clock = () => nowMs

    const find = jest.fn(async (EntityClass: unknown) => {
      if (EntityClass === Form) {
        return [{ id: FORM_A_ID, organizationId: ORG_A, tenantId: TENANT_A, retentionDays: 30 }]
      }
      if (EntityClass === FormVersion) {
        return [{ id: VERSION_A_ID, formId: FORM_A_ID, organizationId: ORG_A, tenantId: TENANT_A }]
      }
      if (EntityClass === FormSubmission) return submissions
      return []
    })

    const anonymize = jest.fn(async () => {
      nowMs += 600 // exhausts 1000ms budget after 2 rows
      return {
        revisionsAnonymized: 1,
        submissionAnonymizedAt: new Date('2026-05-21T00:00:00Z'),
        submissionErasedAt: new Date('2026-05-21T00:00:00Z'),
      }
    })

    const enqueue = jest.fn(async () => undefined)
    const em = {
      find,
      execute: jest.fn(async () => [{ tenantId: TENANT_A, organizationId: ORG_A }]),
      transactional: jest.fn(),
      fork: () => em,
    }

    const result = await handleFormsRetentionPurgeJob(
      { payload: {} } as never,
      {
        resolve: <T,>(name: string): T => {
          if (name === 'em') return em as unknown as T
          if (name === 'formsAnonymizeService') return { anonymize } as unknown as T
          throw new Error(`[internal] unexpected ${name}`)
        },
      } as never,
      {
        budgetMs: 1_000,
        clock,
        continuationQueue: { enqueue },
        logReport: false,
      },
    )

    expect(result.purged).toBe(2)
    expect(result.hasMore).toBe(true)
    expect(result.continuationQueued).toBe(true)
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(enqueue).toHaveBeenCalledWith(
      {},
      { coalesce: { key: FORMS_RETENTION_PURGE_QUEUE } },
    )
  })

  it('rejects partial scopes before touching the database', async () => {
    const resolve = jest.fn()
    await expect(
      handleFormsRetentionPurgeJob(
        { payload: { scope: { organizationId: ORG_A } } } as never,
        { resolve } as never,
      ),
    ).rejects.toThrow()
    expect(resolve).not.toHaveBeenCalled()
  })
})
