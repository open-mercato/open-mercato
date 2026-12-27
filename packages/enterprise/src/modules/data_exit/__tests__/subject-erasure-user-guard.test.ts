import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import { Role, RoleAcl, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import * as apiContextMod from '../lib/apiContext'
import { createDataExitSubjectErasureDelegate } from '../lib/subjectErasureDelegate'
import * as subjectErasureServiceMod from '../lib/subjectErasureService'
import { createDataExitSubjectErasureService } from '../lib/subjectErasureService'
import {
  assertOperatorCanEraseAuthUserTargets,
  extractAuthUserTargetIds,
  verifyWorkerAuthUserErasureTargets,
} from '../lib/subjectErasureUserGuard'
import { buildSubjectPrivacyRegistry } from '../lib/subjectRegistry'
import { POST as previewPost } from '../api/subjects/erasure/preview/route'
import { POST as submitPost } from '../api/subjects/erasure/route'
import { POST as batchPreviewPost } from '../api/subjects/erasure/batch/preview/route'
import { POST as batchSubmitPost } from '../api/subjects/erasure/batch/route'
import { POST as approvalPreviewPost } from '../api/runs/[id]/approval-preview/route'
import { POST as approvePost } from '../api/runs/[id]/approve/route'
import { POST as cancelPost } from '../api/runs/[id]/cancel/route'
import { POST as rejectPost } from '../api/runs/[id]/reject/route'
import { POST as retryPost } from '../api/runs/[id]/retry/route'
import { executeSubjectErasure } from '../lib/subjectErasureExecutor'
import type { DataExitRun, DataExitRunItem } from '../data/entities'
import type { DataExitSubjectActor } from '../../../lib/data-exit-subject-contract'

jest.mock('../lib/subjectAudit', () => ({
  recordSubjectDsrAction: jest.fn(async () => undefined),
  recordSubjectErasureDsrAction: jest.fn(async () => undefined),
}))
jest.mock('../events', () => ({
  emitDataExitEvent: jest.fn(async () => undefined),
}))

const TENANT_A = '00000000-0000-4000-8000-000000000001'
const TENANT_B = '00000000-0000-4000-8000-000000000002'
const ORG_A = '00000000-0000-4000-8000-000000000011'
const ORG_A_CHILD = '00000000-0000-4000-8000-000000000012'
const ORG_B = '00000000-0000-4000-8000-000000000013'

const ORG_ADMIN_ID = '00000000-0000-4000-8000-000000000101'
const SECOND_ORG_ADMIN_ID = '00000000-0000-4000-8000-000000000102'
const SUPERADMIN_ACTOR_ID = '00000000-0000-4000-8000-000000000103'
const MIXED_ROLE_ADMIN_ID = '00000000-0000-4000-8000-000000000104'
const SUPERADMIN_API_KEY_ID = '00000000-0000-4000-8000-000000000105'
const UNOWNED_API_KEY_ID = '00000000-0000-4000-8000-000000000106'
const DEMOTED_GLOBAL_USER_ID = '00000000-0000-4000-8000-000000000107'

const TARGET_SUPERADMIN_IN_ORG_A = '00000000-0000-4000-8000-000000000201'
const TARGET_SUPERADMIN_ORGLESS = '00000000-0000-4000-8000-000000000202'
const TARGET_USER_ORG_A = '00000000-0000-4000-8000-000000000203'
const TARGET_USER_ORG_A_CHILD = '00000000-0000-4000-8000-000000000204'
const TARGET_USER_ORG_B = '00000000-0000-4000-8000-000000000205'
const TARGET_USER_ORGLESS = '00000000-0000-4000-8000-000000000206'
const TARGET_USER_TENANT_B = '00000000-0000-4000-8000-000000000207'
const SUPERADMIN_ROLE_ID = '00000000-0000-4000-8000-000000000301'
const RUN_ID = '00000000-0000-4000-8000-000000000401'

function buildRegistry() {
  return buildSubjectPrivacyRegistry([
    {
      id: 'auth',
      privacy: {
        dataClasses: [
          {
            id: 'auth.users',
            subjectKinds: ['auth:user'],
            tables: ['users'],
            handler: 'authPrivacyHandler',
            eraseMode: 'delete',
            erasePhase: 'root',
            capabilities: ['export', 'erase'],
          },
        ],
      },
    },
  ])
}

type UserFixture = {
  id: string
  tenantId: string | null
  organizationId: string | null
  directSuperAdmin?: boolean
  roleSuperAdmin?: boolean
}

function createGuardHarness(options: {
  requireApproval?: boolean
  omitRbac?: boolean
  users?: UserFixture[]
} = {}) {
  const now = new Date('2026-12-26T15:00:00.000Z')
  const users = new Map<string, UserFixture>()
  const defaultUsers: UserFixture[] = [
    { id: ORG_ADMIN_ID, tenantId: TENANT_A, organizationId: ORG_A },
    { id: SECOND_ORG_ADMIN_ID, tenantId: TENANT_A, organizationId: ORG_A },
    { id: SUPERADMIN_ACTOR_ID, tenantId: TENANT_A, organizationId: null, directSuperAdmin: true },
    { id: MIXED_ROLE_ADMIN_ID, tenantId: TENANT_A, organizationId: ORG_A },
    { id: DEMOTED_GLOBAL_USER_ID, tenantId: null, organizationId: null },
    { id: TARGET_SUPERADMIN_IN_ORG_A, tenantId: TENANT_A, organizationId: ORG_A, directSuperAdmin: true },
    { id: TARGET_SUPERADMIN_ORGLESS, tenantId: TENANT_A, organizationId: null, roleSuperAdmin: true },
    { id: TARGET_USER_ORG_A, tenantId: TENANT_A, organizationId: ORG_A },
    { id: TARGET_USER_ORG_A_CHILD, tenantId: TENANT_A, organizationId: ORG_A_CHILD },
    { id: TARGET_USER_ORG_B, tenantId: TENANT_A, organizationId: ORG_B },
    { id: TARGET_USER_ORGLESS, tenantId: TENANT_A, organizationId: null },
    { id: TARGET_USER_TENANT_B, tenantId: TENANT_B, organizationId: ORG_B },
  ]
  for (const fixture of options.users ?? defaultUsers) {
    users.set(fixture.id, fixture)
  }

  const runs = new Map<string, DataExitRun>()
  let runSeq = 0

  const execute = jest.fn(async (sql: string, params?: unknown[]) => {
    if (sql.includes('from organizations') && params?.[0] === TENANT_A) {
      return [
        { id: ORG_A, ancestorIds: [] },
        { id: ORG_A_CHILD, ancestorIds: [ORG_A] },
        { id: ORG_B, ancestorIds: [] },
      ]
    }
    if (sql.includes('from api_keys') && (params?.[0] === SUPERADMIN_API_KEY_ID || params?.[0] === UNOWNED_API_KEY_ID)) {
      return [{ tenantId: TENANT_A, organizationId: ORG_A }]
    }
    return []
  })

  const findOne = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
    if (entity === User && typeof where.id === 'string') {
      return users.get(where.id) ?? null
    }
    if (entity === UserAcl && typeof where.user === 'string') {
      const target = users.get(where.user)
      if (target?.directSuperAdmin && where.isSuperAdmin === true && where.tenantId === target.tenantId) {
        return { user: target.id, tenantId: target.tenantId, isSuperAdmin: true, deletedAt: null }
      }
      return null
    }
    if (entity === RoleAcl) {
      const roleFilter = where.role as { $in?: string[] } | string | undefined
      const matchesRole =
        roleFilter === SUPERADMIN_ROLE_ID ||
        (typeof roleFilter === 'object' && roleFilter?.$in?.includes(SUPERADMIN_ROLE_ID))
      if (matchesRole && where.isSuperAdmin === true && where.tenantId === TENANT_A) {
        return { role: SUPERADMIN_ROLE_ID, tenantId: TENANT_A, isSuperAdmin: true, deletedAt: null }
      }
      return null
    }
    if (typeof where.id === 'string') {
      const hit = runs.get(where.id)
      if (!hit) return null
      if (where.deletedAt === null && hit.deletedAt) return null
      return hit
    }
    if (typeof where.originKey === 'string') {
      for (const run of runs.values()) {
        if (run.originKey === where.originKey && run.tenantId === where.tenantId && !run.deletedAt) {
          return run
        }
      }
    }
    return null
  })

  const find = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
    if (entity === UserRole && typeof where.user === 'string') {
      const target = users.get(where.user)
      if (target?.roleSuperAdmin) {
        return [{ user: target.id, role: { id: SUPERADMIN_ROLE_ID, tenantId: target.tenantId, deletedAt: null } }]
      }
      return []
    }
    if (entity === Role) return []
    return Array.from(runs.values())
  })

  const makeManager = () => ({
    execute,
    getConnection: () => ({ execute }),
    findOne,
    find,
    create: jest.fn((_entity: unknown, props: Record<string, unknown>) => {
      runSeq += 1
      const id = `00000000-0000-4000-8000-00000000${String(600 + runSeq).padStart(4, '0')}`
      return {
        id,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        ...props,
      } as unknown as DataExitRun
    }),
    persist: jest.fn((entity: DataExitRun) => {
      runs.set(entity.id, entity)
    }),
    flush: jest.fn(async () => undefined),
  })

  const txManager = makeManager()
  const em = {
    ...txManager,
    fork: () => ({
      ...txManager,
      transactional: async <T>(cb: (tx: typeof txManager) => Promise<T>) => cb(txManager),
    }),
    transactional: async <T>(cb: (tx: typeof txManager) => Promise<T>) => cb(txManager),
  } as unknown as EntityManager

  const rbacService = {
    loadAcl: jest.fn(async (userId: string) => {
      if (userId === SUPERADMIN_ACTOR_ID) {
        return { isSuperAdmin: true, features: ['*'], organizations: null }
      }
      if (userId === `api_key:${SUPERADMIN_API_KEY_ID}`) {
        return { isSuperAdmin: true, features: ['*'], organizations: [ORG_A] }
      }
      if (userId === `api_key:${UNOWNED_API_KEY_ID}`) {
        return {
          isSuperAdmin: false,
          features: ['data_exit.view', 'data_exit.subject_anonymize', 'data_exit.subject_delete'],
          organizations: [ORG_A],
        }
      }
      if (userId === DEMOTED_GLOBAL_USER_ID) {
        return {
          isSuperAdmin: false,
          features: ['data_exit.view', 'data_exit.subject_anonymize'],
          organizations: null,
        }
      }
      if (userId === MIXED_ROLE_ADMIN_ID) {
        return {
          isSuperAdmin: false,
          features: ['customers.view', 'data_exit.view', 'data_exit.subject_anonymize', 'data_exit.subject_delete'],
          organizations: null,
        }
      }
      return {
        isSuperAdmin: false,
        features: [
          'data_exit.view',
          'data_exit.subject_anonymize',
          'data_exit.subject_delete',
          'data_exit.subject_erasure_approve',
          'auth.users.delete',
        ],
        organizations: [ORG_A],
      }
    }),
    resolveFeatureOrganizationAccess: jest.fn(async (userId: string) => {
      if (userId === SUPERADMIN_ACTOR_ID) {
        return {
          unrestricted: true,
          filterOrganizationIds: (orgs: Array<{ id: string }>) => orgs.map((o) => o.id),
        }
      }
      return {
        unrestricted: false,
        filterOrganizationIds: (orgs: Array<{ id: string; ancestorIds?: string[] | null }>) =>
          orgs
            .filter((o) => o.id === ORG_A || Boolean(o.ancestorIds?.includes(ORG_A)))
            .map((o) => o.id),
      }
    }),
  }

  const eraseSpy = jest.fn(async () => ({
    deleted: 0,
    anonymized: 1,
    retained: [],
    blockers: [],
    touched: [],
    filesToDelete: [],
  }))

  const container = createContainer().register({
    em: asValue(em),
    ...(options.omitRbac ? {} : { rbacService: asValue(rbacService) }),
    moduleConfigService: asValue({ getRecord: async () => ({ value: options.requireApproval ?? false }) }),
    authPrivacyHandler: asValue({
      exportSubject: async () => ({ sections: [] }),
      eraseSubject: eraseSpy,
    }),
  })

  const enqueue = jest.fn(async () => undefined)
  const service = createDataExitSubjectErasureService({
    container,
    em,
    enqueue,
    now: () => now,
    secret: 'user-guard-test-secret',
    registry: buildRegistry(),
  })
  const delegate = createDataExitSubjectErasureDelegate({
    container,
    em,
    enqueue,
    now: () => now,
    secret: 'user-guard-test-secret',
    registry: buildRegistry(),
  })

  return { container, em, service, delegate, runs, enqueue, eraseSpy, rbacService, now }
}

describe('subject erasure auth:user target guards (#13877)', () => {
  beforeEach(() => {
    jest.restoreAllMocks()
  })

  it('blocks org admin from preview, submit, batch preview, and batch submit for superadmin, other-org, and org-less users', async () => {
    const { service, eraseSpy, enqueue } = createGuardHarness()
    const orgAdmin = {
      actorUserId: ORG_ADMIN_ID,
      actorTenantId: TENANT_A,
      actorOrganizationId: ORG_A,
      allowedOrganizationIds: [ORG_A],
      tenantId: TENANT_A,
      organizationId: ORG_A,
      via: 'api' as const,
    }

    const forbiddenTargets: Array<{ label: string; userId: string; expectedMessage: RegExp }> = [
      {
        label: 'superadmin in same org',
        userId: TARGET_SUPERADMIN_IN_ORG_A,
        expectedMessage: /Only super administrators can modify super administrator accounts/i,
      },
      {
        label: 'role-based org-less superadmin',
        userId: TARGET_SUPERADMIN_ORGLESS,
        expectedMessage: /Only super administrators can modify super administrator accounts/i,
      },
      {
        label: 'non-superadmin in another org',
        userId: TARGET_USER_ORG_B,
        expectedMessage: /Not authorized to access this user/i,
      },
      {
        label: 'org-less tenant-wide user',
        userId: TARGET_USER_ORGLESS,
        expectedMessage: /Not authorized to access this user/i,
      },
    ]

    for (const { userId, expectedMessage } of forbiddenTargets) {
      const subject = { kind: 'auth:user', id: userId }
      await expect(
        service.previewErasure(orgAdmin, { mode: 'anonymize', target: { subjects: [subject] } }),
      ).rejects.toMatchObject({ code: 'erasure_forbidden', message: expect.stringMatching(expectedMessage) })

      await expect(
        service.submitErasure(orgAdmin, {
          mode: 'anonymize',
          target: { subjects: [subject] },
          planHash: 'v1.forged.sig',
          confirmationText: 'ANONYMIZE 1 SUBJECT',
        }),
      ).rejects.toMatchObject({ code: 'erasure_forbidden', message: expect.stringMatching(expectedMessage) })

      await expect(
        service.previewBatchErasure(orgAdmin, {
          mode: 'anonymize',
          subjects: [{ kind: 'auth:user', id: TARGET_USER_ORG_A }, subject],
        }),
      ).rejects.toMatchObject({ code: 'erasure_forbidden', message: expect.stringMatching(expectedMessage) })

      await expect(
        service.submitBatchErasure(orgAdmin, {
          mode: 'anonymize',
          subjects: [{ kind: 'auth:user', id: TARGET_USER_ORG_A }, subject],
          planHash: 'v1.forged.sig',
          confirmationText: 'ANONYMIZE 2 SUBJECTS',
        }),
      ).rejects.toMatchObject({ code: 'erasure_forbidden', message: expect.stringMatching(expectedMessage) })
    }

    // Cross-tenant non-superadmin user -> not_found (404, matching auth delete)
    await expect(
      service.previewErasure(orgAdmin, {
        mode: 'anonymize',
        target: { subjects: [{ kind: 'auth:user', id: TARGET_USER_TENANT_B }] },
      }),
    ).rejects.toMatchObject({ code: 'not_found' })

    expect(eraseSpy).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('blocks org admin from approvalPreview, approveErasure, and retryErasure on runs targeting superadmin or out-of-org users', async () => {
    const { service, runs, enqueue, now } = createGuardHarness({ requireApproval: true })

    for (const targetId of [TARGET_SUPERADMIN_IN_ORG_A, TARGET_USER_ORG_B, TARGET_USER_ORGLESS]) {
      const pendingRun = {
        id: RUN_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        kind: 'subject_anonymize',
        erasurePolicy: 'strict',
        status: 'pending_approval',
        requestedByUserId: SUPERADMIN_ACTOR_ID,
        approvalExpiresAt: new Date(now.getTime() + 60_000),
        subjectRequest: { subjects: [{ kind: 'auth:user', id: targetId }] },
        subjectKeys: [`subject:auth:user:${targetId}`],
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      } as unknown as DataExitRun
      runs.set(RUN_ID, pendingRun)

      const orgAdminApprover = {
        actorUserId: SECOND_ORG_ADMIN_ID,
        actorTenantId: TENANT_A,
        actorOrganizationId: ORG_A,
        allowedOrganizationIds: [ORG_A],
        tenantId: TENANT_A,
        organizationId: ORG_A,
        via: 'api' as const,
      }

      await expect(service.approvalPreview(orgAdminApprover, pendingRun)).rejects.toMatchObject({
        code: 'erasure_forbidden',
      })
      await expect(
        service.approveErasure(orgAdminApprover, pendingRun, {
          freshPlanHash: 'v1.any.sig',
          confirmationText: 'ANONYMIZE 1 SUBJECT',
        }),
      ).rejects.toMatchObject({ code: 'erasure_forbidden' })

      const incompleteRun = {
        ...pendingRun,
        status: 'incomplete',
        subjectRequest: null,
      } as unknown as DataExitRun
      runs.set(RUN_ID, incompleteRun)

      await expect(service.retryErasure(orgAdminApprover, incompleteRun)).rejects.toMatchObject({
        code: 'erasure_forbidden',
      })
    }

    expect(enqueue).not.toHaveBeenCalled()
  })

  it('narrows mixed-role actors via feature organization access and never treats API keys as superadmin', async () => {
    const { service } = createGuardHarness()

    // Mixed-role actor has unrestricted acl.organizations (null) from customers.view,
    // but erasure permission is restricted to ORG_A -> must be blocked from ORG_B and org-less targets.
    const mixedRoleAdmin = {
      actorUserId: MIXED_ROLE_ADMIN_ID,
      actorTenantId: TENANT_A,
      actorOrganizationId: ORG_A,
      allowedOrganizationIds: null,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      via: 'api' as const,
    }
    await expect(
      service.previewErasure(mixedRoleAdmin, {
        mode: 'anonymize',
        target: { subjects: [{ kind: 'auth:user', id: TARGET_USER_ORG_B }] },
      }),
    ).rejects.toMatchObject({ code: 'erasure_forbidden' })
    await expect(
      service.previewErasure(mixedRoleAdmin, {
        mode: 'anonymize',
        target: { subjects: [{ kind: 'auth:user', id: TARGET_USER_ORGLESS }] },
      }),
    ).rejects.toMatchObject({ code: 'erasure_forbidden' })

    // API key even if backed by superadmin ACL must NOT bypass superadmin target guard.
    const superadminApiKey = {
      actorUserId: `api_key:${SUPERADMIN_API_KEY_ID}`,
      isApiKey: true,
      actorTenantId: TENANT_A,
      actorOrganizationId: ORG_A,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      via: 'api' as const,
    }
    await expect(
      service.previewErasure(superadminApiKey, {
        mode: 'anonymize',
        target: { subjects: [{ kind: 'auth:user', id: TARGET_SUPERADMIN_IN_ORG_A }] },
      }),
    ).rejects.toMatchObject({ code: 'erasure_forbidden' })
  })

  it('fails closed when rbacService is unavailable for auth:user targets', async () => {
    const { container, em } = createGuardHarness({ omitRbac: true })
    await expect(
      assertOperatorCanEraseAuthUserTargets({
        container,
        em,
        operator: {
          actorUserId: ORG_ADMIN_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
        },
        subjects: [{ kind: 'auth:user', id: TARGET_USER_ORG_A }],
      }),
    ).rejects.toMatchObject({ code: 'erasure_forbidden' })
  })

  it('allows valid controls: org admin erasing in-org/child-org non-superadmin and superadmin erasing allowed targets', async () => {
    const { service, enqueue } = createGuardHarness()

    const orgAdmin = {
      actorUserId: ORG_ADMIN_ID,
      actorTenantId: TENANT_A,
      actorOrganizationId: ORG_A,
      allowedOrganizationIds: [ORG_A],
      tenantId: TENANT_A,
      organizationId: ORG_A,
      via: 'api' as const,
    }

    // Org admin -> non-superadmin in ORG_A
    const inOrgPreview = await service.previewErasure(orgAdmin, {
      mode: 'anonymize',
      target: { subjects: [{ kind: 'auth:user', id: TARGET_USER_ORG_A }] },
    })
    expect(inOrgPreview.canApply).toBe(true)
    const inOrgSubmit = await service.submitErasure(orgAdmin, {
      mode: 'anonymize',
      target: { subjects: [{ kind: 'auth:user', id: TARGET_USER_ORG_A }] },
      planHash: inOrgPreview.planHash,
      confirmationText: inOrgPreview.confirmationPhrase,
    })
    expect(inOrgSubmit.status).toBe('queued')

    // Org admin -> non-superadmin in descendant child org ORG_A_CHILD
    const childOrgPreview = await service.previewErasure(orgAdmin, {
      mode: 'anonymize',
      target: { subjects: [{ kind: 'auth:user', id: TARGET_USER_ORG_A_CHILD }] },
    })
    expect(childOrgPreview.canApply).toBe(true)

    // Superadmin -> superadmin target and org-less user
    const superadmin = {
      actorUserId: SUPERADMIN_ACTOR_ID,
      actorTenantId: TENANT_A,
      actorOrganizationId: null,
      allowedOrganizationIds: null,
      tenantId: TENANT_A,
      organizationId: null,
      via: 'api' as const,
    }
    const saPreview = await service.previewErasure(superadmin, {
      mode: 'anonymize',
      target: { subjects: [{ kind: 'auth:user', id: TARGET_SUPERADMIN_IN_ORG_A }] },
    })
    expect(saPreview.canApply).toBe(true)
    const saSubmit = await service.submitErasure(superadmin, {
      mode: 'anonymize',
      target: { subjects: [{ kind: 'auth:user', id: TARGET_SUPERADMIN_IN_ORG_A }] },
      planHash: saPreview.planHash,
      confirmationText: saPreview.confirmationPhrase,
    })
    expect(saSubmit.status).toBe('queued')
    expect(enqueue).toHaveBeenCalledTimes(2)
  })

  it('enforces identical 403 guards through privacy erasure delegate (preview, verifyPlanReference, admit, approve, retry)', async () => {
    const { delegate, runs, now } = createGuardHarness({ requireApproval: true })
    const scope = { tenantId: TENANT_A, organizationId: ORG_A }
    const orgAdminActor: DataExitSubjectActor = {
      userId: ORG_ADMIN_ID,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      isSuperAdmin: false,
      features: [
        'data_exit.subject_anonymize',
        'data_exit.subject_delete',
        'data_exit.subject_erasure_approve',
      ],
      allowedOrganizationIds: [ORG_A],
    }

    for (const targetId of [TARGET_SUPERADMIN_IN_ORG_A, TARGET_USER_ORG_B, TARGET_USER_ORGLESS]) {
      const subjects = [{ kind: 'auth:user', id: targetId }]
      await expect(
        delegate.previewErasure(orgAdminActor, { scope, action: 'anonymize', subjects }),
      ).rejects.toMatchObject({ code: 'forbidden', status: 403 })

      await expect(
        delegate.admitErasure({
          actor: orgAdminActor,
          scope,
          action: 'anonymize',
          subjects,
          planReference: 'v1.any.sig',
          planDigest: 'digest',
          originKey: `privacy:req-${targetId}:1`,
          originRef: { kind: 'privacy_request', requestId: 'req-1', attemptId: 'att-1', receipt: 'PRV-1' },
        }),
      ).rejects.toMatchObject({ code: 'forbidden', status: 403 })

      const pendingRun = {
        id: RUN_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        kind: 'subject_anonymize',
        erasurePolicy: 'strict',
        status: 'pending_approval',
        requestedByUserId: SUPERADMIN_ACTOR_ID,
        approvalExpiresAt: new Date(now.getTime() + 60_000),
        subjectRequest: { subjects },
        subjectKeys: [`subject:auth:user:${targetId}`],
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      } as unknown as DataExitRun
      runs.set(RUN_ID, pendingRun)

      await expect(
        delegate.approveRun(orgAdminActor, { scope, runId: RUN_ID, approvalProof: 'v1.any.sig' }),
      ).rejects.toMatchObject({ code: 'approval_forbidden', status: 403 })

      const incompleteRun = {
        ...pendingRun,
        status: 'incomplete',
      } as unknown as DataExitRun
      runs.set(RUN_ID, incompleteRun)

      await expect(
        delegate.retryRun(orgAdminActor, { scope, runId: RUN_ID }),
      ).rejects.toMatchObject({ code: 'forbidden', status: 403 })
    }

    // Valid control through privacy delegate: in-org non-superadmin user
    const okPreview = await delegate.previewErasure(orgAdminActor, {
      scope,
      action: 'anonymize',
      subjects: [{ kind: 'auth:user', id: TARGET_USER_ORG_A }],
    })
    expect(okPreview.planReference).toMatch(/^v1\./)
    await expect(
      delegate.verifyPlanReference!(orgAdminActor, {
        scope,
        planReference: okPreview.planReference,
        expectedAction: 'anonymize',
        subjects: [{ kind: 'auth:user', id: TARGET_USER_ORG_A }],
      }),
    ).resolves.toMatchObject({ planDigest: okPreview.planDigest })
  })

  it('returns HTTP 403 with exact auth error message across all 9 data_exit erasure API routes', async () => {
    const { container, em, service, runs, now } = createGuardHarness({ requireApproval: true })
    const orgAdminCtx = {
      auth: { sub: SECOND_ORG_ADMIN_ID, tenantId: TENANT_A, orgId: ORG_A, isApiKey: false },
      container,
      em,
      rbac: {} as never,
      access: { tenantId: TENANT_A, isSuperAdmin: false, allowedOrganizationIds: [ORG_A] },
      organizations: new Map(),
    } as unknown as apiContextMod.DataExitRequestContext

    const pendingRun = {
      id: RUN_ID,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      kind: 'subject_anonymize',
      erasurePolicy: 'strict',
      status: 'pending_approval',
      requestedByUserId: SUPERADMIN_ACTOR_ID,
      approvalExpiresAt: new Date(now.getTime() + 60_000),
      subjectRequest: { subjects: [{ kind: 'auth:user', id: TARGET_SUPERADMIN_IN_ORG_A }] },
      subjectKeys: [`subject:auth:user:${TARGET_SUPERADMIN_IN_ORG_A}`],
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    } as unknown as DataExitRun
    runs.set(RUN_ID, pendingRun)

    jest.spyOn(apiContextMod, 'resolveDataExitRequest').mockResolvedValue({ ok: true, ctx: orgAdminCtx })
    jest.spyOn(apiContextMod, 'authorizeErasureScope').mockResolvedValue({
      ok: true,
      scope: { tenantId: TENANT_A, organizationId: ORG_A },
    })
    jest.spyOn(apiContextMod, 'hasScopeFeatures').mockResolvedValue(true)
    jest.spyOn(apiContextMod, 'authorizeRunAction').mockResolvedValue(true)
    jest.spyOn(apiContextMod, 'runDataExitGuards').mockResolvedValue({
      ok: true,
      payload: {},
      afterSuccess: async () => undefined,
    })
    jest.spyOn(subjectErasureServiceMod, 'createDataExitSubjectErasureService').mockReturnValue(service)
    const loadRunSpy = jest.spyOn(apiContextMod, 'loadAccessibleRun').mockResolvedValue(pendingRun)

    const superadminSubject = { kind: 'auth:user', id: TARGET_SUPERADMIN_IN_ORG_A }

    const resPreview = await previewPost(
      new Request('http://localhost/api/data_exit/subjects/erasure/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ organizationId: ORG_A, mode: 'anonymize', target: { subjects: [superadminSubject] } }),
      }),
    )
    expect(resPreview.status).toBe(403)
    expect(await resPreview.json()).toMatchObject({
      code: 'erasure_forbidden',
      error: expect.stringMatching(/Only super administrators can modify super administrator accounts/i),
    })

    const resSubmit = await submitPost(
      new Request('http://localhost/api/data_exit/subjects/erasure', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          organizationId: ORG_A,
          mode: 'anonymize',
          target: { subjects: [superadminSubject] },
          planHash: 'v1.tokenpayload.sig',
          confirmationText: 'ANONYMIZE 1 SUBJECT',
        }),
      }),
    )
    expect(resSubmit.status).toBe(403)
    expect(await resSubmit.json()).toMatchObject({ code: 'erasure_forbidden' })

    const resBatchPreview = await batchPreviewPost(
      new Request('http://localhost/api/data_exit/subjects/erasure/batch/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ organizationId: ORG_A, mode: 'anonymize', subjects: [superadminSubject] }),
      }),
    )
    expect(resBatchPreview.status).toBe(403)
    expect(await resBatchPreview.json()).toMatchObject({ code: 'erasure_forbidden' })

    const resBatchSubmit = await batchSubmitPost(
      new Request('http://localhost/api/data_exit/subjects/erasure/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          organizationId: ORG_A,
          mode: 'anonymize',
          subjects: [superadminSubject],
          planHash: 'v1.tokenpayload.sig',
          confirmationText: 'ANONYMIZE 1 SUBJECT',
        }),
      }),
    )
    expect(resBatchSubmit.status).toBe(403)
    expect(await resBatchSubmit.json()).toMatchObject({ code: 'erasure_forbidden' })

    const resApprovalPreview = await approvalPreviewPost(
      new Request(`http://localhost/api/data_exit/runs/${RUN_ID}/approval-preview`, { method: 'POST' }),
      { params: Promise.resolve({ id: RUN_ID }) },
    )
    expect(resApprovalPreview.status).toBe(403)
    expect(await resApprovalPreview.json()).toMatchObject({ code: 'erasure_forbidden' })

    const resApprove = await approvePost(
      new Request(`http://localhost/api/data_exit/runs/${RUN_ID}/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ freshPlanHash: 'v1.tokenpayload.sig', confirmationText: 'ANONYMIZE 1 SUBJECT' }),
      }),
      { params: Promise.resolve({ id: RUN_ID }) },
    )
    expect(resApprove.status).toBe(403)
    expect(await resApprove.json()).toMatchObject({ code: 'erasure_forbidden' })

    const incompleteRun = { ...pendingRun, status: 'incomplete' } as unknown as DataExitRun
    runs.set(RUN_ID, incompleteRun)
    loadRunSpy.mockResolvedValue(incompleteRun)
    const resRetry = await retryPost(
      new Request(`http://localhost/api/data_exit/runs/${RUN_ID}/retry`, { method: 'POST' }),
      { params: Promise.resolve({ id: RUN_ID }) },
    )
    expect(resRetry.status).toBe(403)
    expect(await resRetry.json()).toMatchObject({ code: 'erasure_forbidden' })

    loadRunSpy.mockResolvedValue(pendingRun)
    const resReject = await rejectPost(
      new Request(`http://localhost/api/data_exit/runs/${RUN_ID}/reject`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reasonCode: 'other' }),
      }),
      { params: Promise.resolve({ id: RUN_ID }) },
    )
    expect(resReject.status).toBe(403)
    expect(await resReject.json()).toMatchObject({ code: 'erasure_forbidden' })

    const resCancel = await cancelPost(
      new Request(`http://localhost/api/data_exit/runs/${RUN_ID}/cancel`, { method: 'POST' }),
      { params: Promise.resolve({ id: RUN_ID }) },
    )
    expect(resCancel.status).toBe(403)
    expect(await resCancel.json()).toMatchObject({ code: 'erasure_forbidden' })
  })

  it('prefers transaction-bound resolveFeatureOrganizationAccessWithEntityManager and deduplicates mixed-case UUIDs', async () => {
    const { container, em, rbacService } = createGuardHarness()
    const boundFeatureSpy = jest.fn(async () => ({
      unrestricted: false,
      filterOrganizationIds: (orgs: Array<{ id: string }>) => orgs.filter((o) => o.id === ORG_A).map((o) => o.id),
    }))
    ;(rbacService as Record<string, unknown>).resolveFeatureOrganizationAccessWithEntityManager = boundFeatureSpy

    expect(
      extractAuthUserTargetIds({
        subjects: [{ kind: 'auth:user', id: TARGET_USER_ORG_A.toUpperCase() }],
        subjectKeys: [`subject:auth:user:${TARGET_USER_ORG_A.toLowerCase()}`],
      }),
    ).toEqual([TARGET_USER_ORG_A.toLowerCase()])

    await expect(
      assertOperatorCanEraseAuthUserTargets({
        container,
        em,
        operator: {
          actorUserId: MIXED_ROLE_ADMIN_ID,
          actorTenantId: TENANT_A,
          actorOrganizationId: ORG_A,
          tenantId: TENANT_A,
          organizationId: ORG_A,
        },
        subjects: [{ kind: 'auth:user', id: TARGET_USER_ORG_B }],
        requiredFeatures: ['data_exit.view', 'data_exit.subject_anonymize'],
      }),
    ).rejects.toMatchObject({ code: 'erasure_forbidden' })

    expect(boundFeatureSpy).toHaveBeenCalledTimes(1)
    expect(rbacService.resolveFeatureOrganizationAccess).not.toHaveBeenCalled()
  })

  it('refuses worker execution on preflight TOCTOU when target was promoted to superadmin or moved out of org after submission', async () => {
    const { container, em } = createGuardHarness()

    // Non-superadmin requester targeting a user who is now a superadmin -> blocked before any lock/write
    const promotedBlockers = await verifyWorkerAuthUserErasureTargets({
      container,
      em,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      requestedByUserId: ORG_ADMIN_ID,
      approvedByUserId: null,
      subjects: [{ kind: 'auth:user', id: TARGET_SUPERADMIN_IN_ORG_A }],
      requiredFeatures: ['data_exit.view', 'data_exit.subject_anonymize'],
    })
    expect(promotedBlockers).toEqual([
      expect.objectContaining({
        classId: 'auth.users',
        reason: 'protected_principal',
        subject: { kind: 'auth:user', id: TARGET_SUPERADMIN_IN_ORG_A },
        canFallbackAnonymize: false,
      }),
    ])

    // Non-superadmin requester targeting a user now in another org -> blocked
    const movedBlockers = await verifyWorkerAuthUserErasureTargets({
      container,
      em,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      requestedByUserId: ORG_ADMIN_ID,
      approvedByUserId: null,
      subjects: [{ kind: 'auth:user', id: TARGET_USER_ORG_B }],
      requiredFeatures: ['data_exit.view', 'data_exit.subject_anonymize'],
    })
    expect(movedBlockers).toHaveLength(1)

    // Superadmin requester with non-superadmin approver targeting a superadmin -> blocked
    const mixedApprovalBlockers = await verifyWorkerAuthUserErasureTargets({
      container,
      em,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      requestedByUserId: SUPERADMIN_ACTOR_ID,
      approvedByUserId: SECOND_ORG_ADMIN_ID,
      subjects: [{ kind: 'auth:user', id: TARGET_SUPERADMIN_IN_ORG_A }],
      requiredFeatures: ['data_exit.view', 'data_exit.subject_anonymize'],
    })
    expect(mixedApprovalBlockers).toHaveLength(1)

    // Valid controls: superadmin requester for superadmin, org admin requester for in-org non-superadmin -> empty blockers
    await expect(
      verifyWorkerAuthUserErasureTargets({
        container,
        em,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        requestedByUserId: SUPERADMIN_ACTOR_ID,
        approvedByUserId: null,
        subjects: [{ kind: 'auth:user', id: TARGET_SUPERADMIN_IN_ORG_A }],
        requiredFeatures: ['data_exit.view', 'data_exit.subject_anonymize'],
      }),
    ).resolves.toEqual([])

    await expect(
      verifyWorkerAuthUserErasureTargets({
        container,
        em,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        requestedByUserId: ORG_ADMIN_ID,
        approvedByUserId: null,
        subjects: [{ kind: 'auth:user', id: TARGET_USER_ORG_A }],
        requiredFeatures: ['data_exit.view', 'data_exit.subject_anonymize'],
      }),
    ).resolves.toEqual([])
  })

  it('verifies API-key submitting principal (never escalating to creator human ACL) and enforces actor own tenant on worker preflight', async () => {
    const { container, em, service, runs } = createGuardHarness()

    // Persisting submittedByActorId + submittedByIsApiKey on submitErasure
    const apiKeyOperator = {
      actorUserId: `api_key:${UNOWNED_API_KEY_ID}`,
      isApiKey: true,
      apiKeyOwnerUserId: null,
      actorTenantId: TENANT_A,
      actorOrganizationId: ORG_A,
      allowedOrganizationIds: [ORG_A],
      tenantId: TENANT_A,
      organizationId: ORG_A,
      via: 'api' as const,
    }
    const keyPreview = await service.previewErasure(apiKeyOperator, {
      mode: 'anonymize',
      target: { subjects: [{ kind: 'auth:user', id: TARGET_USER_ORG_A }] },
    })
    const keySubmitted = await service.submitErasure(apiKeyOperator, {
      mode: 'anonymize',
      target: { subjects: [{ kind: 'auth:user', id: TARGET_USER_ORG_A }] },
      planHash: keyPreview.planHash,
      confirmationText: keyPreview.confirmationPhrase,
    })
    const storedKeyRun = runs.get(keySubmitted.runId)
    expect(storedKeyRun?.requestedByUserId).toBeNull()
    expect(storedKeyRun?.subjectRequest).toMatchObject({
      submittedByActorId: `api_key:${UNOWNED_API_KEY_ID}`,
      submittedByIsApiKey: true,
    })

    // Unowned static API key succeeds in worker preflight for in-org non-superadmin, blocks superadmin/other-org
    await expect(
      verifyWorkerAuthUserErasureTargets({
        container,
        em,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        requestedByUserId: null,
        submittedByActorId: `api_key:${UNOWNED_API_KEY_ID}`,
        submittedByIsApiKey: true,
        approvedByUserId: null,
        subjects: [{ kind: 'auth:user', id: TARGET_USER_ORG_A }],
        requiredFeatures: ['data_exit.view', 'data_exit.subject_anonymize'],
      }),
    ).resolves.toEqual([])

    await expect(
      verifyWorkerAuthUserErasureTargets({
        container,
        em,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        requestedByUserId: null,
        submittedByActorId: `api_key:${UNOWNED_API_KEY_ID}`,
        submittedByIsApiKey: true,
        approvedByUserId: null,
        subjects: [{ kind: 'auth:user', id: TARGET_USER_ORG_B }],
        requiredFeatures: ['data_exit.view', 'data_exit.subject_anonymize'],
      }),
    ).resolves.toHaveLength(1)

    // Superadmin-created API key MUST be evaluated as API key (not creator's superadmin human ACL) -> blocked on superadmin target
    const escalatedKeyBlockers = await verifyWorkerAuthUserErasureTargets({
      container,
      em,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      requestedByUserId: SUPERADMIN_ACTOR_ID,
      submittedByActorId: `api_key:${SUPERADMIN_API_KEY_ID}`,
      submittedByIsApiKey: true,
      approvedByUserId: null,
      subjects: [{ kind: 'auth:user', id: TARGET_SUPERADMIN_IN_ORG_A }],
      requiredFeatures: ['data_exit.view', 'data_exit.subject_anonymize'],
    })
    expect(escalatedKeyBlockers).toHaveLength(1)

    // Explicit actorTenantId: null MUST NOT fall back to target tenantId; demoted global user is blocked in worker preflight
    await expect(
      assertOperatorCanEraseAuthUserTargets({
        container,
        em,
        operator: {
          actorUserId: DEMOTED_GLOBAL_USER_ID,
          actorTenantId: null,
          actorOrganizationId: null,
          tenantId: TENANT_A,
          organizationId: ORG_A,
        },
        subjects: [{ kind: 'auth:user', id: TARGET_USER_ORG_A }],
      }),
    ).rejects.toMatchObject({ code: 'not_found' })

    const demotedGlobalBlockers = await verifyWorkerAuthUserErasureTargets({
      container,
      em,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      requestedByUserId: DEMOTED_GLOBAL_USER_ID,
      submittedByActorId: DEMOTED_GLOBAL_USER_ID,
      submittedByIsApiKey: false,
      approvedByUserId: null,
      subjects: [{ kind: 'auth:user', id: TARGET_USER_ORG_A }],
      requiredFeatures: ['data_exit.view', 'data_exit.subject_anonymize'],
    })
    expect(demotedGlobalBlockers).toHaveLength(1)
  })

  it('re-runs verifyPreflightTargets on retry/recovery when partial dependant receipts exist but auth.users has not completed', async () => {
    const { container, eraseSpy, now } = createGuardHarness()
    const registry = buildRegistry()
    const verifyPreflightTargets = jest.fn(async () => [
      {
        classId: 'auth.users',
        moduleId: 'auth',
        table: 'users',
        count: 1,
        reason: 'protected_principal' as const,
        subject: { kind: 'auth:user', id: TARGET_SUPERADMIN_IN_ORG_A },
        retainedUntil: null,
        canFallbackAnonymize: false,
      },
    ])

    const run = {
      id: RUN_ID,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      kind: 'subject_anonymize',
      erasurePolicy: 'strict',
      status: 'incomplete',
      requestedByUserId: ORG_ADMIN_ID,
      createdAt: now,
      startedAt: now,
      planHash: 'stale-digest',
    } as unknown as DataExitRun

    const existingItems = [
      {
        strategyId: 'privacy:auth.users',
        status: 'queued',
        recordsDone: '0',
        filesDone: 0,
        errorCode: null,
        erasureCheckpoint: null,
      },
    ] as unknown as DataExitRunItem[]

    const result = await executeSubjectErasure(
      {
        run,
        subjectRequest: { subjects: [{ kind: 'auth:user', id: TARGET_SUPERADMIN_IN_ORG_A }] },
        registry,
        existingItems,
        existingCheckpoint: {
          version: 1,
          via: 'api',
          lockedSubjects: [{ kind: 'auth:user', id: TARGET_SUPERADMIN_IN_ORG_A }],
          escalatedSubjects: [],
          touchedRefs: [],
          deletedRefs: [],
          anonymizedRefs: [],
          filesToDelete: [],
          receiptWatermark: 1,
          cleanupWatermark: 0,
          effectsStarted: true,
          domainEffectsCommitted: false,
          ownerReceipts: { lock: { 'lock-1': { locked: true } } },
        },
      },
      { container, verifyPreflightTargets, now: () => now },
    )

    expect(verifyPreflightTargets).toHaveBeenCalledTimes(1)
    expect(result.status).toBe('incomplete')
    expect(result.errorCode).toBe('erasure_refused_preflight')
    expect(result.blockers).toHaveLength(1)
    expect(eraseSpy).not.toHaveBeenCalled()
  })

  it('blocks verifiedIdentifiers with kind user_id across preview, submit, worker, and API route', async () => {
    const { container, em, service } = createGuardHarness()
    const orgAdmin = {
      actorUserId: ORG_ADMIN_ID,
      actorTenantId: TENANT_A,
      actorOrganizationId: ORG_A,
      allowedOrganizationIds: [ORG_A],
      tenantId: TENANT_A,
      organizationId: ORG_A,
      via: 'api' as const,
    }

    for (const targetId of [TARGET_SUPERADMIN_IN_ORG_A, TARGET_USER_ORG_B, TARGET_USER_ORGLESS]) {
      const identifiers = [{ kind: 'user_id', value: targetId }]
      await expect(
        service.previewErasure(orgAdmin, {
          mode: 'anonymize',
          target: { verifiedIdentifiers: identifiers },
        }),
      ).rejects.toMatchObject({ code: 'erasure_forbidden' })

      await expect(
        service.submitErasure(orgAdmin, {
          mode: 'anonymize',
          target: { verifiedIdentifiers: identifiers },
          planHash: 'v1.forged.sig',
          confirmationText: 'ANONYMIZE 1 IDENTIFIER',
        }),
      ).rejects.toMatchObject({ code: 'erasure_forbidden' })

      await expect(
        verifyWorkerAuthUserErasureTargets({
          container,
          em,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          requestedByUserId: ORG_ADMIN_ID,
          submittedByActorId: ORG_ADMIN_ID,
          submittedByIsApiKey: false,
          approvedByUserId: null,
          identifiers,
          requiredFeatures: ['data_exit.view', 'data_exit.subject_anonymize'],
        }),
      ).resolves.toHaveLength(1)
    }

    // Valid control: user_id for in-org non-superadmin user passes target guard
    await expect(
      assertOperatorCanEraseAuthUserTargets({
        container,
        em,
        operator: orgAdmin,
        identifiers: [{ kind: 'user_id', value: TARGET_USER_ORG_A }],
        requiredFeatures: ['data_exit.view', 'data_exit.subject_anonymize'],
      }),
    ).resolves.toBeUndefined()
  })

  it('re-runs verifyPreflightTargets when domainEffectsCommitted is true before auth.users runs, and skips once auth.users is done', async () => {
    const { container, eraseSpy, now } = createGuardHarness()
    const postEraseSpy = jest.fn(async () => ({ deleted: 0, anonymized: 0, retained: [] }))
    container.register({
      dependantPrivacyHandler: asValue({
        exportSubject: async () => ({ sections: [] }),
        eraseSubject: async () => ({ deleted: 1, anonymized: 0, retained: [], blockers: [], touched: [], filesToDelete: [] }),
      }),
      postErasePrivacyHandler: asValue({
        postErase: postEraseSpy,
      }),
    })
    const registry = buildSubjectPrivacyRegistry([
      {
        id: 'dep',
        privacy: {
          dataClasses: [
            {
              id: 'dep.records',
              subjectKinds: ['auth:user'],
              tables: ['dep_records'],
              handler: 'dependantPrivacyHandler',
              eraseMode: 'delete',
              erasePhase: 'dependant',
              capabilities: ['erase'],
            },
          ],
        },
      },
      {
        id: 'auth',
        privacy: {
          dataClasses: [
            {
              id: 'auth.users',
              subjectKinds: ['auth:user'],
              tables: ['users'],
              handler: 'authPrivacyHandler',
              eraseMode: 'delete',
              erasePhase: 'root',
              capabilities: ['export', 'erase'],
            },
          ],
        },
      },
      {
        id: 'cleanup',
        privacy: {
          dataClasses: [
            {
              id: 'cleanup.index',
              subjectKinds: ['auth:user'],
              tables: [],
              derivedStores: ['search_index'],
              handler: 'postErasePrivacyHandler',
              eraseMode: 'delete',
              erasePhase: 'post_erase',
              capabilities: ['post_erase'],
            },
          ],
        },
      },
    ])

    const run = {
      id: RUN_ID,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      kind: 'subject_anonymize',
      erasurePolicy: 'strict',
      status: 'incomplete',
      requestedByUserId: ORG_ADMIN_ID,
      createdAt: now,
      startedAt: now,
      planHash: 'stale-digest',
    } as unknown as DataExitRun

    // (a) Dependant already committed (domainEffectsCommitted: true) while auth.users is still queued -> MUST still run preflight and block
    const preflightBlock = jest.fn(async () => [
      {
        classId: 'auth.users',
        moduleId: 'auth',
        table: 'users',
        count: 1,
        reason: 'protected_principal' as const,
        subject: { kind: 'auth:user', id: TARGET_SUPERADMIN_IN_ORG_A },
        retainedUntil: null,
        canFallbackAnonymize: false,
      },
    ])
    const blockedRetry = await executeSubjectErasure(
      {
        run,
        subjectRequest: { subjects: [{ kind: 'auth:user', id: TARGET_SUPERADMIN_IN_ORG_A }] },
        registry,
        existingItems: [
          { strategyId: 'privacy:dep.records', status: 'done', recordsDone: '1', filesDone: 0, errorCode: null, erasureCheckpoint: null },
          { strategyId: 'privacy:auth.users', status: 'queued', recordsDone: '0', filesDone: 0, errorCode: null, erasureCheckpoint: null },
          { strategyId: 'privacy:cleanup.index', status: 'queued', recordsDone: '0', filesDone: 0, errorCode: null, erasureCheckpoint: null },
        ] as unknown as DataExitRunItem[],
        existingCheckpoint: {
          version: 1,
          via: 'api',
          lockedSubjects: [{ kind: 'auth:user', id: TARGET_SUPERADMIN_IN_ORG_A }],
          escalatedSubjects: [],
          touchedRefs: [],
          deletedRefs: [],
          anonymizedRefs: [],
          filesToDelete: [],
          receiptWatermark: 1,
          cleanupWatermark: 0,
          effectsStarted: true,
          domainEffectsCommitted: true,
          ownerReceipts: { erase: { 'erase-dep': { deleted: 1, anonymized: 0 } } },
        },
      },
      { container, verifyPreflightTargets: preflightBlock, now: () => now },
    )
    expect(preflightBlock).toHaveBeenCalledTimes(1)
    expect(blockedRetry.status).toBe('incomplete')
    expect(blockedRetry.errorCode).toBe('erasure_refused_preflight')
    expect(eraseSpy).not.toHaveBeenCalled()

    // (b) Once auth.users is already done and only post_erase cleanup remains -> preflight skipped so cleanup completes
    const preflightSkipped = jest.fn(async () => [
      {
        classId: 'auth.users',
        moduleId: 'auth',
        table: 'users',
        count: 1,
        reason: 'protected_principal' as const,
        subject: { kind: 'auth:user', id: TARGET_USER_ORG_A },
        retainedUntil: null,
        canFallbackAnonymize: false,
      },
    ])
    const completedCleanup = await executeSubjectErasure(
      {
        run,
        subjectRequest: { subjects: [{ kind: 'auth:user', id: TARGET_USER_ORG_A }] },
        registry,
        existingItems: [
          { strategyId: 'privacy:dep.records', status: 'done', recordsDone: '1', filesDone: 0, errorCode: null, erasureCheckpoint: null },
          { strategyId: 'privacy:auth.users', status: 'done', recordsDone: '1', filesDone: 0, errorCode: null, erasureCheckpoint: null },
          { strategyId: 'privacy:cleanup.index', status: 'queued', recordsDone: '0', filesDone: 0, errorCode: null, erasureCheckpoint: null },
        ] as unknown as DataExitRunItem[],
        existingCheckpoint: {
          version: 1,
          via: 'api',
          lockedSubjects: [{ kind: 'auth:user', id: TARGET_USER_ORG_A }],
          escalatedSubjects: [],
          touchedRefs: [],
          deletedRefs: [],
          anonymizedRefs: [],
          filesToDelete: [],
          receiptWatermark: 2,
          cleanupWatermark: 0,
          effectsStarted: true,
          domainEffectsCommitted: true,
          ownerReceipts: { erase: { 'erase-root': { deleted: 0, anonymized: 1 } } },
        },
      },
      { container, verifyPreflightTargets: preflightSkipped, now: () => now },
    )
    expect(preflightSkipped).not.toHaveBeenCalled()
    expect(completedCleanup.status).toBe('completed')
    expect(postEraseSpy).toHaveBeenCalledTimes(1)
  })
})
