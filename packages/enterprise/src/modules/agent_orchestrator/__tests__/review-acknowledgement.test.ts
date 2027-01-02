import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { isRunReviewEligible } from '../data/validators'
import { acknowledgeRunReviewCommand } from '../commands/reviewAcknowledgement'
import { Migration20261215143336_agent_orchestrator } from '../migrations/Migration20261215143336_agent_orchestrator'
import handleReviewAcknowledgedNotificationClear from '../subscribers/run-review-acknowledged-notification-clear'
import {
  AGENT_RUN_FAILURE_DETECTED_NOTIFICATION,
  AGENT_RUN_NOT_APPLICABLE_NOTIFICATION,
  AGENT_RUN_REVIEW_REQUESTED_NOTIFICATION,
  AGENT_RUN_SOURCE_ENTITY_TYPE,
} from '../notifications'

const afterSuccessMock = jest.fn()
const runRouteMutationGuardsMock = jest.fn()
const findOneWithDecryptionMock = jest.fn()
const emitAgentOrchestratorEventMock = jest.fn()
const invalidateAgentRunCacheMock = jest.fn()
const loadUserDisplayNamesMock = jest.fn()
const hasUnreviewedRunsForAgentMock = jest.fn()
const resolveNotificationServiceMock = jest.fn()

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => runRouteMutationGuardsMock(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('../events', () => ({
  emitAgentOrchestratorEvent: (...args: unknown[]) => emitAgentOrchestratorEventMock(...args),
}))

jest.mock('../lib/crudCache', () => ({
  invalidateAgentRunCache: (...args: unknown[]) => invalidateAgentRunCacheMock(...args),
}))

jest.mock('../lib/identity/userDisplayNames', () => ({
  ...jest.requireActual('../lib/identity/userDisplayNames'),
  loadUserDisplayNames: (...args: unknown[]) => loadUserDisplayNamesMock(...args),
}))

jest.mock('../lib/guardrails/integrity/reviewAcknowledgement', () => {
  const actual = jest.requireActual('../lib/guardrails/integrity/reviewAcknowledgement')
  return {
    ...actual,
    hasUnreviewedRunsForAgent: (...args: unknown[]) => hasUnreviewedRunsForAgentMock(...args),
  }
})

jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: (...args: unknown[]) => resolveNotificationServiceMock(...args),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const RUN_ID = '33333333-3333-4333-8333-333333333333'
const USER_ID = '44444444-4444-4444-8444-444444444444'
const REVIEW_ID = '55555555-5555-4555-8555-555555555555'

function makeEm(runRecord: Record<string, unknown> | null, flushImpl?: () => Promise<void>) {
  const em = {
    fork: jest.fn(),
    findOne: jest.fn(async () => runRecord),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({
      id: REVIEW_ID,
      ...data,
    })),
    persist: jest.fn(),
    flush: jest.fn(flushImpl ?? (async () => undefined)),
  }
  em.fork.mockReturnValue(em)
  return em
}

function makeCtx(
  em: ReturnType<typeof makeEm>,
  headers?: Record<string, string>,
  options: { features?: string[]; isSuperAdmin?: boolean } = {},
) {
  const grantedFeatures = options.features ?? ['auth.users.list']
  const isSuperAdmin = options.isSuperAdmin ?? false
  const rbacService = {
    loadAcl: jest.fn(async () => ({
      isSuperAdmin,
      features: grantedFeatures,
      organizations: [ORG_ID],
    })),
  }
  const container = {
    resolve: jest.fn((name: string) => {
      if (name === 'em') return em
      if (name === 'rbacService') return rbacService
      throw new Error(`Unexpected resolve: ${name}`)
    }),
  }
  return {
    container,
    auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
    organizationScope: null,
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
    request: new Request('http://localhost/api/agent_orchestrator/runs/' + RUN_ID + '/review', {
      method: 'POST',
      headers,
    }),
  } as never
}

describe('isRunReviewEligible', () => {
  it('marks terminal needs_review, not_applicable, evalPassed=false, and low-confidence runs eligible', () => {
    expect(isRunReviewEligible({ status: 'ok', integrityOutcome: 'needs_review' })).toBe(true)
    expect(isRunReviewEligible({ status: 'ok', integrityOutcome: 'not_applicable' })).toBe(true)
    expect(isRunReviewEligible({ status: 'ok', evalPassed: false })).toBe(true)
    expect(isRunReviewEligible({ status: 'error', confidence: 0.49 })).toBe(true)
    expect(isRunReviewEligible({ status: 'ok', confidence: 0.5, evalPassed: true, integrityOutcome: 'clean' })).toBe(
      false,
    )
    expect(isRunReviewEligible({ status: 'running', integrityOutcome: 'needs_review', evalPassed: false })).toBe(false)
  })
})

describe('acknowledgeRunReviewCommand', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    runRouteMutationGuardsMock.mockResolvedValue({ ok: true, runAfterSuccess: afterSuccessMock })
    findOneWithDecryptionMock.mockResolvedValue(null)
    emitAgentOrchestratorEventMock.mockResolvedValue(undefined)
    invalidateAgentRunCacheMock.mockResolvedValue(undefined)
    loadUserDisplayNamesMock.mockResolvedValue({ [USER_ID]: 'Alice Reviewer' })
  })

  it('persists a review, invalidates run cache, emits persistent event, and builds non-PII audit log', async () => {
    const updatedAt = new Date('2026-12-15T10:00:00.000Z')
    const em = makeEm({
      id: RUN_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      agentId: 'support.policy_check',
      status: 'ok',
      updatedAt,
    })

    const input = {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      agentRunId: RUN_ID,
      userId: USER_ID,
      disposition: 'false_positive' as const,
      note: 'Checked against policy v2026.1',
    }
    const result = await acknowledgeRunReviewCommand.execute(
      input,
      makeCtx(em, { [OPTIMISTIC_LOCK_HEADER_NAME]: updatedAt.toISOString() }),
    )

    expect(result.created).toBe(true)
    expect(afterSuccessMock).toHaveBeenCalledWith(RUN_ID)
    expect(result.review).toMatchObject({
      id: REVIEW_ID,
      agentRunId: RUN_ID,
      disposition: 'false_positive',
      note: 'Checked against policy v2026.1',
      reviewedByUserId: USER_ID,
      reviewedByName: 'Alice Reviewer',
    })
    expect(em.persist).toHaveBeenCalledTimes(1)
    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(invalidateAgentRunCacheMock).toHaveBeenCalledWith(
      expect.anything(),
      { id: RUN_ID, tenantId: TENANT_ID, organizationId: ORG_ID },
      'agent_orchestrator.runs.acknowledgeReview',
    )
    expect(emitAgentOrchestratorEventMock).toHaveBeenCalledWith(
      'agent_orchestrator.run.review_acknowledged',
      expect.objectContaining({
        id: REVIEW_ID,
        agentRunId: RUN_ID,
        agentId: 'support.policy_check',
        disposition: 'false_positive',
        reviewedByUserId: USER_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      }),
      { persistent: true, tenantId: TENANT_ID, organizationId: ORG_ID },
    )

    const log = await acknowledgeRunReviewCommand.buildLog!({
      input,
      result,
      ctx: makeCtx(em),
    })
    expect(log).toMatchObject({
      resourceKind: 'agent_orchestrator.run_review',
      resourceId: REVIEW_ID,
      relatedResourceKind: 'agent_orchestrator.run',
      relatedResourceId: RUN_ID,
      actorUserId: USER_ID,
      context: {
        disposition: 'false_positive',
        correlation: {
          agentRunId: RUN_ID,
          agentId: 'support.policy_check',
        },
      },
    })
    expect(JSON.stringify(log)).not.toContain('Checked against policy v2026.1')
  })

  it('returns created=false idempotently when an identical review already exists and skips audit log', async () => {
    const em = makeEm({
      id: RUN_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      agentId: 'support.policy_check',
      status: 'ok',
      updatedAt: new Date('2026-12-15T10:00:00.000Z'),
    })
    findOneWithDecryptionMock.mockResolvedValue({
      id: REVIEW_ID,
      agentRunId: RUN_ID,
      disposition: 'acknowledged',
      note: 'Same note',
      reviewedBy: USER_ID,
      reviewedAt: new Date('2026-12-15T10:05:00.000Z'),
    })

    const input = {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      agentRunId: RUN_ID,
      userId: USER_ID,
      disposition: 'acknowledged' as const,
      note: 'Same note',
    }
    const result = await acknowledgeRunReviewCommand.execute(input, makeCtx(em))

    expect(result.created).toBe(false)
    expect(afterSuccessMock).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
    expect(emitAgentOrchestratorEventMock).not.toHaveBeenCalled()

    const log = await acknowledgeRunReviewCommand.buildLog!({ input, result, ctx: makeCtx(em) })
    expect(log).toEqual({ skipLog: true })
  })

  it('omits reviewedByName without querying users when caller lacks auth.users.list and api_keys.view', async () => {
    const otherAdminId = '66666666-6666-4666-8666-666666666666'
    const em = makeEm({
      id: RUN_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      agentId: 'support.policy_check',
      status: 'ok',
      updatedAt: new Date('2026-12-15T10:00:00.000Z'),
    })
    findOneWithDecryptionMock.mockResolvedValue({
      id: REVIEW_ID,
      agentRunId: RUN_ID,
      disposition: 'acknowledged',
      note: 'Same note',
      reviewedBy: otherAdminId,
      reviewedAt: new Date('2026-12-15T10:05:00.000Z'),
    })

    const result = await acknowledgeRunReviewCommand.execute(
      {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        agentRunId: RUN_ID,
        userId: USER_ID,
        disposition: 'acknowledged',
        note: 'Same note',
      },
      makeCtx(em, undefined, { features: ['agent_orchestrator.guardrail.manage'] }),
    )

    expect(result.created).toBe(false)
    expect(result.review.reviewedByUserId).toBe(otherAdminId)
    expect(result.review.reviewedByName).toBeNull()
    expect(loadUserDisplayNamesMock).not.toHaveBeenCalled()
  })

  it('throws 409 when existing review has a different disposition or note', async () => {
    const em = makeEm({
      id: RUN_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      agentId: 'support.policy_check',
      status: 'ok',
      updatedAt: new Date('2026-12-15T10:00:00.000Z'),
    })
    findOneWithDecryptionMock.mockResolvedValue({
      id: REVIEW_ID,
      agentRunId: RUN_ID,
      disposition: 'acknowledged',
      note: null,
      reviewedBy: USER_ID,
      reviewedAt: new Date('2026-12-15T10:05:00.000Z'),
    })

    await expect(
      acknowledgeRunReviewCommand.execute(
        {
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          agentRunId: RUN_ID,
          userId: USER_ID,
          disposition: 'escalated',
          note: null,
        },
        makeCtx(em),
      ),
    ).rejects.toMatchObject({ status: 409, body: { code: 'run_already_reviewed' } })
  })

  it('throws 409 when run is still running', async () => {
    const em = makeEm({
      id: RUN_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      agentId: 'support.policy_check',
      status: 'running',
      updatedAt: new Date('2026-12-15T10:00:00.000Z'),
    })

    await expect(
      acknowledgeRunReviewCommand.execute(
        {
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          agentRunId: RUN_ID,
          userId: USER_ID,
          disposition: 'acknowledged',
          note: null,
        },
        makeCtx(em),
      ),
    ).rejects.toMatchObject({ status: 409, body: { code: 'run_still_running' } })
  })

  it('throws 409 on stale optimistic-lock updatedAt header', async () => {
    const em = makeEm({
      id: RUN_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      agentId: 'support.policy_check',
      status: 'ok',
      updatedAt: new Date('2026-12-15T10:00:00.000Z'),
    })

    await expect(
      acknowledgeRunReviewCommand.execute(
        {
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          agentRunId: RUN_ID,
          userId: USER_ID,
          disposition: 'acknowledged',
          note: null,
        },
        makeCtx(em, { [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-12-15T09:00:00.000Z' }),
      ),
    ).rejects.toMatchObject({ status: 409 })
  })

  it('handles concurrent unique-constraint race gracefully', async () => {
    const uniqueErr = Object.assign(new Error('duplicate key'), {
      code: '23505',
      constraint: 'agent_run_reviews_run_uq',
    })
    const em = makeEm(
      {
        id: RUN_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        agentId: 'support.policy_check',
        status: 'ok',
        updatedAt: new Date('2026-12-15T10:00:00.000Z'),
      },
      async () => {
        throw uniqueErr
      },
    )
    findOneWithDecryptionMock
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: REVIEW_ID,
        agentRunId: RUN_ID,
        disposition: 'acknowledged',
        note: null,
        reviewedBy: USER_ID,
        reviewedAt: new Date('2026-12-15T10:05:00.000Z'),
      })

    const result = await acknowledgeRunReviewCommand.execute(
      {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        agentRunId: RUN_ID,
        userId: USER_ID,
        disposition: 'acknowledged',
        note: null,
      },
      makeCtx(em),
    )
    expect(result.created).toBe(false)
    expect(afterSuccessMock).not.toHaveBeenCalled()
    expect(emitAgentOrchestratorEventMock).not.toHaveBeenCalled()
  })

  it('throws 404 when run is missing or in another organization', async () => {
    const em = makeEm(null)
    await expect(
      acknowledgeRunReviewCommand.execute(
        {
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          agentRunId: RUN_ID,
          userId: USER_ID,
          disposition: 'acknowledged',
          note: null,
        },
        makeCtx(em),
      ),
    ).rejects.toMatchObject({ status: 404 })
  })

  it('propagates mutation guard errors', async () => {
    runRouteMutationGuardsMock.mockResolvedValue({
      ok: false,
      errorStatus: 423,
      errorBody: { error: 'Locked' },
    })
    const em = makeEm(null)
    await expect(
      acknowledgeRunReviewCommand.execute(
        {
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          agentRunId: RUN_ID,
          userId: USER_ID,
          disposition: 'acknowledged',
          note: null,
        },
        makeCtx(em),
      ),
    ).rejects.toBeInstanceOf(CrudHttpError)
  })
})

describe('run-review-acknowledged-notification-clear subscriber', () => {
  const deleteByGroupKey = jest.fn(async () => 1)
  const deleteBySource = jest.fn(async () => 1)
  const em = { fork: jest.fn() }
  em.fork.mockReturnValue(em)

  const ctx = {
    resolve: jest.fn((name: string) => {
      if (name === 'em') return em
      throw new Error(`Unexpected resolve: ${name}`)
    }),
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
  }

  beforeEach(() => {
    jest.clearAllMocks()
    resolveNotificationServiceMock.mockReturnValue({ deleteByGroupKey, deleteBySource })
  })

  it('keeps grouped notifications when unreviewed runs still remain in both queues', async () => {
    hasUnreviewedRunsForAgentMock.mockResolvedValue(true)

    await handleReviewAcknowledgedNotificationClear(
      { agentRunId: RUN_ID, agentId: 'support.policy_check', tenantId: TENANT_ID, organizationId: ORG_ID },
      ctx,
    )

    expect(deleteByGroupKey).not.toHaveBeenCalled()
    expect(deleteBySource).not.toHaveBeenCalled()
  })

  it('clears needs-review and failure notifications only when needs-review queue drains', async () => {
    hasUnreviewedRunsForAgentMock.mockImplementation(
      async (_em: unknown, _scope: unknown, _agentId: string, facet: string) => facet === 'not-applicable',
    )

    await handleReviewAcknowledgedNotificationClear(
      { agentRunId: RUN_ID, agentId: 'support.policy_check', tenantId: TENANT_ID, organizationId: ORG_ID },
      ctx,
    )

    expect(deleteByGroupKey).toHaveBeenCalledTimes(2)
    expect(deleteByGroupKey).toHaveBeenCalledWith(
      AGENT_RUN_REVIEW_REQUESTED_NOTIFICATION,
      `${AGENT_RUN_REVIEW_REQUESTED_NOTIFICATION}:support.policy_check`,
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(deleteByGroupKey).toHaveBeenCalledWith(
      AGENT_RUN_FAILURE_DETECTED_NOTIFICATION,
      `${AGENT_RUN_FAILURE_DETECTED_NOTIFICATION}:support.policy_check`,
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })

  it('clears not-applicable notifications only when not-applicable queue drains', async () => {
    hasUnreviewedRunsForAgentMock.mockImplementation(
      async (_em: unknown, _scope: unknown, _agentId: string, facet: string) => facet === 'needs-review',
    )

    await handleReviewAcknowledgedNotificationClear(
      { agentRunId: RUN_ID, agentId: 'support.policy_check', tenantId: TENANT_ID, organizationId: ORG_ID },
      ctx,
    )

    expect(deleteByGroupKey).toHaveBeenCalledTimes(1)
    expect(deleteByGroupKey).toHaveBeenCalledWith(
      AGENT_RUN_NOT_APPLICABLE_NOTIFICATION,
      `${AGENT_RUN_NOT_APPLICABLE_NOTIFICATION}:support.policy_check`,
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })

  it('falls back to deleteBySource when deleteByGroupKey is unavailable', async () => {
    resolveNotificationServiceMock.mockReturnValue({ deleteBySource })
    hasUnreviewedRunsForAgentMock.mockResolvedValue(false)

    await handleReviewAcknowledgedNotificationClear(
      { agentRunId: RUN_ID, agentId: 'support.policy_check', tenantId: TENANT_ID, organizationId: ORG_ID },
      ctx,
    )

    expect(deleteBySource).toHaveBeenCalledWith(
      AGENT_RUN_SOURCE_ENTITY_TYPE,
      RUN_ID,
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })
})

describe('Migration20261215143336_agent_orchestrator', () => {
  it('creates and cleanly drops agent_run_reviews with tenant/org index and unique run constraint', () => {
    const queries: string[] = []
    const migration = new Migration20261215143336_agent_orchestrator({} as never, {} as never)
    jest.spyOn(migration, 'addSql').mockImplementation((sql) => {
      queries.push(String(sql))
    })

    migration.up()
    expect(queries).toHaveLength(3)
    expect(queries[0]).toContain('create table "agent_run_reviews"')
    expect(queries[1]).toContain('create index "agent_run_reviews_tenant_org_idx"')
    expect(queries[2]).toContain('add constraint "agent_run_reviews_run_uq" unique ("tenant_id", "organization_id", "agent_run_id")')

    queries.length = 0
    migration.down()
    expect(queries).toEqual(['drop table if exists "agent_run_reviews" cascade;'])
  })
})
