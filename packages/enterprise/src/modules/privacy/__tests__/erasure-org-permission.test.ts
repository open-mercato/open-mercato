import crypto from 'node:crypto'
import type { AwilixContainer } from 'awilix'
import { asValue, createContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { RoleAcl, User, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { getRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import {
  DATA_EXIT_SUBJECT_SERVICE_DI_KEY,
  type DataExitSubjectActor,
  type DataExitSubjectRunSummary,
  type DataExitSubjectService,
} from '../../../lib/data-exit-subject-contract'
import { createDataExitSubjectErasureDelegate } from '../../data_exit/lib/subjectErasureDelegate'
import { buildSubjectPrivacyRegistry } from '../../data_exit/lib/subjectRegistry'
import type { DataExitRun } from '../../data_exit/data/entities'
import { PrivacyRequest, PrivacyRequestAction, PrivacyRequestEvent } from '../data/entities'
import { createPrivacyRequestService } from '../lib/requestService'
import { POST as approveRoutePost } from '../api/requests/[id]/actions/approve/route'
import { POST as retryRoutePost } from '../api/requests/[id]/actions/retry/route'
import { POST as previewRoutePost } from '../api/requests/[id]/actions/preview/route'
import { POST as reviewRoutePost } from '../api/requests/[id]/actions/review/route'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/request-scope', () => ({
  ...jest.requireActual<typeof import('@open-mercato/shared/lib/di/request-scope')>('@open-mercato/shared/lib/di/request-scope'),
  getRequestScopeContainer: jest.fn(),
}))
jest.mock('../events', () => ({ emitPrivacyEvent: jest.fn(async () => undefined) }))
jest.mock('../../data_exit/events', () => ({ emitDataExitEvent: jest.fn(async () => undefined) }))
jest.mock('../../data_exit/lib/subjectAudit', () => ({
  recordSubjectDsrAction: jest.fn(async () => undefined),
  recordSubjectErasureDsrAction: jest.fn(async () => undefined),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn((em: { findOne: Function }, entity: unknown, where: unknown, opts?: unknown) =>
    em.findOne(entity, where, opts),
  ),
  findWithDecryption: jest.fn((em: { find: Function }, entity: unknown, where: unknown, opts?: unknown) =>
    em.find(entity, where, opts),
  ),
  findAndCountWithDecryption: jest.fn((em: { findAndCount: Function }, entity: unknown, where: unknown, opts?: unknown) =>
    em.findAndCount(entity, where, opts),
  ),
}))
jest.mock('@open-mercato/queue', () => ({
  createModuleQueue: jest.fn(() => ({ enqueue: jest.fn(async () => undefined) })),
}))

const TENANT_ID = '00000000-0000-4000-8000-000000000001'
const ORG_A = '00000000-0000-4000-8000-00000000000a'
const ORG_B = '00000000-0000-4000-8000-00000000000b'
const REQUESTER_ID = '00000000-0000-4000-8000-000000000011'
const APPROVER_ID = '00000000-0000-4000-8000-000000000022'
const ROLE_SHARED = '00000000-0000-4000-8000-000000000091'
const ROLE_DELETE = '00000000-0000-4000-8000-000000000092'
const PERSON_ID = '00000000-0000-4000-8000-000000000101'
const RUN_ID = '00000000-0000-4000-8000-000000000201'

function createInMemoryEm(deleteOrgScope: string[]) {
  const tables = new Map<unknown, Array<Record<string, unknown>>>([
    [PrivacyRequest, []],
    [PrivacyRequestAction, []],
    [PrivacyRequestEvent, []],
    [Organization, [
      { id: ORG_A, tenant: TENANT_ID, ancestorIds: [], deletedAt: null },
      { id: ORG_B, tenant: TENANT_ID, ancestorIds: [], deletedAt: null },
    ]],
    [User, [{ id: APPROVER_ID, tenantId: TENANT_ID, organizationId: ORG_A, deletedAt: null }]],
    [UserRole, [
      { user: APPROVER_ID, role: { id: ROLE_SHARED, tenantId: TENANT_ID, deletedAt: null }, deletedAt: null },
      { user: APPROVER_ID, role: { id: ROLE_DELETE, tenantId: TENANT_ID, deletedAt: null }, deletedAt: null },
    ]],
    [RoleAcl, [
      {
        role: ROLE_SHARED,
        tenantId: TENANT_ID,
        deletedAt: null,
        isSuperAdmin: false,
        featuresJson: [
          'privacy.requests.view',
          'privacy.requests.execute',
          'data_exit.subject_erasure_approve',
        ],
        organizationsJson: [ORG_A, ORG_B],
      },
      {
        role: ROLE_DELETE,
        tenantId: TENANT_ID,
        deletedAt: null,
        isSuperAdmin: false,
        featuresJson: ['data_exit.subject_delete'],
        organizationsJson: deleteOrgScope,
      },
    ]],
  ])

  function matchesWhere(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
    for (const [key, cond] of Object.entries(where)) {
      if (key === '$or' && Array.isArray(cond)) {
        if (!cond.some((sub) => matchesWhere(row, sub as Record<string, unknown>))) return false
        continue
      }
      const val = row[key]
      if (cond === null) {
        if (val !== null && val !== undefined) return false
      } else if (typeof cond === 'object' && cond !== null && !(cond instanceof Date)) {
        const obj = cond as Record<string, unknown>
        if ('$ne' in obj && val === obj.$ne) return false
        if ('$in' in obj && Array.isArray(obj.$in)) {
          const unwrapped = typeof val === 'object' && val !== null && 'id' in (val as Record<string, unknown>)
            ? (val as Record<string, unknown>).id
            : val
          if (!obj.$in.includes(unwrapped)) return false
        } else if (typeof val === 'object' && val !== null) {
          if (!matchesWhere(val as Record<string, unknown>, obj)) return false
        }
      } else if (val !== cond) {
        return false
      }
    }
    return true
  }

  const connection = {
    execute: jest.fn(async (sql: string, params: string[]) => {
      const orgs = (tables.get(Organization) ?? []).filter(
        (row) => row.tenant === params[0] && row.deletedAt == null,
      )
      if (sql.includes('and id = ?') && params[1]) {
        return orgs.filter((row) => row.id === params[1])
      }
      return orgs
    }),
  }

  const em: Record<string, unknown> = {
    tables,
    fork: () => em,
    execute: jest.fn(async () => []),
    getConnection: () => connection,
    transactional: async <T>(fn: (tx: unknown) => Promise<T>) => fn(em),
    create: (EntityClass: new () => Record<string, unknown>, data: Record<string, unknown>) =>
      Object.assign(new EntityClass(), {
        createdAt: new Date('2026-12-26T10:00:00Z'),
        updatedAt: new Date('2026-12-26T10:00:00Z'),
        ...data,
        ...(EntityClass === PrivacyRequestEvent && !data.id ? { id: crypto.randomUUID() } : {}),
      }),
    persist: (entity: Record<string, unknown>) => {
      const list = tables.get(entity.constructor) ?? []
      if (!list.includes(entity)) list.push(entity)
      tables.set(entity.constructor, list)
    },
    flush: jest.fn(async () => undefined),
    findOne: jest.fn(async (EntityClass: unknown, where: Record<string, unknown>) => {
      const list = tables.get(EntityClass) ?? []
      return list.find((row) => matchesWhere(row, where)) ?? null
    }),
    find: jest.fn(async (EntityClass: unknown, where: Record<string, unknown>) => {
      const list = tables.get(EntityClass) ?? []
      return list.filter((row) => matchesWhere(row, where))
    }),
  }

  return em as unknown as EntityManager & { tables: Map<unknown, Array<Record<string, unknown>>> }
}

function setupPrivacyRouteHarness(deleteOrgScope: string[]) {
  const em = createInMemoryEm(deleteOrgScope)
  const rbacService = new RbacService(em, undefined, {
    resolveAncestorIds: async () => [],
  })

  const runsById = new Map<string, DataExitSubjectRunSummary>()
  const subjectService: DataExitSubjectService = {
    getCapabilities: jest.fn(async () => ({
      available: true,
      actions: { export: true, anonymize: true, hard_delete: true },
      requireTwoPersonErasureApproval: true,
    })),
    resolveSubjects: jest.fn(async () => ({ subjects: [], unmatchedKinds: [], scanIncomplete: false })),
    previewAction: jest.fn(async (_actor, input) => ({
      planReference: 'plan-hard-delete',
      planDigest: 'digest-hard-delete',
      action: input.action,
      scope: input.scope,
      subjects: input.subjects,
      modules: [],
      retainedCategories: [],
      blockers: [],
      totals: { records: 1, files: 0, bytes: 0 },
      requiresIndependentApproval: true,
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    })),
    verifyPlanReference: jest.fn(async (_actor, input) => ({
      planReference: input.planReference,
      planDigest: 'digest-hard-delete',
      action: input.expectedAction ?? 'hard_delete',
      scope: input.scope,
      subjects: input.subjects,
      modules: [],
      retainedCategories: [],
      blockers: [],
      totals: { records: 1, files: 0, bytes: 0 },
      requiresIndependentApproval: true,
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    })),
    admitAction: jest.fn(),
    findRunByOriginKey: jest.fn(async () => null),
    getRunStatus: jest.fn(async (_actor, _scope, runId) => runsById.get(runId) ?? null),
    approveRun: jest.fn(async (_actor, input) => {
      const existing = runsById.get(input.runId)!
      const updated = { ...existing, status: 'queued' as const }
      runsById.set(input.runId, updated)
      return updated
    }),
    retryRun: jest.fn(async (_actor, input) => {
      const existing = runsById.get(input.runId)!
      const updated = { ...existing, status: 'queued' as const }
      runsById.set(input.runId, updated)
      return updated
    }),
  }

  let service!: ReturnType<typeof createPrivacyRequestService>
  const container = {
    hasRegistration: (key: string) =>
      key === DATA_EXIT_SUBJECT_SERVICE_DI_KEY ||
      key === 'rbacService' ||
      key === 'em' ||
      key === 'privacyRequestService',
    resolve: (key: string, opts?: { allowUnregistered?: boolean }) => {
      if (key === DATA_EXIT_SUBJECT_SERVICE_DI_KEY) return subjectService
      if (key === 'rbacService') return rbacService
      if (key === 'em') return em
      if (key === 'privacyRequestService') return service
      if (opts?.allowUnregistered) return undefined
      throw new Error(`Unexpected resolve: ${key}`)
    },
  } as unknown as AwilixContainer

  service = createPrivacyRequestService({ container, em })
  jest.mocked(getRequestScopeContainer).mockReturnValue(container)
  jest.mocked(getAuthFromRequest).mockResolvedValue({
    sub: APPROVER_ID,
    tenantId: TENANT_ID,
    orgId: ORG_A,
    isApiKey: false,
  })

  return { em, rbacService, subjectService, runsById, service, container }
}

function seedOrgBRequest(
  em: ReturnType<typeof createInMemoryEm>,
  runsById: Map<string, DataExitSubjectRunSummary>,
  overrides: {
    id?: string
    organizationId?: string | null
    state?: string
    linkedRunId?: string | null
    linkedRunStatus?: string | null
    linkedRunAction?: 'hard_delete' | 'anonymize' | 'export' | null
  } = {},
) {
  const id = overrides.id ?? crypto.randomUUID()
  const now = new Date('2026-12-26T10:00:00Z')
  const organizationId = overrides.organizationId === undefined ? ORG_B : overrides.organizationId
  const row = {
    id,
    receipt: `PRV-${id.slice(0, 4).toUpperCase()}-1111-2222`,
    tenantId: TENANT_ID,
    organizationId,
    requestedRight: 'removal',
    source: 'staff_api',
    requesterActorKind: 'external',
    recorderActorKind: 'staff',
    recordedByUserId: REQUESTER_ID,
    identityAssuranceState: 'staff_verified',
    verifiedSubject: { kind: 'customers:person', id: PERSON_ID },
    state: overrides.state ?? 'in_review',
    linkedRunId: overrides.linkedRunId ?? null,
    linkedRunStatus: overrides.linkedRunStatus ?? null,
    linkedRunAction: overrides.linkedRunAction ?? null,
    appliedDestructiveEffect: false,
    receivedAt: now,
    reviewTargetAt: now,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  }
  em.tables.get(PrivacyRequest)!.push(row)

  if (row.linkedRunId && row.linkedRunAction) {
    runsById.set(row.linkedRunId, {
      runId: row.linkedRunId,
      kind: row.linkedRunAction === 'hard_delete' ? 'subject_delete' : 'subject_anonymize',
      action: row.linkedRunAction,
      status: (row.linkedRunStatus ?? 'pending_approval') as DataExitSubjectRunSummary['status'],
      tenantId: TENANT_ID,
      organizationId,
      originKey: `privacy:${id}:attempt-1`,
      progressJobId: null,
      requiresIndependentApproval: row.linkedRunStatus === 'pending_approval',
      appliedEffects: false,
      archiveExpired: false,
      retentionExpiresAt: null,
      createdAt: now.toISOString(),
      finishedAt: null,
      errorCode: null,
      retryable: row.linkedRunStatus === 'incomplete',
    })
  }
  return row
}

describe('privacy erasure organization-scoped permissions (#13934)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('refuses cross-org approve, retry, preview, and review (403) when caller holds data_exit.subject_delete only in org A for a request in org B', async () => {
    const { em, subjectService, runsById } = setupPrivacyRouteHarness([ORG_A])

    const pendingReq = seedOrgBRequest(em, runsById, {
      state: 'pending_approval',
      linkedRunId: RUN_ID,
      linkedRunStatus: 'pending_approval',
      linkedRunAction: 'hard_delete',
    })
    const incompleteRunId = '00000000-0000-4000-8000-000000000202'
    const incompleteReq = seedOrgBRequest(em, runsById, {
      state: 'attention_required',
      linkedRunId: incompleteRunId,
      linkedRunStatus: 'incomplete',
      linkedRunAction: 'hard_delete',
    })
    const previewReq = seedOrgBRequest(em, runsById, { state: 'in_review' })

    const approveRes = await approveRoutePost(
      new Request(`https://app.example.com/api/privacy/requests/${pendingReq.id}/actions/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: RUN_ID, approvalProof: 'v1.proof.sig' }),
      }),
      { params: Promise.resolve({ id: pendingReq.id }) },
    )
    expect(approveRes.status).toBe(403)
    await expect(approveRes.json()).resolves.toMatchObject({ code: 'approval_forbidden' })
    expect(subjectService.approveRun).not.toHaveBeenCalled()

    const retryRes = await retryRoutePost(
      new Request(`https://app.example.com/api/privacy/requests/${incompleteReq.id}/actions/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: incompleteRunId }),
      }),
      { params: Promise.resolve({ id: incompleteReq.id }) },
    )
    expect(retryRes.status).toBe(403)
    await expect(retryRes.json()).resolves.toMatchObject({ code: 'forbidden' })
    expect(subjectService.retryRun).not.toHaveBeenCalled()

    const previewRes = await previewRoutePost(
      new Request(`https://app.example.com/api/privacy/requests/${previewReq.id}/actions/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'hard_delete' }),
      }),
      { params: Promise.resolve({ id: previewReq.id }) },
    )
    expect(previewRes.status).toBe(403)
    await expect(previewRes.json()).resolves.toMatchObject({
      code: 'forbidden',
      missingFeature: 'data_exit.subject_delete',
    })
    expect(subjectService.previewAction).not.toHaveBeenCalled()

    const reviewRes = await reviewRoutePost(
      new Request(`https://app.example.com/api/privacy/requests/${previewReq.id}/actions/review`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-om-expected-updated-at': previewReq.updatedAt.toISOString(),
        },
        body: JSON.stringify({ action: 'hard_delete', planReference: 'plan-hard-delete' }),
      }),
      { params: Promise.resolve({ id: previewReq.id }) },
    )
    expect(reviewRes.status).toBe(403)
    await expect(reviewRes.json()).resolves.toMatchObject({
      code: 'forbidden',
      missingFeature: 'data_exit.subject_delete',
    })
    expect(subjectService.verifyPlanReference).not.toHaveBeenCalled()
  })

  it('allows approve, retry, and preview from org A when caller holds data_exit.subject_delete in org B (even without holding it in org A)', async () => {
    const { em, subjectService, runsById } = setupPrivacyRouteHarness([ORG_B])

    const pendingReq = seedOrgBRequest(em, runsById, {
      state: 'pending_approval',
      linkedRunId: RUN_ID,
      linkedRunStatus: 'pending_approval',
      linkedRunAction: 'hard_delete',
    })
    const incompleteRunId = '00000000-0000-4000-8000-000000000203'
    const incompleteReq = seedOrgBRequest(em, runsById, {
      state: 'attention_required',
      linkedRunId: incompleteRunId,
      linkedRunStatus: 'incomplete',
      linkedRunAction: 'hard_delete',
    })
    const previewReq = seedOrgBRequest(em, runsById, { state: 'in_review' })

    const approveRes = await approveRoutePost(
      new Request(`https://app.example.com/api/privacy/requests/${pendingReq.id}/actions/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: RUN_ID, approvalProof: 'v1.proof.sig' }),
      }),
      { params: Promise.resolve({ id: pendingReq.id }) },
    )
    expect(approveRes.status).toBe(200)
    expect(subjectService.approveRun).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: APPROVER_ID,
        organizationId: ORG_B,
        features: expect.arrayContaining(['data_exit.subject_delete', 'data_exit.subject_erasure_approve']),
      }),
      expect.objectContaining({
        scope: { tenantId: TENANT_ID, organizationId: ORG_B },
        runId: RUN_ID,
      }),
    )

    const retryRes = await retryRoutePost(
      new Request(`https://app.example.com/api/privacy/requests/${incompleteReq.id}/actions/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: incompleteRunId }),
      }),
      { params: Promise.resolve({ id: incompleteReq.id }) },
    )
    expect(retryRes.status).toBe(200)
    expect(subjectService.retryRun).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: APPROVER_ID,
        organizationId: ORG_B,
        features: expect.arrayContaining(['data_exit.subject_delete']),
      }),
      expect.objectContaining({
        scope: { tenantId: TENANT_ID, organizationId: ORG_B },
        runId: incompleteRunId,
      }),
    )

    const previewRes = await previewRoutePost(
      new Request(`https://app.example.com/api/privacy/requests/${previewReq.id}/actions/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'hard_delete' }),
      }),
      { params: Promise.resolve({ id: previewReq.id }) },
    )
    expect(previewRes.status).toBe(200)
    expect(subjectService.previewAction).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: APPROVER_ID,
        organizationId: ORG_B,
        features: expect.arrayContaining(['data_exit.subject_delete']),
      }),
      expect.objectContaining({
        scope: { tenantId: TENANT_ID, organizationId: ORG_B },
        action: 'hard_delete',
      }),
    )
  })

  it('refuses org-A-only delete grants on tenant-wide (organizationId: null) requests', async () => {
    const { em, service, subjectService, runsById } = setupPrivacyRouteHarness([ORG_A])
    // Grant view/execute/approve tenant-wide while keeping data_exit.subject_delete scoped only to ORG_A
    const sharedGrant = em.tables.get(RoleAcl)!.find((row) => row.role === ROLE_SHARED)!
    sharedGrant.organizationsJson = null
    const tenantWideReq = seedOrgBRequest(em, runsById, {
      organizationId: null,
      state: 'pending_approval',
      linkedRunId: RUN_ID,
      linkedRunStatus: 'pending_approval',
      linkedRunAction: 'hard_delete',
    })

    const callerActor: DataExitSubjectActor = {
      userId: APPROVER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_A,
      isSuperAdmin: false,
      features: [
        'privacy.requests.view',
        'privacy.requests.execute',
        'data_exit.subject_erasure_approve',
        'data_exit.subject_delete',
      ],
      allowedOrganizationIds: null,
      isApiKey: false,
    }

    await expect(
      service.approveLinkedRun({
        actor: callerActor,
        requestId: tenantWideReq.id,
        runId: RUN_ID,
        approvalProof: 'v1.proof.sig',
      }),
    ).rejects.toMatchObject({ code: 'approval_forbidden', status: 403 })
    expect(subjectService.approveRun).not.toHaveBeenCalled()

    // Even when caller's actor.organizationId is also null (merged ACL across orgs), confirmAction refuses org-A-only delete grants on tenant-wide requests
    const reviewToken = 'tenant-wide-review-token'
    const tokenHash = crypto.createHash('sha256').update(reviewToken, 'utf8').digest('hex')
    em.tables.get(PrivacyRequestAction)!.push({
      id: crypto.randomUUID(),
      requestId: tenantWideReq.id,
      attemptId: crypto.randomUUID(),
      tenantId: TENANT_ID,
      organizationId: null,
      actorUserId: APPROVER_ID,
      actorIsApiKey: false,
      action: 'hard_delete',
      targetSubject: { kind: 'customers:person', id: PERSON_ID },
      requestVersion: tenantWideReq.updatedAt.toISOString(),
      planReference: 'plan-hard-delete',
      planDigest: 'digest-hard-delete',
      reviewTokenHash: tokenHash,
      confirmationPhrase: 'DELETE',
      requiresIndependentApproval: true,
      confirmationState: 'reviewed',
      consumedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: tenantWideReq.createdAt,
      updatedAt: tenantWideReq.updatedAt,
    })
    await expect(
      service.confirmAction({
        actor: { ...callerActor, organizationId: null },
        requestId: tenantWideReq.id,
        reviewToken,
        confirmation: 'DELETE',
        expectedUpdatedAt: tenantWideReq.updatedAt.toISOString(),
      }),
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 })
    expect(subjectService.admitAction).not.toHaveBeenCalled()
  })

  it('enforces scope-organization RBAC inside data_exit subjectErasureDelegate as defense in depth', async () => {
    const now = new Date('2026-12-26T10:00:00Z')
    const em = createInMemoryEm([ORG_A])
    const rbacService = new RbacService(em, undefined, { resolveAncestorIds: async () => [] })

    const pendingRun = {
      id: RUN_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_B,
      kind: 'subject_delete',
      erasurePolicy: 'strict',
      status: 'pending_approval',
      requestedByUserId: REQUESTER_ID,
      approvalExpiresAt: new Date(now.getTime() + 60_000),
      subjectRequest: { subjects: [{ kind: 'customers:person', id: PERSON_ID }] },
      subjectKeys: [`subject:customers:person:${PERSON_ID}`],
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    } as unknown as DataExitRun

    const incompleteRun = {
      ...pendingRun,
      id: '00000000-0000-4000-8000-000000000209',
      status: 'incomplete',
    } as unknown as DataExitRun

    const runMap = new Map<string, DataExitRun>([
      [pendingRun.id, pendingRun],
      [incompleteRun.id, incompleteRun],
    ])
    const baseFindOne = em.findOne as jest.Mock
    em.findOne = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (typeof where.id === 'string' && runMap.has(where.id)) {
        return runMap.get(where.id)!
      }
      return baseFindOne(entity, where)
    }) as unknown as EntityManager['findOne']

    const enqueue = jest.fn(async () => undefined)
    const registry = buildSubjectPrivacyRegistry([
      {
        id: 'customers',
        privacy: {
          dataClasses: [
            {
              id: 'customers.people',
              subjectKinds: ['customers:person'],
              tables: ['customer_entities'],
              handler: 'customersPrivacyHandler',
              eraseMode: 'delete',
              erasePhase: 'root',
              capabilities: ['export', 'erase'],
            },
          ],
        },
      },
    ])

    const container = createContainer().register({
      em: asValue(em),
      rbacService: asValue(rbacService),
      moduleConfigService: asValue({ getRecord: async () => ({ value: true }) }),
      customersPrivacyHandler: asValue({
        exportSubject: async () => ({ sections: [] }),
        eraseSubject: async () => ({
          deleted: 1,
          anonymized: 0,
          retained: [],
          blockers: [],
          touched: [],
          filesToDelete: [],
        }),
      }),
    })

    const delegate = createDataExitSubjectErasureDelegate({
      em,
      container,
      enqueue,
      now: () => now,
      secret: 'org-scope-delegate-secret',
      registry,
    })

    // Actor loaded in ORG_A carries data_exit.subject_delete from ORG_A, but target scope is ORG_B
    const staleOrgAActor: DataExitSubjectActor = {
      userId: APPROVER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_A,
      isSuperAdmin: false,
      features: ['data_exit.subject_erasure_approve', 'data_exit.subject_delete'],
      allowedOrganizationIds: [ORG_A, ORG_B],
      isApiKey: false,
    }
    const orgBScope = { tenantId: TENANT_ID, organizationId: ORG_B }

    await expect(
      delegate.approveRun(staleOrgAActor, { scope: orgBScope, runId: pendingRun.id, approvalProof: 'v1.proof.sig' }),
    ).rejects.toMatchObject({ code: 'approval_forbidden', status: 403 })

    await expect(
      delegate.retryRun(staleOrgAActor, { scope: orgBScope, runId: incompleteRun.id }),
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 })

    await expect(
      delegate.previewErasure(staleOrgAActor, {
        scope: orgBScope,
        action: 'hard_delete',
        subjects: [{ kind: 'customers:person', id: PERSON_ID }],
      }),
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 })

    await expect(
      delegate.getRunStatus!(staleOrgAActor, orgBScope, pendingRun.id),
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 })

    // Without rbacService registered, cross-org actors must fail closed rather than trust org-A features
    const containerWithoutRbac = createContainer().register({
      em: asValue(em),
      moduleConfigService: asValue({ getRecord: async () => ({ value: true }) }),
      customersPrivacyHandler: asValue({
        exportSubject: async () => ({ sections: [] }),
        eraseSubject: async () => ({
          deleted: 1,
          anonymized: 0,
          retained: [],
          blockers: [],
          touched: [],
          filesToDelete: [],
        }),
      }),
    })
    const delegateWithoutRbac = createDataExitSubjectErasureDelegate({
      em,
      container: containerWithoutRbac,
      enqueue,
      now: () => now,
      secret: 'org-scope-delegate-secret',
      registry,
    })
    await expect(
      delegateWithoutRbac.approveRun(staleOrgAActor, {
        scope: orgBScope,
        runId: pendingRun.id,
        approvalProof: 'v1.proof.sig',
      }),
    ).rejects.toMatchObject({ code: 'approval_forbidden', status: 403 })

    expect(enqueue).not.toHaveBeenCalled()
  })
})
