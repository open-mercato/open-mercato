import crypto from 'node:crypto'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { cookies } from 'next/headers'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { User, UserRole, RoleAcl } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { createEventBus, type SubscriberHandler } from '@open-mercato/events'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { getStaffAuthForServerRender } from '@open-mercato/shared/lib/auth/server-render'
import { getRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { ALL_ORGANIZATIONS_COOKIE_VALUE } from '@open-mercato/core/modules/directory/constants'
import {
  DATA_EXIT_SUBJECT_SERVICE_DI_KEY,
  DataExitSubjectError,
  type DataExitSubjectActor,
  type DataExitSubjectRunSummary,
  type DataExitSubjectService,
} from '../../../lib/data-exit-subject-contract'
import { PrivacyRequest, PrivacyRequestAction, PrivacyRequestEvent } from '../data/entities'
import { resolveScopedOrganizations } from '../lib/access'
import { matchesConfirmationPhrase } from '../lib/phrases'
import reconcileLinkedRun, { metadata as reconciliation } from '../subscribers/reconcile-linked-run'
import { createPrivacyRequestService } from '../lib/requestService'
import { GET as listPrivacyRequests, POST as createPrivacyRequest } from '../api/requests/route'
import PrivacyRequestsInboxPage from '../backend/config/privacy/requests/page'

jest.mock('next/headers', () => ({ cookies: jest.fn() }))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/auth/server-render', () => ({ getStaffAuthForServerRender: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/request-scope', () => ({
  ...jest.requireActual<typeof import('@open-mercato/shared/lib/di/request-scope')>('@open-mercato/shared/lib/di/request-scope'),
  getRequestScopeContainer: jest.fn(),
}))
jest.mock('../backend/config/privacy/requests/components/PrivacyRequestInboxClient', () => ({
  PrivacyRequestInboxClient: () => null,
}))

jest.mock('../events', () => ({
  emitPrivacyEvent: jest.fn(async () => {}),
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
  createQueue: jest.fn(() => ({ enqueue: jest.fn(async () => {}) })),
  createModuleQueue: jest.fn(() => ({ enqueue: jest.fn(async () => {}) })),
}))

function createInMemoryEm() {
  const tables = new Map<unknown, Array<Record<string, unknown>>>([
    [PrivacyRequest, []],
    [PrivacyRequestAction, []],
    [PrivacyRequestEvent, []],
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
        if ('$gt' in obj && String(val) <= String(obj.$gt)) return false
        if ('$in' in obj && Array.isArray(obj.$in) && !obj.$in.includes(val)) return false
        if ('$lte' in obj && (!(val instanceof Date) || val.getTime() > (obj.$lte as Date).getTime())) return false
        if ('$gte' in obj && (!(val instanceof Date) || val.getTime() < (obj.$gte as Date).getTime())) return false
        if ('$ilike' in obj && typeof obj.$ilike === 'string') {
          const needle = obj.$ilike.replace(/%/g, '').toLowerCase()
          if (typeof val !== 'string' || !val.toLowerCase().includes(needle)) return false
        }
      } else if (val !== cond) {
        return false
      }
    }
    return true
  }

  const connection = { execute: jest.fn(async (_sql: string, params: string[]) =>
    (tables.get(Organization) ?? []).filter((row) => row.tenant === params[0] && row.deletedAt == null),
  ) }
  const em: Record<string, unknown> = {
    tables,
    fork: () => em,
    execute: jest.fn(async () => []),
    getConnection: () => connection,
    transactional: async <T>(fn: (tx: unknown) => Promise<T>) => fn(em),
    create: (EntityClass: new () => Record<string, unknown>, data: Record<string, unknown>) => {
      if (EntityClass === PrivacyRequestEvent && !data.requestId) {
        throw new Error("ValidationError: Value for PrivacyRequestEvent.requestId is required, 'undefined' found")
      }
      const instance = Object.assign(new EntityClass(), {
        createdAt: new Date(),
        updatedAt: new Date(),
        ...data,
        ...(EntityClass === PrivacyRequestEvent && !data.id ? { id: crypto.randomUUID() } : {}),
      })
      return instance
    },
    persist: (entity: Record<string, unknown>) => {
      const ctor = entity.constructor
      const list = tables.get(ctor) ?? []
      if (!list.includes(entity)) list.push(entity)
      tables.set(ctor, list)
    },
    flush: jest.fn(async () => {}),
    findOne: jest.fn(async (EntityClass: unknown, where: Record<string, unknown>) => {
      const list = tables.get(EntityClass) ?? []
      return list.find((row) => matchesWhere(row, where)) ?? null
    }),
    find: jest.fn(async (EntityClass: unknown, where: Record<string, unknown>, options?: { limit?: number; orderBy?: { id?: string } }) => {
      const list = (tables.get(EntityClass) ?? []).filter((row) => matchesWhere(row, where))
      if (options?.orderBy?.id === 'asc') list.sort((left, right) => String(left.id).localeCompare(String(right.id)))
      return options?.limit ? list.slice(0, options.limit) : list
    }),
    findAndCount: jest.fn(async (EntityClass: unknown, where: Record<string, unknown>, options: { limit: number; offset: number }) => {
      const list = (tables.get(EntityClass) ?? []).filter((row) => matchesWhere(row, where))
      return [list.slice(options.offset, options.offset + options.limit), list.length]
    }),
  }
  return em as unknown as EntityManager & { tables: Map<unknown, Array<Record<string, unknown>>> }
}

describe('PrivacyRequestService', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const orgId = '00000000-0000-4000-8000-000000000002'
  const staffUserId = '00000000-0000-4000-8000-000000000010'
  const secondStaffId = '00000000-0000-4000-8000-000000000020'
  const customerUserId = '00000000-0000-4000-8000-000000000030'

  const staffActor: DataExitSubjectActor = {
    userId: staffUserId,
    tenantId,
    organizationId: orgId,
    isSuperAdmin: false,
    features: [
      'privacy.requests.view',
      'privacy.requests.intake',
      'privacy.requests.review',
      'privacy.requests.evidence.view',
      'privacy.requests.execute',
      'data_exit.subject_export',
      'data_exit.subject_anonymize',
      'data_exit.subject_delete',
      'data_exit.subject_erasure_approve',
    ],
    allowedOrganizationIds: [orgId],
  }

  function makeHarness(overrides: {
    subjectService?: Partial<DataExitSubjectService> | null
    actorFeatures?: string[]
    organizations?: string[] | null
    superAdmin?: boolean
  } = {}) {
    const em = createInMemoryEm()
    const runsByOrigin = new Map<string, DataExitSubjectRunSummary>()
    const runsById = new Map<string, DataExitSubjectRunSummary>()

    const defaultSubjectService: DataExitSubjectService = {
      getCapabilities: jest.fn(async () => ({
        available: true,
        actions: { export: true, anonymize: true, hard_delete: true },
        requireTwoPersonErasureApproval: false,
      })),
      resolveSubjects: jest.fn(async (_actor, input) => ({
        subjects: input.identifiers.filter(({ value }) => value.startsWith('person-')).map(({ kind, value }) => ({
          kind: 'customers:person',
          id: value,
          maskedLabel: 'alice@example.com',
          matchedBy: [{ kind, moduleId: 'customers' }],
          defaultSelected: true,
        })),
        unmatchedKinds: [],
        scanIncomplete: false,
      })),
      previewAction: jest.fn(async (_actor, input) => ({
        planReference: `plan-${input.action}`,
        planDigest: `digest-${input.action}`,
        action: input.action,
        scope: input.scope,
        subjects: input.subjects,
        modules: [{ moduleId: 'customers', classId: 'customers.people', records: 2, files: 0, bytes: 128 }],
        retainedCategories: [],
        blockers: [],
        totals: { records: 2, files: 0, bytes: 128 },
        requiresIndependentApproval: input.action === 'hard_delete',
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      })),
      admitAction: jest.fn(async (input) => {
        const existing = runsByOrigin.get(input.originKey)
        if (existing) return { run: existing, created: false }
        const run: DataExitSubjectRunSummary = {
          runId: crypto.randomUUID(),
          kind: 'subject',
          action: input.action,
          status: input.action === 'hard_delete' ? 'pending_approval' : 'queued',
          tenantId: input.scope.tenantId,
          organizationId: input.scope.organizationId,
          originKey: input.originKey,
          progressJobId: null,
          requiresIndependentApproval: input.action === 'hard_delete',
          appliedEffects: false,
          archiveExpired: false,
          retentionExpiresAt: null,
          createdAt: new Date().toISOString(),
          finishedAt: null,
          errorCode: null,
          retryable: false,
        }
        runsByOrigin.set(input.originKey, run)
        runsById.set(run.runId, run)
        return { run, created: true }
      }),
      findRunByOriginKey: jest.fn(async (_actor, _scope, originKey) => runsByOrigin.get(originKey) ?? null),
      getRunStatus: jest.fn(async (_actor, _scope, runId) => runsById.get(runId) ?? null),
      approveRun: jest.fn(async (_actor, input) => {
        const run = runsById.get(input.runId)!
        const updated: DataExitSubjectRunSummary = { ...run, status: 'queued' }
        runsById.set(run.runId, updated)
        return updated
      }),
      retryRun: jest.fn(async (_actor, input) => {
        const run = runsById.get(input.runId)!
        const updated: DataExitSubjectRunSummary = { ...run, status: 'queued' }
        runsById.set(run.runId, updated)
        return updated
      }),
    }

    const subjectService =
      overrides.subjectService === null
        ? null
        : ({ ...defaultSubjectService, ...(overrides.subjectService ?? {}) } as DataExitSubjectService)

    const rbacService = {
      loadAcl: jest.fn(async (_userId: string, _scope: { tenantId: string | null; organizationId: string | null }) => ({
        isSuperAdmin: overrides.superAdmin ?? false,
        features: overrides.actorFeatures ?? [...staffActor.features],
        organizations: overrides.organizations === undefined ? [orgId] : overrides.organizations,
      })),
      ...(overrides.superAdmin ? {
        resolveFeatureOrganizationAccess: jest.fn(async () => ({ unrestricted: true })),
      } : {}),
    }

    const container = {
      hasRegistration: (key: string) =>
        (key === DATA_EXIT_SUBJECT_SERVICE_DI_KEY && Boolean(subjectService)) || key === 'rbacService',
      resolve: (key: string, opts?: { allowUnregistered?: boolean }) => {
        if (key === DATA_EXIT_SUBJECT_SERVICE_DI_KEY && subjectService) return subjectService
        if (key === 'rbacService') return rbacService
        if (key === 'em') return em
        if (opts?.allowUnregistered) return undefined
        const err = new Error(`Could not resolve '${key}'`)
        err.name = 'AwilixResolutionError'
        throw err
      },
    } as unknown as AwilixContainer

    const service = createPrivacyRequestService({ container, em })
    return { em, service, subjectService, runsById, runsByOrigin, rbacService, container }
  }

  describe('staff inbox scope through the page and list route', () => {
    const otherOrgId = '00000000-0000-4000-8000-000000000003'
    const otherTenantId = '00000000-0000-4000-8000-000000000004'
    const otherTenantOrgId = '00000000-0000-4000-8000-000000000005'
    const first = 'PRV-AAAA-1111-2222'
    const second = 'PRV-AAAA-3333-4444'
    const otherOrgReceipt = 'PRV-BBBB-1111-2222'
    const otherTenantReceipt = 'PRV-CCCC-1111-2222'

    function setup(auth: NonNullable<AuthContext>, organizations: string[] | null = null, useRealRbac = false) {
      const { em, service, container } = makeHarness({ organizations, superAdmin: auth.isSuperAdmin === true })
      em.tables.set(Organization, [
        { id: orgId, tenant: tenantId, deletedAt: null },
        { id: otherOrgId, tenant: tenantId, deletedAt: null },
        { id: otherTenantOrgId, tenant: otherTenantId, deletedAt: null },
      ])
      const now = new Date('2026-12-10T10:00:00Z')
      em.tables.set(PrivacyRequest, [
        { id: first, receipt: first, tenantId, organizationId: orgId },
        { id: otherOrgReceipt, receipt: otherOrgReceipt, tenantId, organizationId: otherOrgId },
        { id: otherTenantReceipt, receipt: otherTenantReceipt, tenantId: otherTenantId, organizationId: otherTenantOrgId },
        { id: second, receipt: second, tenantId, organizationId: orgId },
      ].map((row) => ({
        ...row,
        deletedAt: null,
        state: 'received',
        receivedAt: now,
        reviewTargetAt: now,
        createdAt: now,
        updatedAt: now,
      })))
      const realRbac = new RbacService(em, undefined, { resolveAncestorIds: async () => [] })
      if (useRealRbac) {
        const roleId = '00000000-0000-4000-8000-000000000090'
        em.tables.set(User, [{ id: staffUserId, tenantId, organizationId: orgId, deletedAt: null }])
        em.tables.set(UserRole, [{ user: staffUserId, role: { id: roleId, tenantId, deletedAt: null }, deletedAt: null }])
        em.tables.set(RoleAcl, [{
          role: roleId, tenantId, deletedAt: null, isSuperAdmin: false,
          featuresJson: ['privacy.requests.view', 'privacy.requests.intake'], organizationsJson: organizations,
        }])
      }
      const inboxContainer = {
        hasRegistration: (key: string) => key === 'privacyRequestService' || key === 'rbacService' || container.hasRegistration(key),
        resolve: (key: string, opts?: { allowUnregistered?: boolean }) => key === 'privacyRequestService' ? service
          : key === 'rbacService' && useRealRbac ? realRbac : container.resolve(key, opts),
      } as unknown as AwilixContainer
      jest.mocked(getRequestScopeContainer).mockReturnValue(inboxContainer)
      jest.mocked(getStaffAuthForServerRender).mockResolvedValue(auth)
      jest.mocked(getAuthFromRequest).mockResolvedValue(auth)
      return { em, rbacService: container.resolve('rbacService') as ReturnType<typeof makeHarness>['rbacService'] }
    }

    function selectOrganization(selection: string) {
      jest.mocked(cookies).mockResolvedValue({
        get: (name: string) => name === 'om_selected_org' ? { name, value: selection } : undefined,
      } as Awaited<ReturnType<typeof cookies>>)
    }

    function list(selection: string, query = '') {
      return listPrivacyRequests(new Request(`https://app.example.com/api/privacy/requests?${query}`, {
        headers: { cookie: `om_selected_org=${selection}` },
      }))
    }

    it('uses the selected organization for initial staff rendering, receipt search, and later pages', async () => {
      setup({ sub: staffUserId, tenantId, orgId: otherOrgId }, [orgId, otherOrgId])
      selectOrganization(otherOrgId)
      const previous = await PrivacyRequestsInboxPage()
      selectOrganization(orgId)
      const page = await PrivacyRequestsInboxPage({ searchParams: { pageSize: '1' } })
      expect(page.key).not.toBe(previous.key)
      expect(page.props).toMatchObject({
        initialItems: [{ receipt: first }],
        initialTotal: 2,
        scopeLabel: 'organization',
      })

      const next = await list(orgId, 'page=2&pageSize=1&receipt=PRV-AAAA')
      expect(next.status).toBe(200)
      expect(await next.json()).toMatchObject({ page: 2, items: [{ receipt: second }], total: 2, totalPages: 2 })
      const search = await list(orgId, `receipt=${otherOrgReceipt}`)
      expect(search.status).toBe(200)
      expect(await search.json()).toMatchObject({ items: [], total: 0 })
    })

    it('checks intake permission in the selected organization instead of the home organization', async () => {
      const { rbacService } = setup({ sub: staffUserId, tenantId, orgId }, [orgId, otherOrgId])
      rbacService.loadAcl.mockImplementation(async (_userId, scope) => ({
        isSuperAdmin: false,
        features: scope.organizationId === orgId
          ? ['privacy.requests.view', 'privacy.requests.intake']
          : ['privacy.requests.view'],
        organizations: [orgId, otherOrgId],
      }))
      selectOrganization(otherOrgId)
      const selectedPage = await PrivacyRequestsInboxPage()
      expect(selectedPage.props.canIntake).toBe(false)
      selectOrganization(orgId)
      const homePage = await PrivacyRequestsInboxPage()
      expect(homePage.props.canIntake).toBe(true)
    })

    it('keeps a superadmin all-organizations view inside the selected tenant', async () => {
      setup({ sub: staffUserId, tenantId: otherTenantId, orgId: null, isSuperAdmin: true })
      selectOrganization(ALL_ORGANIZATIONS_COOKIE_VALUE)
      const page = await PrivacyRequestsInboxPage()
      expect(page.props.canIntake).toBe(false)
      expect(page.props).toMatchObject({
        initialItems: [{ receipt: otherTenantReceipt }],
        initialTotal: 1,
        scopeLabel: 'tenant',
      })
      const response = await list(ALL_ORGANIZATIONS_COOKIE_VALUE)
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ total: 1, items: [{ receipt: otherTenantReceipt }] })
    })

    it('honors an explicitly filtered, authorized organization and denies one outside the staff ACL', async () => {
      const auth = { sub: staffUserId, tenantId, orgId }
      setup(auth, [orgId, otherOrgId])
      const response = await list(orgId, `organizationId=${otherOrgId}`)
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ total: 1, items: [{ receipt: otherOrgReceipt }] })

      setup(auth, [orgId])
      const denied = await list(orgId, `organizationId=${otherOrgId}`)
      expect(denied.status).toBe(403)
      expect(await denied.json()).toMatchObject({ code: 'scope_forbidden' })
    })

    it('limits all-organizations mode to the staff ACL and tenant on initial render and refresh', async () => {
      setup({ sub: staffUserId, tenantId, orgId }, [orgId])
      selectOrganization(ALL_ORGANIZATIONS_COOKIE_VALUE)
      const page = await PrivacyRequestsInboxPage()
      expect(page.props.canIntake).toBe(false)
      expect(page.props.initialTotal).toBe(2)
      expect(page.props.initialItems).toMatchObject([{ receipt: first }, { receipt: second }])
      const response = await list(ALL_ORGANIZATIONS_COOKIE_VALUE)
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ total: 2, items: [{ receipt: first }, { receipt: second }] })
      const foreign = await list(ALL_ORGANIZATIONS_COOKIE_VALUE, `receipt=${otherTenantReceipt}`)
      expect(await foreign.json()).toMatchObject({ total: 0, items: [] })
      const denied = await list(ALL_ORGANIZATIONS_COOKIE_VALUE, `organizationId=${otherOrgId}`)
      expect(denied.status).toBe(403)
    })

    it('includes both allowed organizations in all-organizations mode for a restricted staff user', async () => {
      setup({ sub: staffUserId, tenantId, orgId }, [orgId, otherOrgId])
      selectOrganization(ALL_ORGANIZATIONS_COOKIE_VALUE)
      const page = await PrivacyRequestsInboxPage()
      expect(page.props.canIntake).toBe(false)
      expect(page.props.initialTotal).toBe(3)
      const response = await list(ALL_ORGANIZATIONS_COOKIE_VALUE, `receipt=${otherOrgReceipt}`)
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ total: 1, items: [{ receipt: otherOrgReceipt }] })
      const foreign = await list(ALL_ORGANIZATIONS_COOKIE_VALUE, `receipt=${otherTenantReceipt}`)
      expect(await foreign.json()).toMatchObject({ total: 0, items: [] })
    })

    it('lists every feature-authorized organization with real role RBAC and SQL candidates', async () => {
      const { em } = setup({ sub: staffUserId, tenantId, orgId }, [orgId, otherOrgId], true)
      const selected = await list(otherOrgId, `receipt=${otherOrgReceipt}`)
      expect(selected.status).toBe(200)
      expect(await selected.json()).toMatchObject({ total: 1, items: [{ receipt: otherOrgReceipt }] })
      const all = await list(ALL_ORGANIZATIONS_COOKIE_VALUE, `receipt=${otherOrgReceipt}`)
      expect(all.status).toBe(200)
      expect(await all.json()).toMatchObject({ total: 1, items: [{ receipt: otherOrgReceipt }] })
      expect(em.getConnection().execute).toHaveBeenCalledWith(
        'select id, ancestor_ids as "ancestorIds" from organizations where tenant_id = ? and deleted_at is null',
        [tenantId],
      )
      const home = await list(ALL_ORGANIZATIONS_COOKIE_VALUE, `receipt=${first}`)
      expect(await home.json()).toMatchObject({ total: 1, items: [{ receipt: first }] })
      const foreign = await list(ALL_ORGANIZATIONS_COOKIE_VALUE, `receipt=${otherTenantReceipt}`)
      expect(await foreign.json()).toMatchObject({ total: 0, items: [] })
      const explicit = await list(orgId, `organizationId=${otherOrgId}&receipt=${otherOrgReceipt}`)
      expect(await explicit.json()).toMatchObject({ total: 1, items: [{ receipt: otherOrgReceipt }] })
      setup({ sub: staffUserId, tenantId, orgId }, [orgId], true)
      const denied = await list(ALL_ORGANIZATIONS_COOKIE_VALUE, `receipt=${otherOrgReceipt}`)
      expect(await denied.json()).toMatchObject({ total: 0, items: [] })
      expect((await list(orgId, `organizationId=${otherOrgId}`)).status).toBe(403)
    })

    it('intersects organization visibility with real per-organization feature grants', async () => {
      const { em } = setup({ sub: staffUserId, tenantId, orgId }, [orgId, otherOrgId], true)
      const [grant] = em.tables.get(RoleAcl)!
      em.tables.set(RoleAcl, [
        { ...grant, organizationsJson: [orgId] },
        { ...grant, organizationsJson: [otherOrgId], featuresJson: ['directory.organizations.view'] },
      ])
      const home = await list(ALL_ORGANIZATIONS_COOKIE_VALUE, `receipt=${first}`)
      expect(await home.json()).toMatchObject({ total: 1, items: [{ receipt: first }] })
      const denied = await list(ALL_ORGANIZATIONS_COOKIE_VALUE, `receipt=${otherOrgReceipt}`)
      expect(await denied.json()).toMatchObject({ total: 0, items: [] })
      expect((await list(orgId, `organizationId=${otherOrgId}`)).status).toBe(403)
    })

    it('keeps real API-key organization limits despite an all-organizations cookie', async () => {
      const keyId = '00000000-0000-4000-8000-000000000091'
      const { em } = setup({ sub: `api_key:${keyId}`, tenantId, orgId, isApiKey: true }, [orgId, otherOrgId], true)
      const [grant] = em.tables.get(RoleAcl)!
      em.tables.set(ApiKey, [{ id: keyId, tenantId, organizationId: orgId, rolesJson: [grant.role], deletedAt: null }])
      const home = await list(ALL_ORGANIZATIONS_COOKIE_VALUE, `receipt=${first}`)
      expect(home.status).toBe(200)
      expect(await home.json()).toMatchObject({ total: 1, items: [{ receipt: first }] })
      const other = await list(ALL_ORGANIZATIONS_COOKIE_VALUE, `receipt=${otherOrgReceipt}`)
      expect(await other.json()).toMatchObject({ total: 0, items: [] })
      expect((await list(ALL_ORGANIZATIONS_COOKIE_VALUE, `organizationId=${otherOrgId}`)).status).toBe(403)
    })

    it('does not query beyond a superadmin session without a tenant', async () => {
      setup({ sub: staffUserId, tenantId: null, orgId: null, isSuperAdmin: true })
      const page = await PrivacyRequestsInboxPage()
      expect(page.props).toMatchObject({ initialItems: [], initialTotal: 0 })
      const response = await list(ALL_ORGANIZATIONS_COOKIE_VALUE)
      expect(response.status).toBe(403)
      expect(await response.json()).toMatchObject({ code: 'scope_forbidden' })
    })

    it('allows intake-only staff without privacy.requests.view to record a request in their selected organization', async () => {
      const { em } = setup({ sub: staffUserId, tenantId, orgId }, [orgId, otherOrgId], true)
      const [grant] = em.tables.get(RoleAcl)!
      em.tables.set(RoleAcl, [
        { ...grant, organizationsJson: [otherOrgId], featuresJson: ['privacy.requests.intake'] },
      ])
      const response = await createPrivacyRequest(new Request('https://app.example.com/api/privacy/requests', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'intake-only-selected-org',
          cookie: `om_selected_org=${otherOrgId}`,
        },
        body: JSON.stringify({ requestedRight: 'access_export', controllerReference: 'REF-INTAKE-ONLY' }),
      }))
      expect(response.status).toBe(201)
      const created = await response.json() as { id: string }
      expect(em.tables.get(PrivacyRequest)?.find((row) => row.id === created.id)).toMatchObject({
        tenantId,
        organizationId: otherOrgId,
      })
    })
  })

  it.each(['staff_api', 'mcp'] as const)('redacts labels in %s intake and legacy projections', async (source) => {
    const { em, service } = makeHarness()
    const { request } = await service.createStaffRequest({
      actor: staffActor,
      tenantId,
      organizationId: orgId,
      requestedRight: 'access_export',
      source,
      recorderActorKind: source === 'mcp' ? 'mcp' : 'staff',
      recordedByUserId: staffUserId,
      subjectRef: { kind: 'customers:person', id: 'person-42', maskedLabel: 'alice@example.com' },
      sourceIp: null,
      sourceIpAttribution: 'unavailable_no_proxy',
    })
    expect(request.candidateSubject?.maskedLabel).toBe('a***@example.com')

    const stored = await em.findOne(PrivacyRequest, { id: request.id })
    if (!stored?.candidateSubject) throw new Error('[internal] Missing test subject')
    stored.candidateSubject.maskedLabel = 'alice@example.com'

    const list = await service.listStaffRequests({ actor: staffActor, page: 1, pageSize: 20 })
    const detail = await service.getStaffRequestDetail(staffActor, request.id)
    expect(list.items[0]?.subjectLabel).toBe('a***@example.com')
    expect(detail.candidateSubject?.maskedLabel).toBe('a***@example.com')
  })

  it('rejects missing and ledger-only subjects without recording verification', async () => {
    const { service, subjectService } = makeHarness()
    const subjectRef = { kind: 'customers:person', id: 'missing-person' }
    const { request } = await service.createStaffRequest({
      actor: staffActor,
      tenantId,
      organizationId: orgId,
      requestedRight: 'access_export',
      source: 'staff_api',
      recorderActorKind: 'staff',
      recordedByUserId: staffUserId,
      subjectRef,
      sourceIp: null,
      sourceIpAttribution: 'unavailable_no_proxy',
    })
    const verify = {
      actor: staffActor,
      requestId: request.id,
      subjectRef,
      verificationMethod: 'controller_attestation' as const,
      expectedUpdatedAt: request.updatedAt.toISOString(),
    }
    await expect(service.verifySubject(verify)).rejects.toMatchObject({ code: 'unverified_subject' })
    jest.mocked(subjectService!.resolveSubjects).mockResolvedValueOnce({
      subjects: [{
        ...subjectRef,
        maskedLabel: 'a***@example.com',
        matchedBy: [{ kind: 'person_id', moduleId: 'privacy' }],
        defaultSelected: true,
      }],
      unmatchedKinds: [],
      scanIncomplete: false,
    })
    await expect(service.verifySubject(verify)).rejects.toMatchObject({ code: 'unverified_subject' })
    await expect(service.verifySubject({
      ...verify, subjectRef: { ...subjectRef, kind: 'unknown:subject' },
    })).rejects.toMatchObject({ code: 'unverified_subject' })
    const detail = await service.getStaffRequestDetail(staffActor, request.id)
    expect(detail.identityAssuranceState).toBe('unverified')
    expect(detail.verifiedSubject).toBeNull()
  })

  it('records staff intake with opaque receipt, idempotent replay, conflict on payload drift, and rejects future receivedAt', async () => {
    const { service, subjectService } = makeHarness()

    await expect(
      service.createStaffRequest({
        actor: staffActor,
        tenantId,
        organizationId: orgId,
        requestedRight: 'access_export',
        source: 'staff_api',
        recorderActorKind: 'staff',
        recordedByUserId: staffUserId,
        controllerReference: 'TICKET-1',
        receivedAt: new Date(Date.now() + 3600_000).toISOString(),
        sourceIp: '203.0.113.5',
        sourceIpAttribution: 'recorder_transport',
      }),
    ).rejects.toMatchObject({ code: 'received_at_future', status: 422 })

    const first = await service.createStaffRequest({
      actor: staffActor,
      tenantId,
      organizationId: orgId,
      requestedRight: 'access_export',
      source: 'staff_api',
      recorderActorKind: 'staff',
      recordedByUserId: staffUserId,
      controllerReference: 'TICKET-1',
      sourceIp: '203.0.113.5',
      sourceIpAttribution: 'recorder_transport',
      idempotencyKey: 'idem-1',
    })
    expect(first.created).toBe(true)
    expect(first.request.receipt).toMatch(/^PRV-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/)
    expect(subjectService!.admitAction).not.toHaveBeenCalled()

    const replay = await service.createStaffRequest({
      actor: staffActor,
      tenantId,
      organizationId: orgId,
      requestedRight: 'access_export',
      source: 'staff_api',
      recorderActorKind: 'staff',
      recordedByUserId: staffUserId,
      controllerReference: 'TICKET-1',
      sourceIp: '203.0.113.5',
      sourceIpAttribution: 'recorder_transport',
      idempotencyKey: 'idem-1',
    })
    expect(replay.created).toBe(false)
    expect(replay.request.receipt).toBe(first.request.receipt)

    await expect(
      service.createStaffRequest({
        actor: staffActor,
        tenantId,
        organizationId: orgId,
        requestedRight: 'removal',
        source: 'staff_api',
        recorderActorKind: 'staff',
        recordedByUserId: staffUserId,
        controllerReference: 'TICKET-1',
        sourceIp: '203.0.113.5',
        sourceIpAttribution: 'recorder_transport',
        idempotencyKey: 'idem-1',
      }),
    ).rejects.toMatchObject({ code: 'idempotency_conflict', status: 409 })

    // List and detail never expose sourceIp; restricted evidence endpoint audits access
    const list = await service.listStaffRequests({ actor: staffActor, page: 1, pageSize: 20 })
    expect(list.items).toHaveLength(1)
    expect('sourceIp' in list.items[0]).toBe(false)

    const detail = await service.getStaffRequestDetail(staffActor, first.request.id)
    expect('sourceIp' in detail).toBe(false)

    const evidence = await service.getRestrictedEvidence(staffActor, first.request.id)
    expect(evidence.sourceIp).toBe('203.0.113.5')
    const detailAfterEvidence = await service.getStaffRequestDetail(staffActor, first.request.id)
    expect(detailAfterEvidence.events.some((e) => e.decisionCode === 'evidence_viewed')).toBe(true)
  })

  it('deduplicates open portal removal requests and isolates receipts per customer', async () => {
    const { service, subjectService } = makeHarness()
    const first = await service.createPortalRemovalRequest({
      tenantId,
      organizationId: orgId,
      customerUserId,
      sourceIp: '198.51.100.7',
      sourceIpAttribution: 'portal_transport',
      idempotencyKey: 'portal-1',
    })
    expect(first.created).toBe(true)
    expect(subjectService!.admitAction).not.toHaveBeenCalled()

    const secondOpen = await service.createPortalRemovalRequest({
      tenantId,
      organizationId: orgId,
      customerUserId,
      sourceIp: '198.51.100.7',
      sourceIpAttribution: 'portal_transport',
      idempotencyKey: 'portal-2',
    })
    expect(secondOpen.created).toBe(false)
    expect(secondOpen.request.receipt).toBe(first.request.receipt)

    const foreignLookup = await service.getPortalRequestByReceipt({
      tenantId,
      organizationId: orgId,
      customerUserId: '00000000-0000-4000-8000-000000000099',
      receipt: first.request.receipt,
    })
    expect(foreignLookup).toBeNull()
  })

  it('enforces optimistic locking, two-step confirmation, phrase check, actor binding, replay, and separate response closure', async () => {
    const { service, subjectService, runsById } = makeHarness()
    const { request } = await service.createStaffRequest({
      actor: staffActor,
      tenantId,
      organizationId: orgId,
      requestedRight: 'access_export',
      source: 'staff_ui',
      recorderActorKind: 'staff',
      recordedByUserId: staffUserId,
      controllerReference: 'DSAR-42',
      sourceIp: null,
      sourceIpAttribution: 'unavailable_no_proxy',
    })

    // Cannot preview before verification
    await expect(
      service.previewAction({ actor: staffActor, requestId: request.id, action: 'export' }),
    ).rejects.toMatchObject({ code: 'unverified_subject', status: 422 })

    // Stale optimistic lock rejected
    await expect(
      service.verifySubject({
        actor: staffActor,
        requestId: request.id,
        subjectRef: { kind: 'customers:person', id: 'person-42' },
        verificationMethod: 'verified_email_challenge',
        expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
      }),
    ).rejects.toMatchObject({ code: 'optimistic_lock_conflict', status: 409 })

    const verified = await service.verifySubject({
      actor: staffActor,
      requestId: request.id,
      subjectRef: { kind: 'customers:person', id: 'person-42' },
      verificationMethod: 'verified_email_challenge',
      expectedUpdatedAt: request.updatedAt.toISOString(),
    })
    expect(verified.state).toBe('in_review')

    // Removal action disallowed on access_export request
    await expect(
      service.previewAction({ actor: staffActor, requestId: request.id, action: 'hard_delete' }),
    ).rejects.toMatchObject({ code: 'action_not_allowed', status: 422 })

    const preview = await service.previewAction({ actor: staffActor, requestId: request.id, action: 'export' })
    const reviewed = await service.reviewAction({
      actor: staffActor,
      requestId: request.id,
      action: 'export',
      planReference: preview.planReference,
      expectedUpdatedAt: verified.updatedAt,
    })
    expect(subjectService!.admitAction).not.toHaveBeenCalled()

    // Different operator cannot consume reviewToken
    await expect(
      service.confirmAction({
        actor: { ...staffActor, userId: secondStaffId },
        requestId: request.id,
        reviewToken: reviewed.reviewToken,
        confirmation: reviewed.phrase,
        expectedUpdatedAt: reviewed.requestVersion,
      }),
    ).rejects.toMatchObject({ code: 'review_token_invalid', status: 409 })

    // Wrong phrase rejected
    await expect(
      service.confirmAction({
        actor: staffActor,
        requestId: request.id,
        reviewToken: reviewed.reviewToken,
        confirmation: 'WRONG PHRASE',
        expectedUpdatedAt: reviewed.requestVersion,
      }),
    ).rejects.toMatchObject({ code: 'confirmation_phrase_mismatch', status: 422 })

    // Valid final confirmation dispatches to Data Exit
    const confirmed = await service.confirmAction({
      actor: staffActor,
      requestId: request.id,
      reviewToken: reviewed.reviewToken,
      confirmation: reviewed.phrase,
      expectedUpdatedAt: reviewed.requestVersion,
    })
    expect(confirmed.runId).toBeTruthy()
    expect(confirmed.status).toBe('processing')
    expect(subjectService!.admitAction).toHaveBeenCalledTimes(1)

    // Same-actor replay returns the linked run without starting a second run
    const replayConfirm = await service.confirmAction({
      actor: staffActor,
      requestId: request.id,
      reviewToken: reviewed.reviewToken,
      confirmation: reviewed.phrase,
      expectedUpdatedAt: reviewed.requestVersion,
    })
    expect(replayConfirm.replayed).toBe(true)
    expect(replayConfirm.runId).toBe(confirmed.runId)
    expect(subjectService!.admitAction).toHaveBeenCalledTimes(1)

    // Cannot close while processing
    const liveDetail = await service.getStaffRequestDetail(staffActor, request.id)
    await expect(
      service.closeRequest({
        actor: staffActor,
        requestId: request.id,
        disposition: 'withdrawn',
        expectedUpdatedAt: liveDetail.updatedAt,
      }),
    ).rejects.toMatchObject({ code: 'cannot_close_active_run', status: 409 })

    // Complete run in Data Exit -> reconciles to ready_for_response -> record response sent closes case
    const run = runsById.get(confirmed.runId!)!
    runsById.set(run.runId, { ...run, status: 'completed', appliedEffects: true })
    const readyDetail = await service.getStaffRequestDetail(staffActor, request.id)
    expect(readyDetail.state).toBe('ready_for_response')

    const closed = await service.closeRequest({
      actor: staffActor,
      requestId: request.id,
      disposition: 'response_sent',
      expectedUpdatedAt: readyDetail.updatedAt,
    })
    expect(closed.state).toBe('closed')
    expect(closed.disposition).toBe('response_sent')

    // Closed case cannot start a second run
    await expect(
      service.previewAction({ actor: staffActor, requestId: request.id, action: 'export' }),
    ).rejects.toMatchObject({ code: 'already_closed', status: 409 })
  })

  it('handles hard_delete independent approval, worker revocation, expired export replacement, and retention sweep', async () => {
    const { service, em, runsById, rbacService } = makeHarness()

    // 1. Hard delete with pending_approval -> approve
    const { request } = await service.createStaffRequest({
      actor: staffActor,
      tenantId,
      organizationId: orgId,
      requestedRight: 'removal',
      source: 'staff_ui',
      recorderActorKind: 'staff',
      recordedByUserId: staffUserId,
      controllerReference: 'ERASE-1',
      sourceIp: '203.0.113.99',
      sourceIpAttribution: 'recorder_transport',
    })
    const verified = await service.verifySubject({
      actor: staffActor,
      requestId: request.id,
      subjectRef: { kind: 'customers:person', id: 'person-erase' },
      verificationMethod: 'government_id_in_person',
      expectedUpdatedAt: request.updatedAt.toISOString(),
    })
    const preview = await service.previewAction({ actor: staffActor, requestId: request.id, action: 'hard_delete' })
    const reviewed = await service.reviewAction({
      actor: staffActor,
      requestId: request.id,
      action: 'hard_delete',
      planReference: preview.planReference,
      expectedUpdatedAt: verified.updatedAt,
    })
    expect(reviewed.requiresIndependentApproval).toBe(true)

    const confirmed = await service.confirmAction({
      actor: staffActor,
      requestId: request.id,
      reviewToken: reviewed.reviewToken,
      confirmation: reviewed.phrase,
      expectedUpdatedAt: reviewed.requestVersion,
    })
    expect(confirmed.status).toBe('pending_approval')

    const approved = await service.approveLinkedRun({
      actor: { ...staffActor, userId: secondStaffId },
      requestId: request.id,
      runId: confirmed.runId!,
      approvalProof: 'signed-proof',
    })
    expect(approved.state).toBe('processing')

    // 2. Role revocation before first admission unfreezes case
    const { request: revReq } = await service.createStaffRequest({
      actor: staffActor,
      tenantId,
      organizationId: orgId,
      requestedRight: 'removal',
      source: 'staff_api',
      recorderActorKind: 'staff',
      recordedByUserId: staffUserId,
      controllerReference: 'ERASE-REV',
      sourceIp: null,
      sourceIpAttribution: 'unavailable_no_proxy',
    })
    const revVerified = await service.verifySubject({
      actor: staffActor,
      requestId: revReq.id,
      subjectRef: { kind: 'customers:person', id: 'person-rev' },
      verificationMethod: 'support_kba',
      expectedUpdatedAt: revReq.updatedAt.toISOString(),
    })
    const revPreview = await service.previewAction({ actor: staffActor, requestId: revReq.id, action: 'anonymize' })
    const revReview = await service.reviewAction({
      actor: staffActor,
      requestId: revReq.id,
      action: 'anonymize',
      planReference: revPreview.planReference,
      expectedUpdatedAt: revVerified.updatedAt,
    })
    rbacService.loadAcl.mockResolvedValueOnce({ isSuperAdmin: false, features: ['privacy.requests.view'], organizations: [orgId] })
    await expect(
      service.confirmAction({
        actor: staffActor,
        requestId: revReq.id,
        reviewToken: revReview.reviewToken,
        confirmation: revReview.phrase,
        expectedUpdatedAt: revReview.requestVersion,
      }),
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 })
    const afterRevDetail = await service.getStaffRequestDetail(staffActor, revReq.id)
    expect(afterRevDetail.linkedRunId).toBeNull()
    expect(afterRevDetail.state).toBe('in_review')

    // 3. Retention sweep scrubs expired IP even on open cases
    request.sourceIpExpiresAt = new Date(Date.now() - 10_000)
    const sweep = await service.runRetentionSweep(new Date())
    expect(sweep.scrubbedIps).toBeGreaterThanOrEqual(1)
    expect(request.sourceIp).toBeNull()
    expect(request.sourceIpAttribution).toBe('scrubbed')
    void em
    void runsById
  })

  describe('linked run inbox projection', () => {
    function linkedExport(harness: ReturnType<typeof makeHarness>, index: number, status: DataExitSubjectRunSummary['status']) {
      const requestId = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
      const runId = crypto.randomUUID()
      const now = new Date()
      const request = Object.assign(new PrivacyRequest(), {
        id: requestId, tenantId, organizationId: orgId, receipt: `PRV-${index}`, receivedAt: now, reviewTargetAt: now,
        linkedRunId: runId, linkedRunAction: 'export' as const, linkedRunStatus: 'queued', state: 'processing' as const,
      })
      harness.em.persist(request)
      const run: DataExitSubjectRunSummary = {
        runId, tenantId, organizationId: orgId, kind: 'subject', action: 'export', status,
        retryable: false, appliedEffects: false, archiveExpired: false, retentionExpiresAt: null, errorCode: null,
        requiresIndependentApproval: false, createdAt: now.toISOString(), finishedAt: null, originKey: null, progressJobId: null,
      }
      harness.runsById.set(runId, run)
      return { request, run }
    }

    it('recovers missed events across batches and filters the stored outcomes without rescanning runs', async () => {
      const harness = makeHarness()
      const readBatch = jest.fn(async (...[_actor, runs]: Parameters<NonNullable<DataExitSubjectService['getRunStates']>>) =>
        runs.map(({ runId }) => harness.runsById.get(runId)!),
      )
      harness.subjectService!.getRunStates = readBatch
      for (let index = 1; index <= 100; index++) linkedExport(harness, index, 'queued')
      const first = linkedExport(harness, 101, 'completed')
      const second = linkedExport(harness, 102, 'completed')
      const refused = linkedExport(harness, 103, 'refused')
      const foreign = linkedExport(harness, 104, 'completed')
      foreign.run.organizationId = crypto.randomUUID()
      const input = { actor: staffActor, page: 2, pageSize: 1, state: 'ready_for_response' as const }
      await harness.service.recoverPendingDispatches()
      expect(await harness.service.listStaffRequests(input)).toMatchObject({
        total: 2, totalPages: 2, items: [{ id: second.request.id, nextAction: 'record_response' }],
      })
      expect(readBatch.mock.calls.map(([, runs]) => runs.length)).toEqual([100, 4])
      expect(readBatch.mock.calls[0][0]).toMatchObject({
        tenantId, allowedOrganizationIds: [orgId], features: ['data_exit.subject_export'], isSuperAdmin: false,
      })
      expect(foreign.request.state).toBe('processing')
      first.run.status = 'expired'
      await harness.service.recoverPendingDispatches()
      readBatch.mockClear()
      jest.mocked(harness.em.find).mockClear()
      expect(await harness.service.listStaffRequests({ ...input, page: 1, pageSize: 10, state: 'attention_required' }))
        .toMatchObject({ total: 2, items: [{ id: first.request.id }, { id: refused.request.id }] })
      expect(await harness.service.listStaffRequests({ ...input, page: 1 }))
        .toMatchObject({ total: 1, totalPages: 1, items: [{ id: second.request.id }] })
      expect(harness.em.find).not.toHaveBeenCalled()
      expect(readBatch).not.toHaveBeenCalled()
    })

    it.each([
      ['data_exit.run.queued', 'queued', 'processing'],
      ['data_exit.run.started', 'running', 'processing'],
      ['data_exit.run.completed', 'completed', 'ready_for_response'],
      ['data_exit.run.completed', 'incomplete', 'attention_required'],
      ['data_exit.run.failed', 'failed', 'attention_required'],
      ['data_exit.run.failed', 'refused', 'attention_required'],
      ['data_exit.run.cancelled', 'cancelled', 'attention_required'],
    ] as const)('projects %s (%s) once into filtered inbox results using trusted scope', async (event, status, state) => {
      const harness = makeHarness()
      const { request, run } = linkedExport(harness, 1, status)
      if (status === 'queued') Object.assign(request, { state: 'attention_required', linkedRunStatus: 'incomplete' })
      const previousStatus = request.linkedRunStatus
      const bus = createEventBus({
        queueStrategy: 'local',
        resolve: <Service,>(name: string) => {
          expect(name).toBe('privacyRequestService')
          return harness.service as Service
        },
      })
      bus.on(reconciliation.event, reconcileLinkedRun as SubscriberHandler, reconciliation)
      const options = { tenantId, organizationId: orgId, persistent: true, rethrowHandlerErrors: true }
      const payload = { tenantId, organizationId: orgId, runId: run.runId, status }
      await bus.emit(event, payload, { ...options, tenantId: crypto.randomUUID() })
      await bus.emit(event, payload, { ...options, organizationId: crypto.randomUUID() })
      expect(request.linkedRunStatus).toBe(previousStatus)
      await bus.emit(event, payload, options)
      await bus.emit(event, payload, options)
      expect(await harness.service.listStaffRequests({ actor: staffActor, page: 1, pageSize: 1, state }))
        .toMatchObject({ total: 1, items: [{ id: request.id, linkedRunStatus: status }] })
      expect(harness.em.tables.get(PrivacyRequestEvent)).toHaveLength(1)
    })

    it('checks retry only for runs on the requested page with the actual operator grants', async () => {
      const harness = makeHarness()
      const first = linkedExport(harness, 1, 'incomplete')
      const second = linkedExport(harness, 2, 'incomplete')
      first.run.retryable = true
      second.run.retryable = true
      await harness.service.recoverPendingDispatches()
      const readBatch = jest.fn(async () => [second.run])
      harness.subjectService!.getRunStates = readBatch
      const actor = { ...staffActor, features: ['privacy.requests.*', 'data_exit.*'] }
      const result = await harness.service.listStaffRequests({ actor, page: 2, pageSize: 1, state: 'attention_required' })
      expect(result).toMatchObject({ total: 2, items: [{ id: second.request.id, nextAction: 'retry_run' }] })
      expect(readBatch).toHaveBeenCalledTimes(1)
      expect(readBatch).toHaveBeenCalledWith(actor, [{ tenantId, organizationId: orgId, runId: second.run.runId }])
    })

    it.each([true, false])('uses runner retryability (%s) for incomplete exports in both views', async (retryable) => {
      const harness = makeHarness()
      const { request, run } = linkedExport(harness, 1, 'incomplete')
      run.retryable = retryable
      await harness.service.recoverPendingDispatches()
      const nextAction = retryable ? 'retry_run' : 'review_action'
      const input = { actor: staffActor, page: 1, pageSize: 10 }
      expect((await harness.service.listStaffRequests(input)).items[0].nextAction).toBe(nextAction)
      expect(await harness.service.getStaffRequestDetail(staffActor, request.id))
        .toMatchObject({ nextAction, linkedRun: { retryable } })
    })

    it.each([
      ['with read access only', ['privacy.requests.view']],
      ['missing the mode grant', ['privacy.requests.view', 'privacy.requests.execute']],
      ['missing the execution grant', ['privacy.requests.view', 'data_exit.subject_export']],
    ] as const)('hides retry in both views for an operator %s', async (_role, features) => {
      const harness = makeHarness({ actorFeatures: [...features] })
      const { request, run } = linkedExport(harness, 1, 'incomplete')
      run.retryable = true
      await harness.service.recoverPendingDispatches()
      const actor = { ...staffActor, features: [...features] }
      expect(await harness.service.listStaffRequests({ actor, page: 1, pageSize: 10, state: 'attention_required' }))
        .toMatchObject({ items: [{ nextAction: 'review_action' }] })
      expect(await harness.service.getStaffRequestDetail(actor, request.id))
        .toMatchObject({ nextAction: 'review_action', linkedRun: { retryable: false } })
      await expect(harness.service.retryLinkedRun({ actor, requestId: request.id })).rejects.toMatchObject({ code: 'forbidden' })
      expect(harness.subjectService!.retryRun).not.toHaveBeenCalled()
      expect(run.retryable).toBe(true)
    })

    it('rechecks the export grant in the request organization when retrying from a stale inbox', async () => {
      const harness = makeHarness()
      const { request, run } = linkedExport(harness, 1, 'incomplete')
      run.retryable = true
      await harness.service.recoverPendingDispatches()
      expect(await harness.service.getStaffRequestDetail(staffActor, request.id))
        .toMatchObject({ nextAction: 'retry_run' })
      harness.rbacService.loadAcl.mockResolvedValue({
        isSuperAdmin: false,
        features: ['privacy.requests.view', 'privacy.requests.execute'],
        organizations: [orgId],
      })
      await expect(harness.service.retryLinkedRun({ actor: staffActor, requestId: request.id }))
        .rejects.toMatchObject({ code: 'forbidden' })
      expect(harness.rbacService.loadAcl).toHaveBeenCalledWith(staffUserId, { tenantId, organizationId: orgId })
      expect(harness.subjectService!.retryRun).not.toHaveBeenCalled()
      expect(run.retryable).toBe(true)
    })
  })

  it('reopens expired completed export via delivery_expired while preserving prior run reference and blocking premature duplicate exports', async () => {
    const { service, runsById } = makeHarness()
    const { request } = await service.createStaffRequest({
      actor: staffActor,
      tenantId,
      organizationId: orgId,
      requestedRight: 'access_export',
      source: 'staff_ui',
      recorderActorKind: 'staff',
      recordedByUserId: staffUserId,
      controllerReference: 'EXP-1',
      sourceIp: null,
      sourceIpAttribution: 'unavailable_no_proxy',
    })
    const verified = await service.verifySubject({
      actor: staffActor,
      requestId: request.id,
      subjectRef: { kind: 'customers:person', id: 'person-exp' },
      verificationMethod: 'controller_attestation',
      expectedUpdatedAt: request.updatedAt.toISOString(),
    })
    const preview = await service.previewAction({ actor: staffActor, requestId: request.id, action: 'export' })
    const review = await service.reviewAction({
      actor: staffActor,
      requestId: request.id,
      action: 'export',
      planReference: preview.planReference,
      expectedUpdatedAt: verified.updatedAt,
    })
    const confirmed = await service.confirmAction({
      actor: staffActor,
      requestId: request.id,
      reviewToken: review.reviewToken,
      confirmation: review.phrase,
      expectedUpdatedAt: review.requestVersion,
    })
    const run = runsById.get(confirmed.runId!)!
    runsById.set(run.runId, { ...run, status: 'completed', appliedEffects: true, archiveExpired: true })
    const ready = await service.getStaffRequestDetail(staffActor, request.id)

    // Duplicate export blocked until delivery_expired is recorded
    await expect(
      service.previewAction({ actor: staffActor, requestId: request.id, action: 'export' }),
    ).rejects.toMatchObject({ code: 'delivery_not_expired', status: 409 })

    const reopened = await service.closeRequest({
      actor: staffActor,
      requestId: request.id,
      disposition: 'delivery_expired',
      expectedUpdatedAt: ready.updatedAt,
    })
    expect(reopened.state).toBe('in_review')
    expect(reopened.linkedRunId).toBe(confirmed.runId)

    // After delivery_expired, response_sent is rejected on that expired export
    await expect(
      service.closeRequest({
        actor: staffActor,
        requestId: request.id,
        disposition: 'response_sent',
        expectedUpdatedAt: reopened.updatedAt,
      }),
    ).rejects.toMatchObject({ code: 'response_requires_completed_run', status: 422 })

    // Duplicate delivery_expired is blocked, while non-run closure (e.g., withdrawn) succeeds after expired export
    await expect(
      service.closeRequest({
        actor: staffActor,
        requestId: request.id,
        disposition: 'delivery_expired',
        expectedUpdatedAt: reopened.updatedAt,
      }),
    ).rejects.toMatchObject({ code: 'delivery_not_expired', status: 409 })

    const withdrawn = await service.closeRequest({
      actor: staffActor,
      requestId: request.id,
      disposition: 'withdrawn',
      expectedUpdatedAt: reopened.updatedAt,
    })
    expect(withdrawn.state).toBe('closed')
    expect(withdrawn.disposition).toBe('withdrawn')
  })

  it('handles multi-byte confirmation phrases safely, rejects replaying pre-admission refused tokens, and narrows RBAC feature org access', async () => {
    // Multi-byte UTF-8 phrases of same JS string length as ASCII must return false without throwing RangeError
    expect(matchesConfirmationPhrase('LÖSCHEN', 'AAAAAAA')).toBe(false)
    expect(matchesConfirmationPhrase('삭제확인', 'ABCD')).toBe(false)
    expect(matchesConfirmationPhrase('  LÖSCHEN  ', 'LÖSCHEN')).toBe(true)

    // Replay of a reviewToken whose action was refused pre-admission throws terminal error instead of returning 202
    const { service, rbacService } = makeHarness()
    const { request } = await service.createStaffRequest({
      actor: staffActor,
      tenantId,
      organizationId: orgId,
      requestedRight: 'removal',
      source: 'staff_api',
      recorderActorKind: 'staff',
      recordedByUserId: staffUserId,
      controllerReference: 'REPLAY-REFUSE',
      sourceIp: null,
      sourceIpAttribution: 'unavailable_no_proxy',
    })
    const verified = await service.verifySubject({
      actor: staffActor,
      requestId: request.id,
      subjectRef: { kind: 'customers:person', id: 'person-refuse' },
      verificationMethod: 'support_kba',
      expectedUpdatedAt: request.updatedAt.toISOString(),
    })
    const preview = await service.previewAction({ actor: staffActor, requestId: request.id, action: 'anonymize' })
    const review = await service.reviewAction({
      actor: staffActor,
      requestId: request.id,
      action: 'anonymize',
      planReference: preview.planReference,
      expectedUpdatedAt: verified.updatedAt,
    })
    rbacService.loadAcl.mockResolvedValueOnce({ isSuperAdmin: false, features: ['privacy.requests.view'], organizations: [orgId] })
    await expect(
      service.confirmAction({
        actor: staffActor,
        requestId: request.id,
        reviewToken: review.reviewToken,
        confirmation: review.phrase,
        expectedUpdatedAt: review.requestVersion,
      }),
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 })

    // Replaying the same refused token must still reject cleanly, never returning 202 with runId: null
    await expect(
      service.confirmAction({
        actor: staffActor,
        requestId: request.id,
        reviewToken: review.reviewToken,
        confirmation: review.phrase,
        expectedUpdatedAt: review.requestVersion,
      }),
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 })

    // resolveScopedOrganizations honors filterOrganizationIds and fails closed when restricted without narrowing
    const orgA = '00000000-0000-4000-8000-0000000000a1'
    const orgB = '00000000-0000-4000-8000-0000000000b2'
    const mockContainer = {
      hasRegistration: (k: string) => k === 'em',
      resolve: () => ({
        fork: () => ({
          getConnection: () => ({
            execute: jest.fn(async () => [
              { id: orgA, ancestorIds: [] },
              { id: orgB, ancestorIds: [] },
            ]),
          }),
        }),
      }),
    } as unknown as AwilixContainer
    const narrowed = await resolveScopedOrganizations(
      mockContainer,
      {
        loadAcl: jest.fn(),
        resolveFeatureOrganizationAccess: jest.fn(async () => ({
          unrestricted: false,
          filterOrganizationIds: (candidates) => candidates.filter((c) => c.id === orgB).map((c) => c.id),
        })),
      },
      staffUserId,
      tenantId,
      [orgA, orgB],
      ['privacy.requests.view'],
      false,
    )
    expect(narrowed).toEqual([orgB])

    const failClosed = await resolveScopedOrganizations(
      mockContainer,
      {
        loadAcl: jest.fn(),
        resolveFeatureOrganizationAccess: jest.fn(async () => ({ unrestricted: false })),
      },
      staffUserId,
      tenantId,
      [orgA, orgB],
      ['privacy.requests.view'],
      false,
    )
    expect(failClosed).toEqual([])
  })

  it('gracefully handles missing Data Exit service: intake/triage work while verify/preview return 503', async () => {
    const { service } = makeHarness({ subjectService: null })
    const caps = await service.getDataExitCapabilities({ tenantId, organizationId: orgId })
    expect(caps.available).toBe(false)

    const { request } = await service.createStaffRequest({
      actor: staffActor,
      tenantId,
      organizationId: orgId,
      requestedRight: 'access_export',
      source: 'staff_ui',
      recorderActorKind: 'staff',
      recordedByUserId: staffUserId,
      controllerReference: 'NO-DX',
      sourceIp: null,
      sourceIpAttribution: 'unavailable_no_proxy',
    })
    await expect(
      service.verifySubject({
        actor: staffActor,
        requestId: request.id,
        subjectRef: { kind: 'customers:person', id: 'p-1' },
        verificationMethod: 'controller_attestation',
        expectedUpdatedAt: request.updatedAt.toISOString(),
      }),
    ).rejects.toMatchObject({ code: 'data_exit_unavailable', status: 503 })

    // Triage/close still works without Data Exit
    const closed = await service.closeRequest({
      actor: staffActor,
      requestId: request.id,
      disposition: 'rejected_unverified',
      expectedUpdatedAt: request.updatedAt.toISOString(),
    })
    expect(closed.state).toBe('closed')
    void DataExitSubjectError
  })

  it('keeps deferred dispatch frozen, reconciles post-admission even after actor revocation, validates planReference, protects retry/approve, and avoids cross-scope existence oracle', async () => {
    const { service, subjectService, runsById, runsByOrigin, rbacService } = makeHarness()

    // Non-UUID & cross-tenant/org return 404 not_found (never 403/500)
    await expect(service.getStaffRequestDetail(staffActor, 'not-a-uuid')).rejects.toMatchObject({ code: 'not_found', status: 404 })

    const { request } = await service.createStaffRequest({
      actor: staffActor,
      tenantId,
      organizationId: orgId,
      requestedRight: 'access_export',
      source: 'staff_api',
      recorderActorKind: 'staff',
      recordedByUserId: staffUserId,
      controllerReference: 'DEFER-1',
      sourceIp: null,
      sourceIpAttribution: 'unavailable_no_proxy',
    })
    await expect(
      service.getStaffRequestDetail({ ...staffActor, allowedOrganizationIds: ['00000000-0000-4000-8000-000000000999'] }, request.id),
    ).rejects.toMatchObject({ code: 'not_found', status: 404 })

    // Retry rejects when no linkedRunId exists (even if caller passes a foreign runId)
    await expect(
      service.retryLinkedRun({ actor: staffActor, requestId: request.id, runId: '00000000-0000-4000-8000-000000000888' }),
    ).rejects.toMatchObject({ code: 'retry_unavailable', status: 422 })

    const verified = await service.verifySubject({
      actor: staffActor,
      requestId: request.id,
      subjectRef: { kind: 'customers:person', id: 'person-defer', maskedLabel: 'alice@example.com' },
      verificationMethod: 'controller_attestation',
      expectedUpdatedAt: request.updatedAt.toISOString(),
    })
    // Unmasked email in maskedLabel is sanitized
    expect(verified.verifiedSubject?.maskedLabel).not.toContain('alice@example.com')

    const preview = await service.previewAction({ actor: staffActor, requestId: request.id, action: 'export' })
    // Bogus planReference rejected at reviewAction
    await expect(
      service.reviewAction({
        actor: staffActor,
        requestId: request.id,
        action: 'export',
        planReference: 'bogus-tampered-plan-reference',
        expectedUpdatedAt: verified.updatedAt,
      }),
    ).rejects.toMatchObject({ code: 'plan_mismatch', status: 409 })

    const reviewed = await service.reviewAction({
      actor: staffActor,
      requestId: request.id,
      action: 'export',
      planReference: preview.planReference,
      expectedUpdatedAt: verified.updatedAt,
    })

    // Simulate transient run_limit on first dispatch -> attention_required, STILL FROZEN
    ;(subjectService!.admitAction as jest.Mock).mockRejectedValueOnce(new DataExitSubjectError('run_limit', 'busy'))
    const deferred = await service.confirmAction({
      actor: staffActor,
      requestId: request.id,
      reviewToken: reviewed.reviewToken,
      confirmation: reviewed.phrase,
      expectedUpdatedAt: reviewed.requestVersion,
    })
    expect(deferred.status).toBe('attention_required')
    expect(deferred.runId).toBeNull()

    const deferredDetail = await service.getStaffRequestDetail(staffActor, request.id)
    // Verify and close are both blocked while live dispatching action exists
    await expect(
      service.verifySubject({
        actor: staffActor,
        requestId: request.id,
        subjectRef: { kind: 'customers:person', id: 'person-hijack' },
        verificationMethod: 'controller_attestation',
        expectedUpdatedAt: deferredDetail.updatedAt,
      }),
    ).rejects.toMatchObject({ code: 'case_frozen', status: 409 })
    await expect(
      service.closeRequest({
        actor: staffActor,
        requestId: request.id,
        disposition: 'withdrawn',
        expectedUpdatedAt: deferredDetail.updatedAt,
      }),
    ).rejects.toMatchObject({ code: 'cannot_close_active_run', status: 409 })

    // Simulate crash-after-admission: Data Exit already has the run by originKey AND actor permissions were revoked
    const originKey = `privacy:${request.id}:${reviewed.attemptId}`
    const recoveredRunId = '00000000-0000-4000-8000-000000000444'
    const recoveredRun: DataExitSubjectRunSummary = {
      runId: recoveredRunId,
      kind: 'subject',
      action: 'export',
      status: 'incomplete',
      tenantId,
      organizationId: orgId,
      originKey,
      progressJobId: null,
      requiresIndependentApproval: false,
      appliedEffects: true,
      archiveExpired: false,
      retentionExpiresAt: null,
      createdAt: new Date().toISOString(),
      finishedAt: null,
      errorCode: 'worker_crash',
      retryable: true,
    }
    runsById.set(recoveredRunId, recoveredRun)
    runsByOrigin.set(originKey, recoveredRun)
    const prevLoadAcl = rbacService.loadAcl.getMockImplementation()
    rbacService.loadAcl.mockResolvedValue({ isSuperAdmin: false, features: [], organizations: [] })
    const recovered = await service.recoverPendingDispatches()
    if (prevLoadAcl) rbacService.loadAcl.mockImplementation(prevLoadAcl)
    expect(recovered.processed).toBe(1)

    const afterRecover = await service.getStaffRequestDetail(staffActor, request.id)
    expect(afterRecover.linkedRunId).toBe(recoveredRunId)
    expect(afterRecover.linkedRunStatus).toBe('incomplete')

    // Incomplete linked run can be retried and logs action_retried
    const afterRetry = await service.retryLinkedRun({ actor: staffActor, requestId: request.id })
    expect(afterRetry.events.some((e) => e.decisionCode === 'action_retried')).toBe(true)

    // Independent approver without privacy.requests.execute can still call approveLinkedRun
    const approverOnlyActor = {
      ...staffActor,
      userId: secondStaffId,
      features: ['privacy.requests.view', 'data_exit.subject_erasure_approve', 'data_exit.subject_export'],
    }
    const afterApprove = await service.approveLinkedRun({
      actor: approverOnlyActor,
      requestId: request.id,
      runId: recoveredRunId,
      approvalProof: 'independent-proof',
    })
    expect(afterApprove.events.some((e) => e.decisionCode === 'action_approved')).toBe(true)
  })
})
