/** @jest-environment node */

import { describe, it, expect, beforeEach, jest } from '@jest/globals'
import type { AwilixContainer } from 'awilix'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE } from '@open-mercato/shared/lib/auth/organizationScope'
import type { OrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '11111111-1111-4111-8111-111111111112'
const HOME_ORG_A = '22222222-2222-4222-8222-22222222222a'
const AUTHZ_ORG_B = '22222222-2222-4222-8222-22222222222b'
const ACTOR_ID = '33333333-3333-4333-8333-333333333333'
const MEMBER_A = '44444444-4444-4444-8444-44444444444a'
const MEMBER_B = '44444444-4444-4444-8444-44444444444b'
const RULE_A_ID = '55555555-5555-4555-8555-55555555555a'
const RULE_B_ID = '55555555-5555-4555-8555-55555555555b'
const RULE_SET_A_ID = '66666666-6666-4666-8666-66666666666a'

let currentAuth: {
  sub: string
  tenantId: string | null
  orgId: string | null
  isSuperAdmin?: boolean
  actorTenantId?: string | null
  actorOrgId?: string | null
} = {
  sub: ACTOR_ID,
  tenantId: TENANT_ID,
  orgId: HOME_ORG_A,
  isSuperAdmin: false,
}

let currentScope: OrganizationScope = {
  tenantId: TENANT_ID,
  selectedId: AUTHZ_ORG_B,
  filterIds: [AUTHZ_ORG_B],
  allowedIds: [AUTHZ_ORG_B],
}

let featureRejected = false
let ruleRecords: Array<{
  id: string
  tenantId: string
  organizationId: string
  subjectType: string
  subjectId: string
  kind: string
  deletedAt: null
}> = []

const resolveOrganizationScopeForRequestMock = jest.fn(async (args?: { selectedId?: string | null }) => {
  if (args?.selectedId) {
    return {
      tenantId: TENANT_ID,
      selectedId: args.selectedId,
      filterIds: [args.selectedId],
      allowedIds: [args.selectedId],
    }
  }
  return currentScope
})
const isSelectionRejectedByFeatureScopeMock = jest.fn(() => featureRejected)
const commandBusExecuteMock = jest.fn(async () => ({
  result: { ruleId: RULE_B_ID, ruleSetId: '77777777-7777-4777-8777-777777777777' },
  logEntry: null,
}))
const findOneWithDecryptionMock = jest.fn(async (_em: unknown, _entity: unknown, where: Record<string, unknown>) => {
  return ruleRecords.find((record) =>
    record.id === where.id
    && (!where.tenantId || record.tenantId === where.tenantId)
    && (!where.organizationId || record.organizationId === where.organizationId),
  ) ?? null
})
const findWithDecryptionMock = jest.fn(async () => [])
const userHasAllFeaturesMock = jest.fn(async (
  _userId: string,
  _features: string[],
  scope: { tenantId: string | null; organizationId: string | null },
) => scope.organizationId === AUTHZ_ORG_B || currentAuth.isSuperAdmin === true)

const resolveAvailabilityWriteAccessMock = jest.fn(async (ctx: {
  organizationId?: string | null
  selectedOrganizationId?: string | null
  auth?: { isSuperAdmin?: boolean; orgId?: string | null } | null
}) => {
  const orgId = ctx.organizationId ?? ctx.selectedOrganizationId ?? null
  const allowed = ctx.auth?.isSuperAdmin === true || orgId === AUTHZ_ORG_B
  return {
    canManageAll: allowed,
    canManageSelf: allowed,
    canManageUnavailability: allowed,
    memberId: null,
    tenantId: TENANT_ID,
    organizationId: orgId,
  }
})

const container = {
  resolve: jest.fn((name: string, opts?: { allowUnregistered?: boolean }) => {
    if (name === 'availabilityAccessResolver') {
      return { resolveAvailabilityWriteAccess: resolveAvailabilityWriteAccessMock }
    }
    if (name === 'rbacService') return { userHasAllFeatures: userHasAllFeaturesMock }
    if (name === 'commandBus') return { execute: commandBusExecuteMock }
    if (name === 'em') return {}
    if (opts?.allowUnregistered) return undefined
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
} as unknown as AwilixContainer

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => currentAuth),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeForRequestMock(...(args as [{ selectedId?: string | null }?])),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => isSelectionRejectedByFeatureScopeMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...(args as [unknown, unknown, Record<string, unknown>])),
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/mutation-guard-service', () => ({
  resolveCrudMutationGuardService: () => null,
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn(async () => ({
    ok: true,
    modifiedPayload: null,
    runAfterSuccess: async () => undefined,
  })),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: jest.fn(() => ({ reportError: jest.fn() })),
}))

import {
  assertAvailabilityWriteAccess,
  resolveAvailabilityWriteAccess,
} from '../api/access'
import {
  assertValidCommandOrganizationScope,
  resolveAuthorizedPlannerCrudWriteScope,
  resolveAuthorizedPlannerRequestContext,
} from '../lib/authorizedOrgScope'
import { commandActorScope } from '../commands/shared'
import { POST as postWeekly } from '../api/availability-weekly'
import { POST as postDateSpecific } from '../api/availability-date-specific'
import { POST as postRule, PUT as putRule, DELETE as deleteRule } from '../api/availability'
import { POST as postRuleSet, PUT as putRuleSet, DELETE as deleteRuleSet } from '../api/availability-rule-sets'

const translate = (_key: string, fallback?: string) => fallback ?? _key

function makeRequest(path: string, body?: unknown, options: { method?: string; cookie?: string } = {}): Request {
  const method = options.method ?? 'POST'
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (options.cookie) headers.cookie = options.cookie
  return new Request(`http://localhost/api/planner/${path}`, {
    method,
    headers,
    ...(body === undefined || method === 'DELETE' ? {} : { body: JSON.stringify(body) }),
  })
}

function buildCrudCtx(overrides: Partial<CrudCtx> = {}): CrudCtx {
  return {
    container,
    auth: currentAuth,
    organizationScope: currentScope,
    selectedOrganizationId: currentScope.selectedId ?? null,
    organizationIds: Array.isArray(currentScope.filterIds) ? currentScope.filterIds : null,
    request: makeRequest('availability'),
    ...overrides,
  }
}

describe('planner authorized organization scope enforcement', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    featureRejected = false
    currentAuth = {
      sub: ACTOR_ID,
      tenantId: TENANT_ID,
      orgId: HOME_ORG_A,
      isSuperAdmin: false,
    }
    currentScope = {
      tenantId: TENANT_ID,
      selectedId: AUTHZ_ORG_B,
      filterIds: [AUTHZ_ORG_B],
      allowedIds: [AUTHZ_ORG_B],
    }
    ruleRecords = [
      {
        id: RULE_A_ID,
        tenantId: TENANT_ID,
        organizationId: HOME_ORG_A,
        subjectType: 'member',
        subjectId: MEMBER_A,
        kind: 'availability',
        deletedAt: null,
      },
      {
        id: RULE_B_ID,
        tenantId: TENANT_ID,
        organizationId: AUTHZ_ORG_B,
        subjectType: 'member',
        subjectId: MEMBER_B,
        kind: 'availability',
        deletedAt: null,
      },
    ]
  })

  describe('api/access.ts — no raw auth.orgId fallback', () => {
    it('does not fall back to ctx.auth.orgId when resolver is missing', async () => {
      const emptyContainer = {
        resolve: jest.fn(() => undefined),
      } as unknown as AwilixContainer

      const access = await resolveAvailabilityWriteAccess({
        container: emptyContainer,
        auth: currentAuth,
        selectedOrganizationId: null,
        organizationId: null,
      })

      expect(access.unregistered).toBe(true)
      expect(access.organizationId).toBeNull()
    })

    it('fails closed without invoking resolver for non-superadmin when no authorized org is selected even if auth.orgId is set', async () => {
      const access = await resolveAvailabilityWriteAccess({
        container,
        auth: currentAuth,
        selectedOrganizationId: null,
        organizationId: null,
      })

      expect(access).toEqual({
        canManageAll: false,
        canManageSelf: false,
        canManageUnavailability: false,
        memberId: null,
        tenantId: TENANT_ID,
        organizationId: null,
      })
      expect(resolveAvailabilityWriteAccessMock).not.toHaveBeenCalled()

      await expect(
        assertAvailabilityWriteAccess(
          {
            container,
            auth: currentAuth,
            selectedOrganizationId: null,
            organizationId: null,
          },
          { subjectType: 'member', subjectId: MEMBER_A },
          translate,
        ),
      ).rejects.toMatchObject({ status: 403 })
    })

    it('passes normalized organizationId and scrubbed auth.orgId to resolver', async () => {
      const access = await resolveAvailabilityWriteAccess({
        container,
        auth: currentAuth,
        selectedOrganizationId: AUTHZ_ORG_B,
      })

      expect(access.canManageAll).toBe(true)
      expect(access.organizationId).toBe(AUTHZ_ORG_B)
      expect(resolveAvailabilityWriteAccessMock).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: AUTHZ_ORG_B,
          selectedOrganizationId: AUTHZ_ORG_B,
          auth: expect.objectContaining({ orgId: AUTHZ_ORG_B }),
        }),
      )
    })
  })

  describe('lib/authorizedOrgScope.ts — request and CRUD scope helpers', () => {
    it('rejects __all__ (selectedId=null) with 400 organization_scope_required instead of falling back to home auth.orgId', async () => {
      currentScope = {
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [AUTHZ_ORG_B],
        allowedIds: [AUTHZ_ORG_B],
      }
      const req = makeRequest('availability-weekly', {}, { cookie: 'om_selected_org=__all__' })

      let caught: unknown
      try {
        await resolveAuthorizedPlannerRequestContext({
          container,
          auth: currentAuth,
          scope: currentScope,
          request: req,
          translate,
        })
      } catch (err) {
        caught = err
      }
      expect(isCrudHttpError(caught)).toBe(true)
      expect((caught as { status: number; body: { code?: string } }).status).toBe(400)
      expect((caught as { body: { code?: string } }).body.code).toBe(ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE)

      let crudCaught: unknown
      try {
        resolveAuthorizedPlannerCrudWriteScope(buildCrudCtx({ request: req }), translate)
      } catch (err) {
        crudCaught = err
      }
      expect(isCrudHttpError(crudCaught)).toBe(true)
      expect((crudCaught as { status: number; body: { code?: string } }).status).toBe(400)
      expect((crudCaught as { body: { code?: string } }).body.code).toBe(ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE)
    })

    it('rejects superadmin under explicit om_selected_org=__all__ with 400 organization_scope_required', async () => {
      currentAuth = {
        sub: ACTOR_ID,
        tenantId: TENANT_ID,
        orgId: HOME_ORG_A,
        isSuperAdmin: true,
      }
      currentScope = {
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: null,
        allowedIds: null,
      }
      const req = makeRequest('availability-weekly', {}, { cookie: 'om_selected_org=__all__' })

      await expect(
        resolveAuthorizedPlannerRequestContext({
          container,
          auth: currentAuth,
          scope: currentScope,
          request: req,
          translate,
        }),
      ).rejects.toMatchObject({
        status: 400,
        body: expect.objectContaining({ code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE }),
      })

      expect(() =>
        resolveAuthorizedPlannerCrudWriteScope(
          buildCrudCtx({ request: req }),
          translate,
          { allowSuperAdminUnselected: true },
        ),
      ).toThrow(expect.objectContaining({
        status: 400,
        body: expect.objectContaining({ code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE }),
      }))
    })

    it('allows superadmin default home org when no om_selected_org cookie is present', async () => {
      currentAuth = {
        sub: ACTOR_ID,
        tenantId: TENANT_ID,
        orgId: HOME_ORG_A,
        isSuperAdmin: true,
      }
      currentScope = {
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: null,
        allowedIds: null,
      }
      const req = makeRequest('availability-weekly', {})

      const ctx = await resolveAuthorizedPlannerRequestContext({
        container,
        auth: currentAuth,
        scope: currentScope,
        request: req,
        translate,
      })
      expect(ctx.selectedOrganizationId).toBe(HOME_ORG_A)
      expect(ctx.organizationIds).toEqual([HOME_ORG_A])
    })

    it('rejects selectionRejected with 422 organization_selection_invalid and feature-rejected selection with 403', async () => {
      currentScope = {
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [AUTHZ_ORG_B],
        allowedIds: [AUTHZ_ORG_B],
        selectionRejected: true,
      }
      const req = makeRequest('availability-weekly', {}, { cookie: `om_selected_org=${HOME_ORG_A}` })

      await expect(
        resolveAuthorizedPlannerRequestContext({
          container,
          auth: currentAuth,
          scope: currentScope,
          request: req,
          translate,
        }),
      ).rejects.toMatchObject({
        status: 422,
        body: expect.objectContaining({ code: 'organization_selection_invalid' }),
      })

      featureRejected = true
      await expect(
        resolveAuthorizedPlannerRequestContext({
          container,
          auth: currentAuth,
          scope: currentScope,
          request: req,
          translate,
        }),
      ).rejects.toMatchObject({ status: 403 })
    })

    it('rejects empty scope and cross-tenant mismatch with 403', async () => {
      currentScope = {
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [],
        allowedIds: [],
      }
      await expect(
        resolveAuthorizedPlannerRequestContext({
          container,
          auth: currentAuth,
          scope: currentScope,
          request: makeRequest('availability-weekly'),
          translate,
        }),
      ).rejects.toMatchObject({ status: 403 })

      currentScope = {
        tenantId: OTHER_TENANT_ID,
        selectedId: AUTHZ_ORG_B,
        filterIds: [AUTHZ_ORG_B],
        allowedIds: [AUTHZ_ORG_B],
      }
      await expect(
        resolveAuthorizedPlannerRequestContext({
          container,
          auth: currentAuth,
          scope: currentScope,
          request: makeRequest('availability-weekly'),
          translate,
        }),
      ).rejects.toMatchObject({ status: 403 })
    })
  })

  describe('planner route handlers — weekly, date-specific, availability, availability-rule-sets', () => {
    it('rejects __all__ writes with 400 organization_scope_required across all four planner endpoints', async () => {
      currentScope = {
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [AUTHZ_ORG_B],
        allowedIds: [AUTHZ_ORG_B],
      }
      const cookie = 'om_selected_org=__all__'

      const weekly = await postWeekly(makeRequest('availability-weekly', {
        subjectType: 'member',
        subjectId: MEMBER_B,
        timezone: 'UTC',
        windows: [{ weekday: 1, start: '09:00', end: '17:00' }],
      }, { cookie }))
      expect(weekly.status).toBe(400)
      await expect(weekly.json()).resolves.toMatchObject({ code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE })

      const dateSpecific = await postDateSpecific(makeRequest('availability-date-specific', {
        subjectType: 'member',
        subjectId: MEMBER_B,
        timezone: 'UTC',
        date: '2026-06-15',
        windows: [{ start: '09:00', end: '17:00' }],
      }, { cookie }))
      expect(dateSpecific.status).toBe(400)
      await expect(dateSpecific.json()).resolves.toMatchObject({ code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE })

      const rulePost = await postRule(makeRequest('availability', {
        subjectType: 'member',
        subjectId: MEMBER_B,
        timezone: 'UTC',
        rrule: 'DTSTART:20260601T090000Z\nDURATION:PT8H\nRRULE:FREQ=WEEKLY;BYDAY=MO',
      }, { cookie }))
      expect(rulePost.status).toBe(400)
      await expect(rulePost.json()).resolves.toMatchObject({ code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE })

      const rulePut = await putRule(makeRequest('availability', {
        id: RULE_B_ID,
        note: 'Updated',
      }, { method: 'PUT', cookie }))
      expect(rulePut.status).toBe(400)
      await expect(rulePut.json()).resolves.toMatchObject({ code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE })

      const ruleDelete = await deleteRule(makeRequest(`availability?id=${RULE_B_ID}`, undefined, {
        method: 'DELETE',
        cookie,
      }))
      expect(ruleDelete.status).toBe(400)
      await expect(ruleDelete.json()).resolves.toMatchObject({ code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE })

      const ruleSetPost = await postRuleSet(makeRequest('availability-rule-sets', {
        name: 'Default',
        timezone: 'UTC',
      }, { cookie }))
      expect(ruleSetPost.status).toBe(400)
      await expect(ruleSetPost.json()).resolves.toMatchObject({ code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE })

      const ruleSetPut = await putRuleSet(makeRequest('availability-rule-sets', {
        id: RULE_SET_A_ID,
        name: 'Updated',
      }, { method: 'PUT', cookie }))
      expect(ruleSetPut.status).toBe(400)
      await expect(ruleSetPut.json()).resolves.toMatchObject({ code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE })

      const ruleSetDelete = await deleteRuleSet(makeRequest(`availability-rule-sets?id=${RULE_SET_A_ID}`, undefined, {
        method: 'DELETE',
        cookie,
      }))
      expect(ruleSetDelete.status).toBe(400)
      await expect(ruleSetDelete.json()).resolves.toMatchObject({ code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE })

      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })

    it('rejects selectionRejected with 422 organization_selection_invalid across all four planner endpoints', async () => {
      currentScope = {
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [AUTHZ_ORG_B],
        allowedIds: [AUTHZ_ORG_B],
        selectionRejected: true,
      }
      const cookie = `om_selected_org=${HOME_ORG_A}`

      const weekly = await postWeekly(makeRequest('availability-weekly', {
        subjectType: 'member',
        subjectId: MEMBER_B,
        timezone: 'UTC',
        windows: [{ weekday: 1, start: '09:00', end: '17:00' }],
      }, { cookie }))
      expect(weekly.status).toBe(422)
      await expect(weekly.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })

      const dateSpecific = await postDateSpecific(makeRequest('availability-date-specific', {
        subjectType: 'member',
        subjectId: MEMBER_B,
        timezone: 'UTC',
        date: '2026-06-15',
        windows: [{ start: '09:00', end: '17:00' }],
      }, { cookie }))
      expect(dateSpecific.status).toBe(422)
      await expect(dateSpecific.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })

      const rulePost = await postRule(makeRequest('availability', {
        subjectType: 'member',
        subjectId: MEMBER_B,
        timezone: 'UTC',
        rrule: 'DTSTART:20260601T090000Z\nDURATION:PT8H\nRRULE:FREQ=WEEKLY;BYDAY=MO',
      }, { cookie }))
      expect(rulePost.status).toBe(422)
      await expect(rulePost.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })

      const ruleSetPost = await postRuleSet(makeRequest('availability-rule-sets', {
        name: 'Default',
        timezone: 'UTC',
      }, { cookie }))
      expect(ruleSetPost.status).toBe(422)
      await expect(ruleSetPost.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })

      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })

    it('rejects explicitly empty organization scope with 403 across all four planner endpoints', async () => {
      currentScope = {
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [],
        allowedIds: [],
      }

      const weekly = await postWeekly(makeRequest('availability-weekly', {
        subjectType: 'member',
        subjectId: MEMBER_B,
        timezone: 'UTC',
        windows: [{ weekday: 1, start: '09:00', end: '17:00' }],
      }))
      expect(weekly.status).toBe(403)

      const dateSpecific = await postDateSpecific(makeRequest('availability-date-specific', {
        subjectType: 'member',
        subjectId: MEMBER_B,
        timezone: 'UTC',
        date: '2026-06-15',
        windows: [{ start: '09:00', end: '17:00' }],
      }))
      expect(dateSpecific.status).toBe(403)

      const rulePost = await postRule(makeRequest('availability', {
        subjectType: 'member',
        subjectId: MEMBER_B,
        timezone: 'UTC',
        rrule: 'DTSTART:20260601T090000Z\nDURATION:PT8H\nRRULE:FREQ=WEEKLY;BYDAY=MO',
      }))
      expect(rulePost.status).toBe(403)

      const ruleSetPost = await postRuleSet(makeRequest('availability-rule-sets', {
        name: 'Default',
        timezone: 'UTC',
      }))
      expect(ruleSetPost.status).toBe(403)

      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })

    it('writes strictly to authorized org B (never home org A) and scopes PUT/DELETE lookups to org B', async () => {
      const weekly = await postWeekly(makeRequest('availability-weekly', {
        subjectType: 'member',
        subjectId: MEMBER_B,
        timezone: 'UTC',
        windows: [{ weekday: 1, start: '09:00', end: '17:00' }],
      }))
      expect(weekly.status).toBe(200)
      expect(commandBusExecuteMock).toHaveBeenLastCalledWith(
        'planner.availability.weekly.replace',
        expect.objectContaining({
          input: expect.objectContaining({ organizationId: AUTHZ_ORG_B }),
          ctx: expect.objectContaining({
            selectedOrganizationId: AUTHZ_ORG_B,
            organizationIds: [AUTHZ_ORG_B],
          }),
        }),
      )

      const dateSpecific = await postDateSpecific(makeRequest('availability-date-specific', {
        subjectType: 'member',
        subjectId: MEMBER_B,
        timezone: 'UTC',
        date: '2026-06-15',
        windows: [{ start: '09:00', end: '17:00' }],
      }))
      expect(dateSpecific.status).toBe(200)
      expect(commandBusExecuteMock).toHaveBeenLastCalledWith(
        'planner.availability.date-specific.replace',
        expect.objectContaining({
          input: expect.objectContaining({ organizationId: AUTHZ_ORG_B }),
          ctx: expect.objectContaining({
            selectedOrganizationId: AUTHZ_ORG_B,
            organizationIds: [AUTHZ_ORG_B],
          }),
        }),
      )

      const rulePost = await postRule(makeRequest('availability', {
        subjectType: 'member',
        subjectId: MEMBER_B,
        timezone: 'UTC',
        rrule: 'DTSTART:20260601T090000Z\nDURATION:PT8H\nRRULE:FREQ=WEEKLY;BYDAY=MO',
      }))
      expect(rulePost.status).toBe(201)
      expect(commandBusExecuteMock).toHaveBeenLastCalledWith(
        'planner.availability.create',
        expect.objectContaining({
          input: expect.objectContaining({ organizationId: AUTHZ_ORG_B }),
        }),
      )

      // PUT /api/planner/availability targeting org A rule ID must scope lookup to org B (not home org A)
      findOneWithDecryptionMock.mockClear()
      await putRule(makeRequest('availability', { id: RULE_A_ID, note: 'Tamper' }, { method: 'PUT' }))
      expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ id: RULE_A_ID, tenantId: TENANT_ID, organizationId: AUTHZ_ORG_B }),
        undefined,
        { tenantId: TENANT_ID, organizationId: AUTHZ_ORG_B },
      )
    })
  })

  describe('commands/shared.ts — commandActorScope never falls back to raw auth.orgId', () => {
    it('fails closed when selectedOrganizationId is null even if auth.orgId is set', () => {
      const ctx = {
        container,
        auth: { sub: ACTOR_ID, tenantId: TENANT_ID, orgId: HOME_ORG_A, isSuperAdmin: false },
        selectedOrganizationId: null,
        organizationIds: [AUTHZ_ORG_B],
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: [AUTHZ_ORG_B],
          allowedIds: [AUTHZ_ORG_B],
        },
      } as unknown as CommandRuntimeContext

      expect(commandActorScope(ctx)).toEqual({
        tenantId: TENANT_ID,
        organizationId: null,
        requireTenant: true,
        requireOrganization: true,
      })
    })

    it('never grants unrestricted organization access to a non-superadmin even when allowedIds is null', () => {
      const ctx = {
        container,
        auth: { sub: ACTOR_ID, tenantId: TENANT_ID, orgId: HOME_ORG_A, isSuperAdmin: false },
        selectedOrganizationId: null,
        organizationIds: null,
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: null,
          allowedIds: null,
        },
      } as unknown as CommandRuntimeContext

      expect(commandActorScope(ctx)).toEqual({
        tenantId: TENANT_ID,
        organizationId: null,
        requireTenant: true,
        requireOrganization: true,
      })
    })

    it('fails closed when organizationScope is rejected or empty', () => {
      const rejectedCtx = {
        container,
        auth: { sub: ACTOR_ID, tenantId: TENANT_ID, orgId: HOME_ORG_A, isSuperAdmin: false },
        selectedOrganizationId: AUTHZ_ORG_B,
        organizationIds: [],
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: [],
          allowedIds: [],
          selectionRejected: true,
        },
      } as unknown as CommandRuntimeContext

      expect(commandActorScope(rejectedCtx)).toEqual({
        tenantId: null,
        organizationId: null,
        requireTenant: true,
        requireOrganization: true,
      })
    })

    it('scopes superadmin to explicit selectedOrganizationId when one is selected', () => {
      const ctx = {
        container,
        auth: { sub: ACTOR_ID, tenantId: TENANT_ID, orgId: HOME_ORG_A, isSuperAdmin: true },
        selectedOrganizationId: AUTHZ_ORG_B,
        organizationIds: [AUTHZ_ORG_B],
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: AUTHZ_ORG_B,
          filterIds: [AUTHZ_ORG_B],
          allowedIds: null,
        },
      } as unknown as CommandRuntimeContext

      expect(commandActorScope(ctx)).toEqual({
        tenantId: TENANT_ID,
        organizationId: AUTHZ_ORG_B,
        requireTenant: true,
        requireOrganization: true,
      })
    })

    it('assertValidCommandOrganizationScope rejects selectionRejected (422), empty scope (403), and cross-tenant mismatch (403)', () => {
      expect(() =>
        assertValidCommandOrganizationScope({
          container,
          auth: currentAuth,
          selectedOrganizationId: null,
          organizationIds: [AUTHZ_ORG_B],
          organizationScope: {
            tenantId: TENANT_ID,
            selectedId: null,
            filterIds: [AUTHZ_ORG_B],
            allowedIds: [AUTHZ_ORG_B],
            selectionRejected: true,
          },
          request: makeRequest('availability'),
        } as unknown as CommandRuntimeContext),
      ).toThrow(expect.objectContaining({
        status: 422,
        body: expect.objectContaining({ code: 'organization_selection_invalid' }),
      }))

      expect(() =>
        assertValidCommandOrganizationScope({
          container,
          auth: currentAuth,
          selectedOrganizationId: null,
          organizationIds: [],
          organizationScope: {
            tenantId: TENANT_ID,
            selectedId: null,
            filterIds: [],
            allowedIds: [],
          },
          request: makeRequest('availability'),
        } as unknown as CommandRuntimeContext),
      ).toThrow(expect.objectContaining({ status: 403 }))

      expect(() =>
        assertValidCommandOrganizationScope({
          container,
          auth: currentAuth,
          selectedOrganizationId: AUTHZ_ORG_B,
          organizationIds: [AUTHZ_ORG_B],
          organizationScope: {
            tenantId: OTHER_TENANT_ID,
            selectedId: AUTHZ_ORG_B,
            filterIds: [AUTHZ_ORG_B],
            allowedIds: [AUTHZ_ORG_B],
          },
          request: makeRequest('availability'),
        } as unknown as CommandRuntimeContext),
      ).toThrow(expect.objectContaining({ status: 403 }))
    })
  })
})
