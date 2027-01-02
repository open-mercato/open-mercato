/** @jest-environment node */

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn(() => false)
const mockExecute = jest.fn()
const mockRunMutationGuards = jest.fn()
const mockQuery = jest.fn()
const mockReportTelemetryError = jest.fn()

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'commandBus') return { execute: mockExecute }
    if (token === 'queryEngine') return { query: mockQuery }
    return undefined
  }),
}

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn((configuration) => ({
    metadata: configuration.metadata,
    GET: jest.fn(),
    POST: jest.fn(),
    PUT: jest.fn(),
    DELETE: jest.fn(),
  })),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((req: Request) => mockGetAuthFromRequest(req)),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn((args: unknown) => mockResolveOrganizationScopeForRequest(args)),
  isSelectionRejectedByFeatureScope: jest.fn((scope: unknown) => mockIsSelectionRejectedByFeatureScope(scope)),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/shared/lib/crud/mutation-guard-store', () => ({
  getAllMutationGuardInstances: jest.fn(() => []),
}))

jest.mock('@open-mercato/shared/lib/crud/mutation-guard-registry', () => ({
  bridgeLegacyGuard: jest.fn(() => null),
  runMutationGuards: jest.fn((...args: unknown[]) => mockRunMutationGuards(...args)),
}))

jest.mock('@open-mercato/queue', () => ({
  createModuleQueue: jest.fn(() => ({ enqueue: jest.fn() })),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { EudrDueDiligenceStatement, EudrRiskAssessment } from '../data/entities'
import {
  assertExplicitBodyScopeMatches,
  resolveAuthorizedCrudReadScope,
  resolveAuthorizedSingleOrgScope,
  throwIfSelectionRejected,
} from '../lib/authorizedOrgScope'
import '../api/statements/route'
import { POST as postPlotsImport } from '../api/plots/import/route'
import { POST as postSuggestionsApply } from '../api/product-mappings/suggestions/apply/route'

const statementsAfterList = jest.mocked(makeCrudRoute).mock.calls[0][0].hooks?.afterList

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '11111111-1111-4111-8111-999999999999'
const ORG_A = '22222222-2222-4222-8222-111111111111'
const ORG_B = '22222222-2222-4222-8222-222222222222'
const ORG_C = '22222222-2222-4222-8222-333333333333'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const SUPPLIER_ID = '44444444-4444-4444-8444-444444444444'
const PRODUCT_ID = '55555555-5555-4555-8555-555555555555'
const STATEMENT_A = '66666666-6666-4666-8666-111111111111'
const STATEMENT_B = '66666666-6666-4666-8666-222222222222'

const translate = (_key: string, fallback?: string) => fallback ?? _key

function buildPlotImportRequest(options?: {
  body?: Record<string, unknown>
  cookie?: string
}) {
  return new Request('http://localhost/api/eudr/plots/import', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(options?.cookie ? { cookie: options.cookie } : {}),
    },
    body: JSON.stringify({
      supplierEntityId: SUPPLIER_ID,
      defaultCountry: 'CI',
      featureCollection: {
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: { name: 'Plot 1', Area: 1.5 },
            geometry: { type: 'Point', coordinates: [-3.987654, 5.123456] },
          },
        ],
      },
      ...options?.body,
    }),
  })
}

function buildSuggestionsApplyRequest(options?: {
  body?: Record<string, unknown>
  cookie?: string
}) {
  return new Request('http://localhost/api/eudr/product-mappings/suggestions/apply', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(options?.cookie ? { cookie: options.cookie } : {}),
    },
    body: JSON.stringify({
      items: [{ productId: PRODUCT_ID, commodity: 'cocoa', hsCode: '1801' }],
      ...options?.body,
    }),
  })
}

describe('eudr authorized organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockRunMutationGuards.mockResolvedValue({ ok: true, afterSuccessCallbacks: [] })
    mockQuery.mockResolvedValue({ items: [] })
    mockExecute.mockResolvedValue({ result: { entityId: 'created-1' } })
  })

  describe('resolveAuthorizedSingleOrgScope helper', () => {
    it('throws 401 when auth or auth.sub is missing', async () => {
      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A] },
          auth: null,
          translate,
        }),
      ).rejects.toMatchObject({ status: 401 })

      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A] },
          auth: { sub: '   ', tenantId: TENANT_A, orgId: ORG_A },
          translate,
        }),
      ).rejects.toMatchObject({ status: 401 })
    })

    it('throws 400 organization_scope_required for null, unresolved sentinel, missing single-org, or __all__ selection without falling back to auth.orgId', async () => {
      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: null,
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
          translate,
        }),
      ).rejects.toMatchObject({
        status: 400,
        body: expect.objectContaining({ code: 'organization_scope_required' }),
      })

      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: null, selectedId: null, filterIds: null, allowedIds: null },
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
          translate,
        }),
      ).rejects.toMatchObject({
        status: 400,
        body: expect.objectContaining({ code: 'organization_scope_required' }),
      })

      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: TENANT_A, selectedId: null, filterIds: [ORG_A, ORG_B], allowedIds: [ORG_A, ORG_B] },
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
          translate,
        }),
      ).rejects.toMatchObject({
        status: 400,
        body: expect.objectContaining({ code: 'organization_scope_required' }),
      })

      const cookieHeaderReq = new Request('http://localhost/test', {
        method: 'POST',
        headers: { cookie: 'om_selected_org=__all__' },
      })
      await expect(
        resolveAuthorizedSingleOrgScope({
          container: {} as never,
          scope: { tenantId: TENANT_A, selectedId: null, filterIds: null, allowedIds: null },
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: true },
          request: cookieHeaderReq,
          translate,
        }),
      ).rejects.toMatchObject({
        status: 400,
        body: expect.objectContaining({ code: 'organization_scope_required' }),
      })

      const cookieContainerReq = Object.assign(new Request('http://localhost/test', { method: 'POST' }), {
        cookies: {
          get: (name: string) => (name === 'om_selected_org' ? { value: '__all__' } : undefined),
        },
      })
      await expect(
        resolveAuthorizedSingleOrgScope({
          container: {} as never,
          scope: { tenantId: TENANT_A, selectedId: null, filterIds: null, allowedIds: null },
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: true },
          request: cookieContainerReq,
          translate,
        }),
      ).rejects.toMatchObject({
        status: 400,
        body: expect.objectContaining({ code: 'organization_scope_required' }),
      })
      expect(mockResolveOrganizationScopeForRequest).not.toHaveBeenCalled()
    })

    it('throws 403 on empty scope, unauthorized selectedId, feature-rejected selection, cross-tenant scope, and tenant-less non-superadmin', async () => {
      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: TENANT_A, selectedId: null, filterIds: [], allowedIds: [] },
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
          translate,
        }),
      ).rejects.toMatchObject({ status: 403 })

      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_B] },
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
          translate,
        }),
      ).rejects.toMatchObject({ status: 403 })

      mockIsSelectionRejectedByFeatureScope.mockReturnValueOnce(true)
      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: {
            tenantId: TENANT_A,
            selectedId: null,
            filterIds: [],
            allowedIds: [ORG_B],
            selectionRejected: true,
          },
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
          request: new Request('http://localhost/test', { method: 'POST' }),
          translate,
        }),
      ).rejects.toMatchObject({ status: 403 })

      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: {
            tenantId: TENANT_A,
            selectedId: null,
            filterIds: [],
            allowedIds: [],
            selectionRejected: true,
          },
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
          request: new Request('http://localhost/test', { method: 'POST' }),
          translate,
        }),
      ).rejects.toMatchObject({ status: 403 })

      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: TENANT_B, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] },
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: false },
          translate,
        }),
      ).rejects.toMatchObject({ status: 403 })

      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A] },
          auth: { sub: USER_ID, tenantId: null, orgId: null, isSuperAdmin: false },
          translate,
        }),
      ).rejects.toMatchObject({ status: 403 })
    })

    it('throws 422 organization_selection_invalid clearing cookie on GET only and never on writes', () => {
      const staleScope = {
        tenantId: TENANT_A,
        selectedId: null,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        selectionRejected: true,
      }

      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        let writeErr: unknown
        try {
          throwIfSelectionRejected(staleScope, new Request('http://localhost/test', { method }), translate)
        } catch (err) {
          writeErr = err
        }
        expect(writeErr).toBeInstanceOf(CrudHttpError)
        expect((writeErr as CrudHttpError).status).toBe(422)
        expect((writeErr as CrudHttpError).body).toMatchObject({ code: 'organization_selection_invalid' })
        expect((writeErr as CrudHttpError).headers).toBeUndefined()
      }

      let getErr: unknown
      try {
        throwIfSelectionRejected(staleScope, new Request('http://localhost/test', { method: 'GET' }), translate)
      } catch (err) {
        getErr = err
      }
      expect(getErr).toBeInstanceOf(CrudHttpError)
      expect((getErr as CrudHttpError).status).toBe(422)
      expect((getErr as CrudHttpError).body).toMatchObject({ code: 'organization_selection_invalid' })
      expect((getErr as CrudHttpError).headers?.['set-cookie']).toContain('om_selected_org=;')
      expect((getErr as CrudHttpError).headers?.['set-cookie']).toContain('Max-Age=0')
    })

    it('supports cookieless superadmin default home org only after verification and rejects cross-tenant or unverified home org', async () => {
      await expect(
        resolveAuthorizedSingleOrgScope({
          container: {} as never,
          scope: { tenantId: TENANT_B, selectedId: null, filterIds: null, allowedIds: null },
          auth: {
            sub: USER_ID,
            tenantId: TENANT_B,
            actorTenantId: TENANT_A,
            orgId: ORG_A,
            isSuperAdmin: true,
          },
          request: new Request('http://localhost/test', { method: 'POST' }),
          translate,
        }),
      ).rejects.toMatchObject({
        status: 400,
        body: expect.objectContaining({ code: 'organization_scope_required' }),
      })
      expect(mockResolveOrganizationScopeForRequest).not.toHaveBeenCalled()

      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: TENANT_A,
        selectedId: null,
        filterIds: [],
        allowedIds: null,
        selectionRejected: true,
      })
      await expect(
        resolveAuthorizedSingleOrgScope({
          container: {} as never,
          scope: { tenantId: TENANT_A, selectedId: null, filterIds: null, allowedIds: null },
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: true },
          request: new Request('http://localhost/test', { method: 'POST' }),
          translate,
        }),
      ).rejects.toMatchObject({
        status: 400,
        body: expect.objectContaining({ code: 'organization_scope_required' }),
      })

      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: TENANT_A,
        selectedId: ORG_A,
        filterIds: [ORG_A],
        allowedIds: null,
      })
      const resolved = await resolveAuthorizedSingleOrgScope({
        container: {} as never,
        scope: { tenantId: TENANT_A, selectedId: null, filterIds: null, allowedIds: null },
        auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: true },
        request: new Request('http://localhost/test', { method: 'POST' }),
        translate,
      })
      expect(resolved.tenantId).toBe(TENANT_A)
      expect(resolved.organizationId).toBe(ORG_A)
      expect(resolved.organizationIds).toEqual([ORG_A])
    })

    it('resolves tenant-less superadmin when scope.tenantId is present and rejects with 400 when absent', async () => {
      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: null, selectedId: null, filterIds: null, allowedIds: null },
          auth: { sub: USER_ID, tenantId: null, orgId: null, isSuperAdmin: true },
          translate,
        }),
      ).rejects.toMatchObject({
        status: 400,
        body: expect.objectContaining({ code: 'organization_scope_required' }),
      })

      const resolved = await resolveAuthorizedSingleOrgScope({
        scope: { tenantId: TENANT_B, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: null },
        auth: { sub: USER_ID, tenantId: null, orgId: null, isSuperAdmin: true },
        translate,
      })
      expect(resolved.tenantId).toBe(TENANT_B)
      expect(resolved.organizationId).toBe(ORG_B)
      expect(resolved.scopedAuth.orgId).toBe(ORG_B)
    })
  })

  describe('assertExplicitBodyScopeMatches helper', () => {
    const resolved = { tenantId: TENANT_A, organizationId: ORG_B }

    it('allows omitted or matching scope fields and trims matching whitespace', () => {
      expect(assertExplicitBodyScopeMatches({}, resolved, translate)).toEqual({})
      expect(
        assertExplicitBodyScopeMatches({ organizationId: ` ${ORG_B} `, tenant_id: ` ${TENANT_A} ` }, resolved, translate),
      ).toEqual({ organizationId: ORG_B, tenant_id: TENANT_A })
    })

    it('throws 403 on organizationId/organization_id/tenantId/tenant_id mismatch', () => {
      expect(() => assertExplicitBodyScopeMatches({ organizationId: ORG_A }, resolved, translate)).toThrow(
        expect.objectContaining({ status: 403 }),
      )
      expect(() => assertExplicitBodyScopeMatches({ organization_id: ORG_A }, resolved, translate)).toThrow(
        expect.objectContaining({ status: 403 }),
      )
      expect(() => assertExplicitBodyScopeMatches({ tenantId: TENANT_B }, resolved, translate)).toThrow(
        expect.objectContaining({ status: 403 }),
      )
      expect(() => assertExplicitBodyScopeMatches({ tenant_id: TENANT_B }, resolved, translate)).toThrow(
        expect.objectContaining({ status: 403 }),
      )
    })

    it('throws 400 on non-string or blank organizationId/tenantId', () => {
      expect(() => assertExplicitBodyScopeMatches({ organizationId: 42 }, resolved, translate)).toThrow(
        expect.objectContaining({ status: 400 }),
      )
      expect(() => assertExplicitBodyScopeMatches({ organization_id: '   ' }, resolved, translate)).toThrow(
        expect.objectContaining({ status: 400 }),
      )
      expect(() => assertExplicitBodyScopeMatches({ tenantId: ['x'] }, resolved, translate)).toThrow(
        expect.objectContaining({ status: 400 }),
      )
      expect(() => assertExplicitBodyScopeMatches({ tenant_id: '' }, resolved, translate)).toThrow(
        expect.objectContaining({ status: 400 }),
      )
    })
  })

  describe('resolveAuthorizedCrudReadScope & statements afterList route', () => {
    it('never falls back to raw ctx.auth.orgId when scope, organizationIds, and selectedOrganizationId are absent', async () => {
      expect(
        resolveAuthorizedCrudReadScope({
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
          organizationScope: null,
          organizationIds: null,
          selectedOrganizationId: null,
        } as never),
      ).toBeNull()

      const emFind = jest.fn()
      const userHasAllFeatures = jest.fn()
      const payload = {
        items: [{ id: STATEMENT_A, latestRisk: { conclusion: 'stale' } }] as Array<Record<string, unknown>>,
      }
      await statementsAfterList?.(payload, {
        auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
        organizationScope: null,
        organizationIds: null,
        selectedOrganizationId: null,
        container: {
          resolve: (token: string) => {
            if (token === 'em') return { find: emFind }
            if (token === 'rbacService') return { userHasAllFeatures }
            throw new Error(`Unexpected token: ${token}`)
          },
        },
      } as unknown as CrudCtx)

      expect(payload.items[0]).not.toHaveProperty('latestRisk')
      expect(emFind).not.toHaveBeenCalled()
      expect(userHasAllFeatures).not.toHaveBeenCalled()
    })

    it('intersects organizationIds with organizationScope.allowedIds and strips unauthorized org risk', async () => {
      const emFind = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === EudrDueDiligenceStatement) {
          expect(where.organizationId).toEqual({ $in: [ORG_B] })
          return [{ id: STATEMENT_B, organizationId: ORG_B }]
        }
        if (entity === EudrRiskAssessment) {
          return [{
            id: 'risk-b',
            statementId: STATEMENT_B,
            organizationId: ORG_B,
            conclusion: 'negligible',
            overallTier: 'low',
            reviewDueAt: null,
            assessedAt: new Date('2026-06-01T00:00:00.000Z'),
            createdAt: new Date('2026-06-01T00:00:00.000Z'),
          }]
        }
        return []
      })
      const userHasAllFeatures = jest.fn(async () => true)
      const payload = {
        items: [{ id: STATEMENT_A }, { id: STATEMENT_B }] as Array<Record<string, unknown>>,
      }

      await statementsAfterList?.(payload, {
        auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
        organizationScope: {
          tenantId: TENANT_A,
          selectedId: null,
          filterIds: [ORG_A, ORG_B],
          allowedIds: [ORG_B],
        },
        organizationIds: [ORG_A, ORG_B],
        selectedOrganizationId: null,
        container: {
          resolve: (token: string) => {
            if (token === 'em') return { find: emFind }
            if (token === 'rbacService') return { userHasAllFeatures }
            throw new Error(`Unexpected token: ${token}`)
          },
        },
      } as unknown as CrudCtx)

      expect(payload.items[0]).not.toHaveProperty('latestRisk')
      expect(payload.items[1]?.latestRisk).toMatchObject({ conclusion: 'negligible', overallTier: 'low' })
      expect(userHasAllFeatures).toHaveBeenCalledWith(USER_ID, ['eudr.risk.view'], {
        tenantId: TENANT_A,
        organizationId: ORG_B,
      })
    })

    it('verifies statement ownership in DB when selectedOrganizationId narrows a multi-org filterIds tree to one allowed org', async () => {
      const emFind = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === EudrDueDiligenceStatement) {
          expect(where.organizationId).toEqual({ $in: [ORG_A] })
          return [{ id: STATEMENT_A, organizationId: ORG_A }]
        }
        if (entity === EudrRiskAssessment) {
          return [{
            id: 'risk-a',
            statementId: STATEMENT_A,
            organizationId: ORG_A,
            conclusion: 'negligible',
            overallTier: 'low',
            reviewDueAt: null,
            assessedAt: new Date('2026-06-01T00:00:00.000Z'),
            createdAt: new Date('2026-06-01T00:00:00.000Z'),
          }]
        }
        return []
      })
      const userHasAllFeatures = jest.fn(async () => true)
      const payload = {
        items: [{ id: STATEMENT_A }, { id: STATEMENT_B }] as Array<Record<string, unknown>>,
      }

      await statementsAfterList?.(payload, {
        auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
        organizationScope: {
          tenantId: TENANT_A,
          selectedId: ORG_A,
          filterIds: [ORG_A, ORG_B],
          allowedIds: [ORG_A],
        },
        organizationIds: null,
        selectedOrganizationId: ORG_A,
        container: {
          resolve: (token: string) => {
            if (token === 'em') return { find: emFind }
            if (token === 'rbacService') return { userHasAllFeatures }
            throw new Error(`Unexpected token: ${token}`)
          },
        },
      } as unknown as CrudCtx)

      expect(payload.items[0]?.latestRisk).toMatchObject({ conclusion: 'negligible', overallTier: 'low' })
      expect(payload.items[1]).not.toHaveProperty('latestRisk')
      expect(emFind.mock.calls.filter(([entity]) => entity === EudrDueDiligenceStatement)).toHaveLength(1)
    })

    it('fails closed on cross-tenant, unauthorized selectedId, empty scope, or rejected scope', async () => {
      const cases = [
        {
          organizationScope: { tenantId: TENANT_B, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] },
          organizationIds: [ORG_B],
          selectedOrganizationId: ORG_B,
        },
        {
          organizationScope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_B] },
          organizationIds: [ORG_A],
          selectedOrganizationId: ORG_A,
        },
        {
          organizationScope: { tenantId: TENANT_A, selectedId: null, filterIds: [], allowedIds: [] },
          organizationIds: [],
          selectedOrganizationId: null,
        },
        {
          organizationScope: {
            tenantId: TENANT_A,
            selectedId: null,
            filterIds: [ORG_B],
            allowedIds: [ORG_B],
            selectionRejected: true,
          },
          organizationIds: [ORG_B],
          selectedOrganizationId: null,
        },
      ]

      for (const scopeCase of cases) {
        const emFind = jest.fn()
        const payload = {
          items: [{ id: STATEMENT_A, latestRisk: { conclusion: 'stale' } }] as Array<Record<string, unknown>>,
        }
        await statementsAfterList?.(payload, {
          auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: false },
          ...scopeCase,
          container: {
            resolve: (token: string) => {
              if (token === 'em') return { find: emFind }
              if (token === 'rbacService') return { userHasAllFeatures: jest.fn() }
              throw new Error(`Unexpected token: ${token}`)
            },
          },
        } as unknown as CrudCtx)
        expect(payload.items[0]).not.toHaveProperty('latestRisk')
        expect(emFind).not.toHaveBeenCalled()
      }
    })
  })

  describe('POST /api/eudr/plots/import route', () => {
    it('returns 401 when auth is missing', async () => {
      mockGetAuthFromRequest.mockResolvedValueOnce(null)
      const res = await postPlotsImport(buildPlotImportRequest())
      expect(res.status).toBe(401)
      expect(mockExecute).not.toHaveBeenCalled()
    })

    it('returns 400 organization_scope_required on __all__ or missing selectedId without falling back to auth.orgId', async () => {
      mockGetAuthFromRequest.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A })
      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        tenantId: TENANT_A,
        selectedId: null,
        filterIds: [ORG_A, ORG_B],
        allowedIds: [ORG_A, ORG_B],
      })

      const resAll = await postPlotsImport(buildPlotImportRequest({ cookie: 'om_selected_org=__all__' }))
      expect(resAll.status).toBe(400)
      await expect(resAll.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

      const resUnresolved = await postPlotsImport(buildPlotImportRequest())
      expect(resUnresolved.status).toBe(400)
      await expect(resUnresolved.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
      expect(mockExecute).not.toHaveBeenCalled()
    })

    it('returns 403 on empty scope, feature-rejected scope, unauthorized selectedId, and cross-tenant scope', async () => {
      mockGetAuthFromRequest.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A })

      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: TENANT_A,
        selectedId: null,
        filterIds: [],
        allowedIds: [],
      })
      expect((await postPlotsImport(buildPlotImportRequest())).status).toBe(403)

      mockIsSelectionRejectedByFeatureScope.mockReturnValueOnce(true)
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: TENANT_A,
        selectedId: null,
        filterIds: [],
        allowedIds: [ORG_B],
        selectionRejected: true,
      })
      expect((await postPlotsImport(buildPlotImportRequest())).status).toBe(403)

      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: TENANT_A,
        selectedId: ORG_A,
        filterIds: [ORG_A],
        allowedIds: [ORG_B],
      })
      expect((await postPlotsImport(buildPlotImportRequest())).status).toBe(403)

      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: TENANT_B,
        selectedId: ORG_B,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
      })
      expect((await postPlotsImport(buildPlotImportRequest())).status).toBe(403)
      expect(mockExecute).not.toHaveBeenCalled()
    })

    it('returns 422 organization_selection_invalid on stale selection and never clears cookie on POST', async () => {
      mockGetAuthFromRequest.mockResolvedValueOnce({ sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A })
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: TENANT_A,
        selectedId: null,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        selectionRejected: true,
      })

      const res = await postPlotsImport(buildPlotImportRequest({ cookie: `om_selected_org=${ORG_C}` }))
      expect(res.status).toBe(422)
      await expect(res.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
      expect(res.headers.get('set-cookie')).toBeNull()
      expect(mockExecute).not.toHaveBeenCalled()
    })

    it('rejects explicit body organizationId/tenantId mismatch with 403 and invalid types with 400', async () => {
      mockGetAuthFromRequest.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A })
      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        tenantId: TENANT_A,
        selectedId: ORG_B,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
      })

      expect((await postPlotsImport(buildPlotImportRequest({ body: { organizationId: ORG_A } }))).status).toBe(403)
      expect((await postPlotsImport(buildPlotImportRequest({ body: { organization_id: ORG_A } }))).status).toBe(403)
      expect((await postPlotsImport(buildPlotImportRequest({ body: { tenantId: TENANT_B } }))).status).toBe(403)
      expect((await postPlotsImport(buildPlotImportRequest({ body: { organizationId: 123 } }))).status).toBe(400)
      expect((await postPlotsImport(buildPlotImportRequest({ body: { tenantId: '   ' } }))).status).toBe(400)
      expect(mockExecute).not.toHaveBeenCalled()
    })

    it('scopes command execution and ctx.organizationIds to the authorized selected org instead of home auth.orgId', async () => {
      mockGetAuthFromRequest.mockResolvedValueOnce({ sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A })
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: TENANT_A,
        selectedId: ORG_B,
        filterIds: null,
        allowedIds: [ORG_B],
      })

      const res = await postPlotsImport(buildPlotImportRequest({ cookie: `om_selected_org=${ORG_B}` }))
      expect(res.status).toBe(200)
      expect(mockExecute).toHaveBeenCalledWith(
        'eudr.plots.create',
        expect.objectContaining({
          input: expect.objectContaining({ tenantId: TENANT_A, organizationId: ORG_B }),
          ctx: expect.objectContaining({
            selectedOrganizationId: ORG_B,
            organizationIds: [ORG_B],
            auth: expect.objectContaining({ tenantId: TENANT_A, orgId: ORG_B }),
          }),
        }),
      )
    })
  })

  describe('POST /api/eudr/product-mappings/suggestions/apply route', () => {
    it('returns 401 when auth is missing', async () => {
      mockGetAuthFromRequest.mockResolvedValueOnce(null)
      const res = await postSuggestionsApply(buildSuggestionsApplyRequest())
      expect(res.status).toBe(401)
      expect(mockExecute).not.toHaveBeenCalled()
    })

    it('returns 400 organization_scope_required on __all__ or missing selectedId without falling back to auth.orgId', async () => {
      mockGetAuthFromRequest.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A })
      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        tenantId: TENANT_A,
        selectedId: null,
        filterIds: [ORG_A, ORG_B],
        allowedIds: [ORG_A, ORG_B],
      })

      const resAll = await postSuggestionsApply(buildSuggestionsApplyRequest({ cookie: 'om_selected_org=__all__' }))
      expect(resAll.status).toBe(400)
      await expect(resAll.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

      const resUnresolved = await postSuggestionsApply(buildSuggestionsApplyRequest())
      expect(resUnresolved.status).toBe(400)
      await expect(resUnresolved.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
      expect(mockExecute).not.toHaveBeenCalled()
    })

    it('returns 403 on empty scope, feature-rejected scope, unauthorized selectedId, and cross-tenant scope', async () => {
      mockGetAuthFromRequest.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A })

      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: TENANT_A,
        selectedId: null,
        filterIds: [],
        allowedIds: [],
      })
      expect((await postSuggestionsApply(buildSuggestionsApplyRequest())).status).toBe(403)

      mockIsSelectionRejectedByFeatureScope.mockReturnValueOnce(true)
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: TENANT_A,
        selectedId: null,
        filterIds: [],
        allowedIds: [ORG_B],
        selectionRejected: true,
      })
      expect((await postSuggestionsApply(buildSuggestionsApplyRequest())).status).toBe(403)

      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: TENANT_A,
        selectedId: ORG_A,
        filterIds: [ORG_A],
        allowedIds: [ORG_B],
      })
      expect((await postSuggestionsApply(buildSuggestionsApplyRequest())).status).toBe(403)

      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: TENANT_B,
        selectedId: ORG_B,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
      })
      expect((await postSuggestionsApply(buildSuggestionsApplyRequest())).status).toBe(403)
      expect(mockExecute).not.toHaveBeenCalled()
    })

    it('returns 422 organization_selection_invalid on stale selection and never clears cookie on POST', async () => {
      mockGetAuthFromRequest.mockResolvedValueOnce({ sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A })
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: TENANT_A,
        selectedId: null,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        selectionRejected: true,
      })

      const res = await postSuggestionsApply(buildSuggestionsApplyRequest({ cookie: `om_selected_org=${ORG_C}` }))
      expect(res.status).toBe(422)
      await expect(res.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
      expect(res.headers.get('set-cookie')).toBeNull()
      expect(mockExecute).not.toHaveBeenCalled()
    })

    it('rejects top-level and item-level body organizationId/tenantId mismatch with 403 and invalid types with 400', async () => {
      mockGetAuthFromRequest.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A })
      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        tenantId: TENANT_A,
        selectedId: ORG_B,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
      })

      expect((await postSuggestionsApply(buildSuggestionsApplyRequest({ body: { organizationId: ORG_A } }))).status).toBe(403)
      expect((await postSuggestionsApply(buildSuggestionsApplyRequest({ body: { tenantId: TENANT_B } }))).status).toBe(403)
      expect(
        (await postSuggestionsApply(buildSuggestionsApplyRequest({
          body: { items: [{ productId: PRODUCT_ID, commodity: 'cocoa', hsCode: '1801', organizationId: ORG_A }] },
        }))).status,
      ).toBe(403)
      expect((await postSuggestionsApply(buildSuggestionsApplyRequest({ body: { organizationId: 999 } }))).status).toBe(400)
      expect(
        (await postSuggestionsApply(buildSuggestionsApplyRequest({
          body: { items: [{ productId: PRODUCT_ID, commodity: 'cocoa', hsCode: '1801', tenantId: '   ' }] },
        }))).status,
      ).toBe(400)
      expect(mockExecute).not.toHaveBeenCalled()
    })

    it('scopes command execution and ctx.organizationIds to the authorized selected org instead of home auth.orgId', async () => {
      mockGetAuthFromRequest.mockResolvedValueOnce({ sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A })
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: TENANT_A,
        selectedId: ORG_B,
        filterIds: null,
        allowedIds: [ORG_B],
      })

      const res = await postSuggestionsApply(buildSuggestionsApplyRequest({ cookie: `om_selected_org=${ORG_B}` }))
      expect(res.status).toBe(200)
      expect(mockExecute).toHaveBeenCalledWith(
        'eudr.product_mappings.create',
        expect.objectContaining({
          input: expect.objectContaining({ tenantId: TENANT_A, organizationId: ORG_B }),
          ctx: expect.objectContaining({
            selectedOrganizationId: ORG_B,
            organizationIds: [ORG_B],
            auth: expect.objectContaining({ tenantId: TENANT_A, orgId: ORG_B }),
          }),
        }),
      )
    })
  })
})
