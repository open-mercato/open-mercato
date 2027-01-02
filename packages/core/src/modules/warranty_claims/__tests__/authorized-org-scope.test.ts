/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import type { OrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '99999999-9999-4999-8999-999999999999'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const USER_ID = '44444444-4444-4444-8444-444444444444'
const CLAIM_ID = '55555555-5555-4555-8555-555555555555'
const LINE_ID = '66666666-6666-4666-8666-666666666666'
const POLICY_ID = '77777777-7777-4777-8777-777777777777'
const ATTACHMENT_ID = '88888888-8888-4888-8888-888888888888'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn((_scope: unknown) => false)
const mockRunRouteMutationGuards = jest.fn()
const mockCommandExecute = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockQueryEngineQuery = jest.fn()
const mockCreateOrmEntity = jest.fn()
const mockUpdateOrmEntity = jest.fn()

const kyselyWhereCalls: Array<{ table: string; args: unknown[] }> = []
let kyselyExecuteResult: unknown[] = []

function makeKyselyQuery(table: string) {
  const query: Record<string, (...args: unknown[]) => unknown> = {}
  for (const method of ['select', 'distinct', 'groupBy', 'limit', 'innerJoin']) {
    query[method] = () => query
  }
  query.where = (...args: unknown[]) => {
    kyselyWhereCalls.push({ table, args })
    return query
  }
  query.execute = async () => kyselyExecuteResult
  query.executeTakeFirst = async () => undefined
  return query
}

const mockKysely = {
  selectFrom: jest.fn((table: string) => makeKyselyQuery(table)),
}

const mockEm = {
  fork: jest.fn(() => mockEm),
  getKysely: jest.fn(() => mockKysely),
  count: jest.fn(async () => 0),
  find: jest.fn(async () => []),
  findOne: jest.fn(async () => null),
  transactional: jest.fn(async (cb: (em: unknown) => Promise<unknown>) => cb(mockEm)),
}

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'commandBus') return { execute: mockCommandExecute }
    if (token === 'queryEngine') return { query: mockQueryEngineQuery }
    if (token === 'dataEngine') {
      return {
        createOrmEntity: mockCreateOrmEntity,
        updateOrmEntity: mockUpdateOrmEntity,
        emitOrmEntityEvent: jest.fn(),
        markOrmEntityChange: jest.fn(),
        flushOrmEntityChanges: jest.fn(),
      }
    }
    if (token === 'warrantyEntitlementResolver') {
      return {
        resolveEntitlement: jest.fn(async () => ({
          warrantyStatus: 'unknown',
          coverageType: null,
          expiresAt: null,
          source: null,
        })),
      }
    }
    return undefined
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
  getAuthFromCookies: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScopeForRequest(...args),
  isSelectionRejectedByFeatureScope: (scope: unknown) => mockIsSelectionRejectedByFeatureScope(scope),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => mockRunRouteMutationGuards(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

import {
  isOrganizationAllowedByScope,
  resolveAuthorizedMultiOrgReadScope,
  resolveAuthorizedSingleOrgScope,
  resolveCrudReadOrganizationScope,
  resolveCrudWriteOrganizationScope,
} from '../lib/authorizedOrgScope'
import { GET as claimsGET } from '../api/route'
import { POST as registrationsPOST, PUT as registrationsPUT } from '../api/registrations/route'
import { POST as guidesPOST, PUT as guidesPUT } from '../api/troubleshooting-guides/route'
import { GET as vendorPoliciesGET, POST as vendorPoliciesPOST, PUT as vendorPoliciesPUT } from '../api/vendor-policies/route'
import { GET as statsGET } from '../api/stats/route'
import { GET as assigneesGET } from '../api/assignees/route'
import { GET as settingsGET, PUT as settingsPUT } from '../api/settings-general/route'
import { POST as transitionPOST } from '../api/transition/route'
import { POST as submitPOST } from '../api/submit/route'
import { POST as assignPOST } from '../api/assign/route'
import { GET as eventsGET, POST as eventsPOST } from '../api/events/route'
import { GET as entitlementGET } from '../api/entitlement/route'
import { GET as riskGET } from '../api/risk/route'
import { GET as aiSuggestGET, POST as aiSuggestPOST } from '../api/ai/suggest/route'
import { GET as vendorRecoverySuggestionsGET } from '../api/vendor-recovery-suggestions/route'
import { POST as vendorRecoveryPOST } from '../api/vendor-recovery/route'
import { POST as receivingPOST } from '../api/receiving/route'
import { POST as returnLabelPOST } from '../api/return-label/route'
import { POST as salesReturnPOST } from '../api/sales-return/route'
import { POST as replacementOrderPOST } from '../api/replacement-order/route'
import { POST as creditMemoPOST } from '../api/credit-memo/route'
import { POST as aiDraftReplyPOST } from '../api/ai/draft-reply/route'
import { POST as aiAssessPOST } from '../api/ai/assess/route'
import { GET as externalClaimsGET, POST as externalClaimsPOST } from '../api/external/claims/route'
import { createClaimCommand } from '../commands/claims'
import { createClaimLineCommand } from '../commands/claim-lines'
import { saveWarrantyClaimSettingsCommand } from '../commands/settings'

const translate = (_key: string, fallback?: string) => fallback ?? _key
const containerArg = mockContainer as unknown as AwilixContainer

function makeAuth(overrides: Partial<NonNullable<AuthContext>> = {}): NonNullable<AuthContext> {
  return {
    sub: USER_ID,
    tenantId: TENANT_ID,
    orgId: ORG_A,
    isSuperAdmin: false,
    ...overrides,
  }
}

function makeCrudCtx(overrides: Partial<CrudCtx> = {}): CrudCtx {
  return {
    container: mockContainer as unknown as CrudCtx['container'],
    auth: makeAuth(),
    organizationScope: {
      tenantId: TENANT_ID,
      selectedId: ORG_B,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
    },
    selectedOrganizationId: ORG_B,
    organizationIds: [ORG_B],
    request: new Request('http://localhost/api/warranty_claims'),
    ...overrides,
  }
}

describe('warranty_claims authorized organization scope helpers', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    kyselyWhereCalls.length = 0
    kyselyExecuteResult = []
  })

  describe('resolveAuthorizedSingleOrgScope', () => {
    it('fails closed with 401 when auth.sub is missing or blank', async () => {
      await expect(resolveAuthorizedSingleOrgScope({
        container: containerArg,
        scope: { tenantId: TENANT_ID, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] },
        auth: makeAuth({ sub: '' }),
        request: new Request('http://localhost/api/warranty_claims/transition', { method: 'POST' }),
        translate,
      })).rejects.toMatchObject({ status: 401 })
    })

    it('fails closed with 400 organization_scope_required when scope is null or unresolved sentinel (tenantId: null)', async () => {
      await expect(resolveAuthorizedSingleOrgScope({
        container: containerArg,
        scope: null,
        auth: makeAuth({ orgId: ORG_A }),
        request: new Request('http://localhost/api/warranty_claims/transition', { method: 'POST' }),
        translate,
      })).rejects.toMatchObject({
        status: 400,
        body: expect.objectContaining({ code: 'organization_scope_required' }),
      })

      await expect(resolveAuthorizedSingleOrgScope({
        container: containerArg,
        scope: { tenantId: null, selectedId: null, filterIds: null, allowedIds: null },
        auth: makeAuth({ isSuperAdmin: true, orgId: ORG_A }),
        request: new Request('http://localhost/api/warranty_claims/transition', { method: 'POST' }),
        translate,
      })).rejects.toMatchObject({
        status: 400,
        body: expect.objectContaining({ code: 'organization_scope_required' }),
      })
    })

    it('fails closed with 400 organization_scope_required under All organizations (selectedId null) instead of home org A', async () => {
      const scope: OrganizationScope = {
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
      }
      await expect(resolveAuthorizedSingleOrgScope({
        container: containerArg,
        scope,
        auth: makeAuth({ orgId: ORG_A }),
        request: new Request('http://localhost/api/warranty_claims/transition', {
          method: 'POST',
          headers: { cookie: 'om_selected_org=__all__' },
        }),
        translate,
      })).rejects.toMatchObject({
        status: 400,
        body: expect.objectContaining({ code: 'organization_scope_required' }),
      })
    })

    it('fails closed with 422 organization_selection_invalid on rejected stale selection and clears cookie only on GET', async () => {
      const staleScope: OrganizationScope = {
        tenantId: TENANT_ID,
        selectedId: ORG_A,
        filterIds: [ORG_A],
        allowedIds: null,
        selectionRejected: true,
      }

      let getError: unknown
      try {
        await resolveAuthorizedSingleOrgScope({
          container: containerArg,
          scope: staleScope,
          auth: makeAuth({ orgId: ORG_A }),
          request: new Request('http://localhost/api/warranty_claims/settings-general', { method: 'GET' }),
          translate,
        })
      } catch (err) {
        getError = err
      }
      expect(getError).toMatchObject({
        status: 422,
        body: expect.objectContaining({ code: 'organization_selection_invalid' }),
      })
      expect((getError as { headers?: Record<string, string> }).headers?.['set-cookie']).toContain('om_selected_org=;')

      let postError: unknown
      try {
        await resolveAuthorizedSingleOrgScope({
          container: containerArg,
          scope: staleScope,
          auth: makeAuth({ orgId: ORG_A }),
          request: new Request('http://localhost/api/warranty_claims/transition', { method: 'POST' }),
          translate,
        })
      } catch (err) {
        postError = err
      }
      expect(postError).toMatchObject({
        status: 422,
        body: expect.objectContaining({ code: 'organization_selection_invalid' }),
      })
      expect((postError as { headers?: Record<string, string> }).headers).toBeUndefined()
    })

    it('fails closed with 403 when selection was rejected by feature scope or allowedIds is empty', async () => {
      const featureRejectedScope: OrganizationScope = {
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [],
        allowedIds: [ORG_B],
        selectionRejected: true,
      }
      mockIsSelectionRejectedByFeatureScope.mockReturnValueOnce(true)
      await expect(resolveAuthorizedSingleOrgScope({
        container: containerArg,
        scope: featureRejectedScope,
        auth: makeAuth({ orgId: ORG_A }),
        request: new Request('http://localhost/api/warranty_claims/transition', { method: 'POST' }),
        translate,
      })).rejects.toMatchObject({ status: 403 })

      await expect(resolveAuthorizedSingleOrgScope({
        container: containerArg,
        scope: { tenantId: TENANT_ID, selectedId: null, filterIds: [], allowedIds: [] },
        auth: makeAuth({ orgId: ORG_A }),
        request: new Request('http://localhost/api/warranty_claims/transition', { method: 'POST' }),
        translate,
      })).rejects.toMatchObject({ status: 403 })
    })

    it('rejects cross-tenant scope mismatch and out-of-scope selectedId with 403', async () => {
      await expect(resolveAuthorizedSingleOrgScope({
        container: containerArg,
        scope: { tenantId: OTHER_TENANT_ID, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] },
        auth: makeAuth({ orgId: ORG_A }),
        request: new Request('http://localhost/api/warranty_claims/transition', { method: 'POST' }),
        translate,
      })).rejects.toMatchObject({ status: 403 })

      await expect(resolveAuthorizedSingleOrgScope({
        container: containerArg,
        scope: { tenantId: TENANT_ID, selectedId: ORG_A, filterIds: [ORG_B], allowedIds: [ORG_B] },
        auth: makeAuth({ orgId: ORG_A }),
        request: new Request('http://localhost/api/warranty_claims/transition', { method: 'POST' }),
        translate,
      })).rejects.toMatchObject({ status: 403 })
    })

    it('returns authorized selectedId and rewrites scopedAuth.orgId so downstream code never sees raw home org A', async () => {
      const resolved = await resolveAuthorizedSingleOrgScope({
        container: containerArg,
        scope: { tenantId: TENANT_ID, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] },
        auth: makeAuth({ orgId: ORG_A }),
        request: new Request('http://localhost/api/warranty_claims/transition', { method: 'POST' }),
        translate,
      })
      expect(resolved.tenantId).toBe(TENANT_ID)
      expect(resolved.organizationId).toBe(ORG_B)
      expect(resolved.scopedAuth.orgId).toBe(ORG_B)
    })

    it('re-validates superadmin default home org when no om_selected_org cookie is sent, and fails closed if deleted, explicit __all__, or foreign tenant', async () => {
      const unrestricted: OrganizationScope = {
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: null,
        allowedIds: null,
      }
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: TENANT_ID,
        selectedId: ORG_A,
        filterIds: [ORG_A],
        allowedIds: null,
      })
      const noCookie = await resolveAuthorizedSingleOrgScope({
        container: containerArg,
        scope: unrestricted,
        auth: makeAuth({ isSuperAdmin: true, orgId: ORG_A }),
        request: new Request('http://localhost/api/warranty_claims/transition', { method: 'POST' }),
        translate,
      })
      expect(noCookie.organizationId).toBe(ORG_A)

      // Deleted/non-existent home org fails closed instead of writing to a dead org ID.
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [],
        allowedIds: null,
        selectionRejected: true,
      })
      await expect(resolveAuthorizedSingleOrgScope({
        container: containerArg,
        scope: unrestricted,
        auth: makeAuth({ isSuperAdmin: true, orgId: ORG_A }),
        request: new Request('http://localhost/api/warranty_claims/transition', { method: 'POST' }),
        translate,
      })).rejects.toMatchObject({ status: 400 })

      await expect(resolveAuthorizedSingleOrgScope({
        container: containerArg,
        scope: unrestricted,
        auth: makeAuth({ isSuperAdmin: true, orgId: ORG_A }),
        request: new Request('http://localhost/api/warranty_claims/transition', {
          method: 'POST',
          headers: { cookie: 'om_selected_org=__all__' },
        }),
        translate,
      })).rejects.toMatchObject({ status: 400 })

      await expect(resolveAuthorizedSingleOrgScope({
        container: containerArg,
        scope: { tenantId: OTHER_TENANT_ID, selectedId: null, filterIds: null, allowedIds: null },
        auth: makeAuth({ isSuperAdmin: true, tenantId: OTHER_TENANT_ID, actorTenantId: TENANT_ID, orgId: null, actorOrgId: ORG_A }),
        request: new Request('http://localhost/api/warranty_claims/transition', { method: 'POST' }),
        translate,
      })).rejects.toMatchObject({ status: 400 })
    })
  })

  describe('resolveCrudWriteOrganizationScope, resolveCrudReadOrganizationScope & resolveAuthorizedMultiOrgReadScope', () => {
    it('isOrganizationAllowedByScope fails closed on null/unresolved scope', () => {
      expect(isOrganizationAllowedByScope(null, ORG_A)).toBe(false)
      expect(isOrganizationAllowedByScope(undefined, ORG_A)).toBe(false)
      expect(isOrganizationAllowedByScope({ tenantId: null, selectedId: null, filterIds: null, allowedIds: null }, ORG_A)).toBe(false)
    })

    it('never falls back to ctx.auth.orgId on write when selectedOrganizationId or organizationScope is null', () => {
      expect(() => resolveCrudWriteOrganizationScope(makeCrudCtx({
        auth: makeAuth({ orgId: ORG_A }),
        selectedOrganizationId: null,
        organizationIds: [ORG_B],
        organizationScope: { tenantId: TENANT_ID, selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B] },
      }))).toThrow(expect.objectContaining({
        status: 400,
        body: expect.objectContaining({ code: 'organization_scope_required' }),
      }))

      expect(() => resolveCrudWriteOrganizationScope(makeCrudCtx({
        auth: makeAuth({ orgId: ORG_A }),
        selectedOrganizationId: ORG_A,
        organizationIds: [ORG_A],
        organizationScope: null,
      }))).toThrow(expect.objectContaining({
        status: 400,
        body: expect.objectContaining({ code: 'organization_scope_required' }),
      }))
    })

    it('rejects mismatched explicit body organizationId in resolveCrudWriteOrganizationScope with 403', () => {
      expect(() => resolveCrudWriteOrganizationScope(makeCrudCtx({
        selectedOrganizationId: ORG_B,
        organizationIds: [ORG_B],
        organizationScope: { tenantId: TENANT_ID, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] },
      }), { organizationId: ORG_A })).toThrow(expect.objectContaining({ status: 403 }))

      expect(() => resolveCrudWriteOrganizationScope(makeCrudCtx({
        auth: makeAuth({ isSuperAdmin: true, orgId: ORG_B }),
        selectedOrganizationId: ORG_B,
        organizationIds: [ORG_B],
        organizationScope: { tenantId: TENANT_ID, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: null },
      }), { organizationId: ORG_B, tenantId: OTHER_TENANT_ID })).toThrow(expect.objectContaining({ status: 403 }))

      expect(resolveCrudWriteOrganizationScope(makeCrudCtx({
        selectedOrganizationId: ORG_B,
        organizationIds: [ORG_B],
        organizationScope: { tenantId: TENANT_ID, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] },
      }), { organizationId: ORG_B })).toEqual({ organizationId: ORG_B, tenantId: TENANT_ID })
    })

    it('rejects empty write scope with 403 and stale selection with 422 carrying i18n key', () => {
      expect(() => resolveCrudWriteOrganizationScope(makeCrudCtx({
        selectedOrganizationId: null,
        organizationIds: [],
        organizationScope: { tenantId: TENANT_ID, selectedId: null, filterIds: [], allowedIds: [] },
      }))).toThrow(expect.objectContaining({ status: 403 }))

      expect(() => resolveCrudWriteOrganizationScope(makeCrudCtx({
        selectedOrganizationId: ORG_A,
        organizationIds: [ORG_A],
        organizationScope: { tenantId: TENANT_ID, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: null, selectionRejected: true },
      }))).toThrow(expect.objectContaining({
        status: 422,
        body: expect.objectContaining({
          error: 'directory.errors.organizationSelectionInvalid',
          code: 'organization_selection_invalid',
        }),
      }))
    })

    it('never widens concrete selectedId to all allowedIds when filterIds is null', () => {
      expect(resolveAuthorizedMultiOrgReadScope({
        scope: { tenantId: TENANT_ID, selectedId: ORG_B, filterIds: null, allowedIds: [ORG_A, ORG_B] },
        auth: makeAuth({ orgId: ORG_A }),
        translate,
      })).toEqual({
        tenantId: TENANT_ID,
        selectedOrganizationId: ORG_B,
        organizationIds: [ORG_B],
        isEmpty: false,
      })

      expect(resolveCrudReadOrganizationScope(makeCrudCtx({
        selectedOrganizationId: ORG_B,
        organizationIds: [ORG_A, ORG_B],
        organizationScope: { tenantId: TENANT_ID, selectedId: ORG_B, filterIds: null, allowedIds: [ORG_A, ORG_B] },
      }))).toEqual({
        tenantId: TENANT_ID,
        organizationIds: [ORG_B],
      })

      expect(resolveCrudReadOrganizationScope(makeCrudCtx({
        selectedOrganizationId: ORG_B,
        organizationIds: null,
        organizationScope: { tenantId: TENANT_ID, selectedId: ORG_B, filterIds: null, allowedIds: [ORG_A, ORG_B] },
      }))).toEqual({
        tenantId: TENANT_ID,
        organizationIds: [ORG_B],
      })
    })

    it('fails closed on unresolved sentinel (tenantId: null) and null scope in multi-org and CRUD read helpers', () => {
      expect(resolveAuthorizedMultiOrgReadScope({
        scope: { tenantId: null, selectedId: null, filterIds: null, allowedIds: null },
        auth: makeAuth({ isSuperAdmin: true, orgId: ORG_A }),
        translate,
      })).toEqual({
        tenantId: TENANT_ID,
        selectedOrganizationId: null,
        organizationIds: [],
        isEmpty: true,
      })

      expect(resolveCrudReadOrganizationScope(makeCrudCtx({
        auth: makeAuth({ isSuperAdmin: true, orgId: ORG_A }),
        selectedOrganizationId: null,
        organizationIds: null,
        organizationScope: { tenantId: null, selectedId: null, filterIds: null, allowedIds: null },
      }))).toBeNull()

      expect(resolveCrudReadOrganizationScope(makeCrudCtx({
        auth: makeAuth({ orgId: ORG_A }),
        selectedOrganizationId: ORG_A,
        organizationIds: [ORG_A],
        organizationScope: null,
      }))).toBeNull()
    })

    it('resolves read scope using visibleOrganizationIds under All organizations without falling back to home auth.orgId', () => {
      const readScope = resolveCrudReadOrganizationScope(makeCrudCtx({
        auth: makeAuth({ orgId: ORG_A }),
        selectedOrganizationId: null,
        organizationIds: [ORG_B],
        organizationScope: { tenantId: TENANT_ID, selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B] },
      }))
      expect(readScope).toEqual({ tenantId: TENANT_ID, organizationIds: [ORG_B] })
    })

    it('returns null (fail closed) on empty or rejected read contexts', () => {
      expect(resolveCrudReadOrganizationScope(makeCrudCtx({
        selectedOrganizationId: null,
        organizationIds: [],
        organizationScope: { tenantId: TENANT_ID, selectedId: null, filterIds: [], allowedIds: [] },
      }))).toBeNull()

      expect(resolveCrudReadOrganizationScope(makeCrudCtx({
        selectedOrganizationId: ORG_A,
        organizationIds: [ORG_A],
        organizationScope: { tenantId: TENANT_ID, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: null, selectionRejected: true },
      }))).toBeNull()
    })
  })

  describe('command scope enforcement (claims, claim-lines, settings)', () => {
    function makeCmdCtx(scope: OrganizationScope): CommandRuntimeContext {
      return {
        container: containerArg,
        auth: makeAuth({ orgId: ORG_A }),
        organizationScope: scope,
        selectedOrganizationId: scope.selectedId,
        organizationIds: scope.filterIds,
        request: new Request('http://localhost/api/warranty_claims', { method: 'POST' }),
      }
    }

    it('blocks foreign body organizationId outside scope.filterIds even for multi-org/superadmin callers', async () => {
      const selectedOrgBScope: OrganizationScope = {
        tenantId: TENANT_ID,
        selectedId: ORG_B,
        filterIds: [ORG_B],
        allowedIds: [ORG_A, ORG_B],
      }

      await expect(createClaimCommand.execute({
        tenantId: TENANT_ID,
        organizationId: ORG_A,
        claimType: 'warranty',
        reasonCode: 'defective',
        currencyCode: 'USD',
      } as Parameters<typeof createClaimCommand.execute>[0], makeCmdCtx(selectedOrgBScope))).rejects.toMatchObject({ status: 403 })

      await expect(createClaimLineCommand.execute({
        tenantId: TENANT_ID,
        organizationId: ORG_A,
        claimId: CLAIM_ID,
        lineNo: 1,
        qtyClaimed: 1,
      } as Parameters<typeof createClaimLineCommand.execute>[0], makeCmdCtx(selectedOrgBScope))).rejects.toMatchObject({ status: 403 })

      await expect(saveWarrantyClaimSettingsCommand.execute({
        tenantId: TENANT_ID,
        organizationId: ORG_A,
        slaHours: 24,
      } as Parameters<typeof saveWarrantyClaimSettingsCommand.execute>[0], makeCmdCtx(selectedOrgBScope))).rejects.toMatchObject({ status: 403 })
    })

    it('rejects selectionRejected and explicitly empty organizationScope in settings, claims, and claim-lines commands', async () => {
      const staleScope: OrganizationScope = {
        tenantId: TENANT_ID,
        selectedId: ORG_A,
        filterIds: [ORG_A],
        allowedIds: null,
        selectionRejected: true,
      }
      const emptyScope: OrganizationScope = {
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [],
        allowedIds: [],
      }

      await expect(saveWarrantyClaimSettingsCommand.execute({
        tenantId: TENANT_ID,
        organizationId: ORG_A,
        slaHours: 24,
      } as Parameters<typeof saveWarrantyClaimSettingsCommand.execute>[0], makeCmdCtx(staleScope))).rejects.toMatchObject({ status: 422 })

      await expect(saveWarrantyClaimSettingsCommand.execute({
        tenantId: TENANT_ID,
        organizationId: ORG_A,
        slaHours: 24,
      } as Parameters<typeof saveWarrantyClaimSettingsCommand.execute>[0], makeCmdCtx(emptyScope))).rejects.toMatchObject({ status: 403 })
    })
  })
})

describe('warranty_claims admin API routes fail closed on unauthorized home-org fallback', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    kyselyWhereCalls.length = 0
    kyselyExecuteResult = []
    mockGetAuthFromRequest.mockResolvedValue(makeAuth({ orgId: ORG_A }))
    mockRunRouteMutationGuards.mockResolvedValue({ ok: true, runAfterSuccess: jest.fn() })
    mockCommandExecute.mockResolvedValue({ result: { claimId: CLAIM_ID } })
    mockFindOneWithDecryption.mockResolvedValue(null)
    mockFindWithDecryption.mockResolvedValue([])
    mockQueryEngineQuery.mockResolvedValue({ items: [], page: 1, pageSize: 20, total: 0 })
    mockCreateOrmEntity.mockResolvedValue({ id: randomUUID() })
    mockUpdateOrmEntity.mockResolvedValue({ id: randomUUID() })
  })

  it('registrations, troubleshooting-guides, and vendor-policies POST/PUT fail closed under All organizations and reject foreign body organizationId', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
    })

    const regPost = await registrationsPOST(new Request('http://localhost/api/warranty_claims/registrations', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'om_selected_org=__all__' },
      body: JSON.stringify({ serialNumber: 'SN-1', productName: 'Pump' }),
    }))
    expect(regPost.status).toBe(400)

    const regPut = await registrationsPUT(new Request('http://localhost/api/warranty_claims/registrations', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: 'om_selected_org=__all__' },
      body: JSON.stringify({ id: randomUUID(), productName: 'Pump Updated' }),
    }))
    expect(regPut.status).toBe(400)

    const guidePost = await guidesPOST(new Request('http://localhost/api/warranty_claims/troubleshooting-guides', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'om_selected_org=__all__' },
      body: JSON.stringify({ title: 'Guide 1' }),
    }))
    expect(guidePost.status).toBe(400)

    const guidePut = await guidesPUT(new Request('http://localhost/api/warranty_claims/troubleshooting-guides', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: 'om_selected_org=__all__' },
      body: JSON.stringify({ id: randomUUID(), title: 'Guide 2' }),
    }))
    expect(guidePut.status).toBe(400)

    const policyPost = await vendorPoliciesPOST(new Request('http://localhost/api/warranty_claims/vendor-policies', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'om_selected_org=__all__' },
      body: JSON.stringify({ vendorName: 'Acme Vendor' }),
    }))
    expect(policyPost.status).toBe(400)

    const policyPut = await vendorPoliciesPUT(new Request('http://localhost/api/warranty_claims/vendor-policies', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: 'om_selected_org=__all__' },
      body: JSON.stringify({ id: POLICY_ID, vendorName: 'Acme Vendor Updated' }),
    }))
    expect(policyPut.status).toBe(400)

    // Foreign body organizationId must be rejected with 403 rather than silently overwritten.
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: ORG_B,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
    })
    const foreignRegPost = await registrationsPOST(new Request('http://localhost/api/warranty_claims/registrations', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `om_selected_org=${ORG_B}` },
      body: JSON.stringify({ serialNumber: 'SN-FOREIGN', organizationId: ORG_A }),
    }))
    expect(foreignRegPost.status).toBe(403)
    expect(mockCreateOrmEntity).not.toHaveBeenCalled()
    expect(mockUpdateOrmEntity).not.toHaveBeenCalled()
  })

  it('vendor-policies GET detail hydrates contactEmail for authorized org B under All organizations and never queries home org A', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
    })
    mockQueryEngineQuery.mockResolvedValueOnce({
      items: [
        {
          id: POLICY_ID,
          organization_id: ORG_B,
          tenant_id: TENANT_ID,
          vendor_name: 'Vendor B',
          is_active: true,
          auto_generate_recovery: false,
          contact_email: 'encrypted-blob',
        },
      ],
      page: 1,
      pageSize: 20,
      total: 1,
    })
    mockFindWithDecryption.mockResolvedValueOnce([
      { id: POLICY_ID, organizationId: ORG_B, tenantId: TENANT_ID, contactEmail: 'vendor-b@example.com' },
    ])

    const response = await vendorPoliciesGET(new Request(
      `http://localhost/api/warranty_claims/vendor-policies?id=${POLICY_ID}`,
      { headers: { cookie: 'om_selected_org=__all__' } },
    ))

    expect(response.status).toBe(200)
    const body = await response.json() as { items: Array<{ id: string; contactEmail?: string | null }> }
    expect(body.items[0]?.contactEmail).toBe('vendor-b@example.com')
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ id: { $in: [POLICY_ID] }, tenantId: TENANT_ID, organizationId: ORG_B }),
      {},
      { tenantId: TENANT_ID, organizationId: ORG_B },
    )
  })

  it('claims GET search scopes warranty_claim_lines query to visibleOrganizationIds under All organizations and never falls back to home org A', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
    })
    kyselyExecuteResult = [{ claim_id: CLAIM_ID }]

    const response = await claimsGET(new Request(
      'http://localhost/api/warranty_claims?search=SN-ORGB-999',
      { headers: { cookie: 'om_selected_org=__all__' } },
    ))

    expect(response.status).toBe(200)
    const lineOrgFilters = kyselyWhereCalls
      .filter((entry) => entry.table === 'warranty_claim_lines' && entry.args[0] === 'organization_id')
      .map((entry) => entry.args)
    expect(lineOrgFilters).toEqual([['organization_id', '=', ORG_B]])
    expect(JSON.stringify(lineOrgFilters)).not.toContain(ORG_A)
  })

  it('claims GET search with explicitly empty scope never executes an unfiltered warranty_claim_lines query', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [],
      allowedIds: [],
    })

    const response = await claimsGET(new Request('http://localhost/api/warranty_claims?search=SN-ANY'))

    expect(response.status).toBe(200)
    expect(mockKysely.selectFrom).not.toHaveBeenCalled()
  })

  it('stats and assignees fail closed with 422 and clear stale cookie on selectionRejected', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: ORG_A,
      filterIds: [ORG_A],
      allowedIds: null,
      selectionRejected: true,
    })

    const statsRes = await statsGET(new Request('http://localhost/api/warranty_claims/stats'))
    expect(statsRes.status).toBe(422)
    expect(statsRes.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(mockKysely.selectFrom).not.toHaveBeenCalled()

    const assigneesRes = await assigneesGET(new Request(`http://localhost/api/warranty_claims/assignees?ids=${USER_ID}`))
    expect(assigneesRes.status).toBe(422)
    expect(assigneesRes.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(mockQueryEngineQuery).not.toHaveBeenCalled()
  })

  const singleOrgCustomRoutes: Array<{
    name: string
    method: 'GET' | 'POST' | 'PUT'
    call: () => Promise<Response>
  }> = [
    {
      name: 'GET settings-general',
      method: 'GET',
      call: () => settingsGET(new Request('http://localhost/api/warranty_claims/settings-general')),
    },
    {
      name: 'PUT settings-general',
      method: 'PUT',
      call: () => settingsPUT(new Request('http://localhost/api/warranty_claims/settings-general', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ slaHours: 24 }),
      })),
    },
    {
      name: 'POST transition',
      method: 'POST',
      call: () => transitionPOST(new Request('http://localhost/api/warranty_claims/transition', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: CLAIM_ID, toStatus: 'in_review' }),
      })),
    },
    {
      name: 'POST submit',
      method: 'POST',
      call: () => submitPOST(new Request('http://localhost/api/warranty_claims/submit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: CLAIM_ID }),
      })),
    },
    {
      name: 'POST assign',
      method: 'POST',
      call: () => assignPOST(new Request('http://localhost/api/warranty_claims/assign', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: CLAIM_ID, assigneeUserId: USER_ID }),
      })),
    },
    {
      name: 'GET events',
      method: 'GET',
      call: () => eventsGET(new Request(`http://localhost/api/warranty_claims/events?claimId=${CLAIM_ID}`)),
    },
    {
      name: 'POST events',
      method: 'POST',
      call: () => eventsPOST(new Request('http://localhost/api/warranty_claims/events', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ claimId: CLAIM_ID, body: 'note', visibility: 'internal' }),
      })),
    },
    {
      name: 'GET entitlement',
      method: 'GET',
      call: () => entitlementGET(new Request('http://localhost/api/warranty_claims/entitlement?serialNumber=SN-1')),
    },
    {
      name: 'GET risk',
      method: 'GET',
      call: () => riskGET(new Request(`http://localhost/api/warranty_claims/risk?claimId=${CLAIM_ID}`)),
    },
    {
      name: 'GET ai/suggest',
      method: 'GET',
      call: () => aiSuggestGET(new Request(`http://localhost/api/warranty_claims/ai/suggest?claimId=${CLAIM_ID}`)),
    },
    {
      name: 'POST ai/suggest',
      method: 'POST',
      call: () => aiSuggestPOST(new Request('http://localhost/api/warranty_claims/ai/suggest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ claimId: CLAIM_ID }),
      })),
    },
    {
      name: 'GET vendor-recovery-suggestions',
      method: 'GET',
      call: () => vendorRecoverySuggestionsGET(
        new Request(`http://localhost/api/warranty_claims/vendor-recovery-suggestions?claimId=${CLAIM_ID}`),
      ),
    },
    {
      name: 'POST vendor-recovery',
      method: 'POST',
      call: () => vendorRecoveryPOST(new Request('http://localhost/api/warranty_claims/vendor-recovery', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ claimId: CLAIM_ID, lineIds: [LINE_ID], vendorName: 'Acme' }),
      })),
    },
    {
      name: 'POST receiving',
      method: 'POST',
      call: () => receivingPOST(new Request('http://localhost/api/warranty_claims/receiving', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ lineId: LINE_ID, conditionGrade: 'A' }),
      })),
    },
    {
      name: 'POST return-label',
      method: 'POST',
      call: () => returnLabelPOST(new Request('http://localhost/api/warranty_claims/return-label', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ claimId: CLAIM_ID, manual: true, trackingNumber: 'TRK-1' }),
      })),
    },
    {
      name: 'POST sales-return',
      method: 'POST',
      call: () => salesReturnPOST(new Request('http://localhost/api/warranty_claims/sales-return', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ claimId: CLAIM_ID }),
      })),
    },
    {
      name: 'POST replacement-order',
      method: 'POST',
      call: () => replacementOrderPOST(new Request('http://localhost/api/warranty_claims/replacement-order', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ claimId: CLAIM_ID }),
      })),
    },
    {
      name: 'POST credit-memo',
      method: 'POST',
      call: () => creditMemoPOST(new Request('http://localhost/api/warranty_claims/credit-memo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ claimId: CLAIM_ID }),
      })),
    },
    {
      name: 'POST ai/draft-reply',
      method: 'POST',
      call: () => aiDraftReplyPOST(new Request('http://localhost/api/warranty_claims/ai/draft-reply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ claimId: CLAIM_ID }),
      })),
    },
    {
      name: 'POST ai/assess',
      method: 'POST',
      call: () => aiAssessPOST(new Request('http://localhost/api/warranty_claims/ai/assess', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ claimId: CLAIM_ID, lineId: LINE_ID, attachmentId: ATTACHMENT_ID, kind: 'damage' }),
      })),
    },
    {
      name: 'GET external/claims',
      method: 'GET',
      call: () => externalClaimsGET(new Request(`http://localhost/api/warranty_claims/external/claims?id=${CLAIM_ID}`)),
    },
    {
      name: 'POST external/claims',
      method: 'POST',
      call: () => externalClaimsPOST(new Request('http://localhost/api/warranty_claims/external/claims', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ externalRef: 'EXT-1', contactEmail: 'a@example.com', lines: [{ faultDescription: 'Broken' }] }),
      })),
    },
  ]

  it.each(singleOrgCustomRoutes)(
    '$name fails closed with 400 under All organizations (never falling back to home org A), 422 on stale selection, and 403 on empty scope',
    async ({ method, call }) => {
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
      })
      const allOrgsRes = await call()
      expect(allOrgsRes.status).toBe(400)
      await expect(allOrgsRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: TENANT_ID,
        selectedId: ORG_A,
        filterIds: [ORG_A],
        allowedIds: null,
        selectionRejected: true,
      })
      const staleRes = await call()
      expect(staleRes.status).toBe(422)
      await expect(staleRes.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
      if (method === 'GET') {
        expect(staleRes.headers.get('set-cookie')).toContain('om_selected_org=;')
      } else {
        expect(staleRes.headers.get('set-cookie')).toBeNull()
      }

      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [],
        allowedIds: [],
      })
      const emptyRes = await call()
      expect(emptyRes.status).toBe(403)
      expect(mockCommandExecute).not.toHaveBeenCalled()
    },
  )
})
