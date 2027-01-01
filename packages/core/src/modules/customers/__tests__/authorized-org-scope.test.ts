/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '11111111-1111-4111-8111-222222222222'
const orgA = '22222222-2222-4222-8222-111111111111'
const orgB = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const entityId = '44444444-4444-4444-8444-444444444444'
const labelId = '55555555-5555-4555-8555-555555555555'
const tagId = '66666666-6666-4666-8666-666666666666'
const pipelineId = '77777777-7777-4777-8777-777777777777'
const stageId = '88888888-8888-4888-8888-888888888888'
const interactionId = '99999999-9999-4999-8999-999999999999'

const mockEm = {
  fork: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
}

const mockCommandBus = {
  execute: jest.fn(),
}

const mockRbacService = {
  userHasAllFeatures: jest.fn(),
}

const mockMutationGuard = {
  validateMutation: jest.fn(),
  afterMutationSuccess: jest.fn(),
}

const mockCache = {
  get: jest.fn(),
  set: jest.fn(),
  deleteByTags: jest.fn(),
}

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'commandBus') return mockCommandBus
    if (token === 'rbacService') return mockRbacService
    if (token === 'crudMutationGuardService') return mockMutationGuard
    if (token === 'cache') return mockCache
    return {}
  }),
}

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockResolveAuthorizedOrganizationIdForRequest = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn()
const mockLoadCustomerSettings = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) =>
    mockResolveOrganizationScopeForRequest(...args),
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) =>
    mockResolveAuthorizedOrganizationIdForRequest(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) =>
    mockIsSelectionRejectedByFeatureScope(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (emInstance: typeof mockEm, entity: unknown, filters: unknown, opts?: unknown) =>
    opts ? emInstance.find(entity, filters, opts) : emInstance.find(entity, filters),
  findOneWithDecryption: (emInstance: typeof mockEm, entity: unknown, filters: unknown, opts?: unknown) =>
    opts ? emInstance.findOne(entity, filters, opts) : emInstance.findOne(entity, filters),
}))

jest.mock('@open-mercato/shared/lib/encryption/subscriber', () => ({
  decryptEntitiesWithFallbackScope: jest.fn(async () => undefined),
}))

jest.mock('../commands/settings', () => ({
  loadCustomerSettings: (...args: unknown[]) => mockLoadCustomerSettings(...args),
}))

jest.mock('../api/dictionaries/cache', () => ({
  invalidateDictionaryCache: jest.fn(async () => undefined),
}))

import {
  assertExplicitBodyScopeMatches,
  buildCrudErrorResponse,
  buildScopedCommandContext,
  resolveAuthorizedMultiOrgScope,
  resolveAuthorizedSingleOrgScope,
} from '../lib/authorizedOrgScope'
import { POST as cancelInteraction } from '../api/interactions/cancel/route'
import { POST as completeInteraction } from '../api/interactions/complete/route'
import { GET as getLabels, POST as createLabel } from '../api/labels/route'
import { POST as assignLabel } from '../api/labels/assign/route'
import { POST as unassignLabel } from '../api/labels/unassign/route'
import {
  GET as getPipelines,
  POST as createPipeline,
  PUT as updatePipeline,
  DELETE as deletePipeline,
} from '../api/pipelines/route'
import {
  GET as getPipelineStages,
  POST as createPipelineStage,
  PUT as updatePipelineStage,
  DELETE as deletePipelineStage,
} from '../api/pipeline-stages/route'
import { POST as reorderPipelineStages } from '../api/pipeline-stages/reorder/route'
import {
  GET as getAddressFormat,
  PUT as putAddressFormat,
} from '../api/settings/address-format/route'
import {
  GET as getDictionarySortModes,
  PATCH as patchDictionarySortModes,
} from '../api/settings/dictionary-sort-modes/route'
import {
  GET as getStuckThreshold,
  PUT as putStuckThreshold,
} from '../api/settings/stuck-threshold/route'
import { POST as assignTag } from '../api/tags/assign/route'
import { POST as unassignTag } from '../api/tags/unassign/route'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const translate = (_key: string, fallback?: string) => fallback ?? _key

function makeRequest(
  url: string,
  options: { method?: string; body?: unknown; cookie?: string } = {},
): Request {
  const headers: Record<string, string> = {}
  if (options.body !== undefined) headers['content-type'] = 'application/json'
  if (options.cookie) headers.cookie = options.cookie
  return new Request(url, {
    method: options.method ?? 'GET',
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  })
}

describe('customers authorizedOrgScope helper', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockResolveAuthorizedOrganizationIdForRequest.mockResolvedValue(orgA)
  })

  it('rejects missing auth with 401', async () => {
    await expect(
      resolveAuthorizedSingleOrgScope({
        scope: { tenantId, selectedId: orgB, filterIds: [orgB], allowedIds: [orgB] },
        auth: null,
        request: makeRequest('http://localhost/api/customers/settings/address-format'),
        translate,
      }),
    ).rejects.toMatchObject({ status: 401 })
  })

  it('rejects selectionRejected on GET with 422 and clears om_selected_org cookie', async () => {
    let caught: unknown
    try {
      await resolveAuthorizedSingleOrgScope({
        scope: { tenantId, selectedId: orgA, filterIds: [orgA], allowedIds: [orgA], selectionRejected: true },
        auth: { sub: userId, tenantId, orgId: orgA },
        request: makeRequest('http://localhost/api/customers/labels', { method: 'GET' }),
        translate,
      })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(CrudHttpError)
    const response = buildCrudErrorResponse(caught as CrudHttpError)
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(response.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0')
  })

  it('rejects selectionRejected on POST with 422 without clearing om_selected_org cookie', async () => {
    let caught: unknown
    try {
      await resolveAuthorizedSingleOrgScope({
        scope: { tenantId, selectedId: orgA, filterIds: [orgA], allowedIds: [orgA], selectionRejected: true },
        auth: { sub: userId, tenantId, orgId: orgA },
        request: makeRequest('http://localhost/api/customers/labels', { method: 'POST' }),
        translate,
      })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(CrudHttpError)
    const response = buildCrudErrorResponse(caught as CrudHttpError)
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(response.headers.get('set-cookie')).toBeNull()
  })

  it('rejects feature-scope selection rejection with 403', async () => {
    mockIsSelectionRejectedByFeatureScope.mockReturnValueOnce(true)
    await expect(
      resolveAuthorizedSingleOrgScope({
        scope: { tenantId, selectedId: null, filterIds: [], allowedIds: [orgB], selectionRejected: true },
        auth: { sub: userId, tenantId, orgId: orgA },
        request: makeRequest('http://localhost/api/customers/labels', { method: 'GET' }),
        translate,
      }),
    ).rejects.toMatchObject({ status: 403 })
  })

  it('rejects explicitly empty scope with 403 on single-org routes and returns empty on multi-org GET', async () => {
    await expect(
      resolveAuthorizedSingleOrgScope({
        scope: { tenantId, selectedId: null, filterIds: [], allowedIds: [] },
        auth: { sub: userId, tenantId, orgId: orgA },
        request: makeRequest('http://localhost/api/customers/pipelines', { method: 'POST' }),
        translate,
      }),
    ).rejects.toMatchObject({ status: 403 })

    const multi = resolveAuthorizedMultiOrgScope({
      scope: { tenantId, selectedId: null, filterIds: [], allowedIds: [] },
      auth: { sub: userId, tenantId, orgId: orgA },
      request: makeRequest('http://localhost/api/customers/pipelines', { method: 'GET' }),
      translate,
      emptyScopeBehavior: 'empty',
    })
    expect(multi.isEmpty).toBe(true)
    expect(multi.organizationIds).toEqual([])
  })

  it('never falls back to home auth.orgId when non-superadmin has selectedId: null', async () => {
    await expect(
      resolveAuthorizedSingleOrgScope({
        scope: { tenantId, selectedId: null, filterIds: [orgB], allowedIds: [orgB] },
        auth: { sub: userId, tenantId, orgId: orgA },
        request: makeRequest('http://localhost/api/customers/pipelines', { method: 'POST' }),
        translate,
      }),
    ).rejects.toMatchObject({
      status: 400,
      body: { code: 'organization_scope_required' },
    })
  })

  it('rejects All-organizations cookie on single-org route even for superadmin', async () => {
    await expect(
      resolveAuthorizedSingleOrgScope({
        container: mockContainer as never,
        scope: { tenantId, selectedId: null, filterIds: null, allowedIds: null },
        auth: { sub: userId, tenantId, orgId: orgA, isSuperAdmin: true },
        request: makeRequest('http://localhost/api/customers/pipelines', {
          method: 'POST',
          cookie: 'om_selected_org=__all__',
        }),
        translate,
      }),
    ).rejects.toMatchObject({
      status: 400,
      body: { code: 'organization_scope_required' },
    })
  })

  it('re-validates superadmin default org when no selected-org cookie is present', async () => {
    mockResolveAuthorizedOrganizationIdForRequest.mockResolvedValueOnce(orgA)
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId,
      selectedId: orgA,
      filterIds: [orgA],
      allowedIds: null,
    })

    const resolved = await resolveAuthorizedSingleOrgScope({
      container: mockContainer as never,
      scope: { tenantId, selectedId: null, filterIds: null, allowedIds: null },
      auth: { sub: userId, tenantId, orgId: orgA, isSuperAdmin: true },
      request: makeRequest('http://localhost/api/customers/pipelines', { method: 'POST' }),
      translate,
    })

    expect(resolved.organizationId).toBe(orgA)
    expect(resolved.organizationIds).toEqual([orgA])
    expect(resolved.scopedAuth.orgId).toBe(orgA)
  })

  it('rewrites scopedAuth.orgId, organizationIds, and narrowed organizationScope.allowedIds to authorized Org B', async () => {
    const resolved = await resolveAuthorizedSingleOrgScope({
      scope: { tenantId, selectedId: orgB, filterIds: [orgB], allowedIds: [orgA, orgB] },
      auth: { sub: userId, tenantId, orgId: orgA },
      request: makeRequest('http://localhost/api/customers/pipelines', {
        method: 'POST',
        cookie: `om_selected_org=${orgB}`,
      }),
      translate,
    })
    const ctx = buildScopedCommandContext({
      container: mockContainer as never,
      resolved,
      request: makeRequest('http://localhost/api/customers/pipelines', { method: 'POST' }),
    })

    expect(ctx.auth?.orgId).toBe(orgB)
    expect(ctx.selectedOrganizationId).toBe(orgB)
    expect(ctx.organizationIds).toEqual([orgB])
    expect(ctx.organizationScope?.allowedIds).toEqual([orgB])
    expect(ctx.organizationScope?.filterIds).toEqual([orgB])
  })

  it('rejects mismatched explicit body organizationId / tenantId', () => {
    expect(() =>
      assertExplicitBodyScopeMatches({ organizationId: orgA }, { organizationId: orgB, tenantId }, translate),
    ).toThrow(expect.objectContaining({ status: 403 }))

    expect(() =>
      assertExplicitBodyScopeMatches({ organization_id: orgA }, { organizationId: orgB, tenantId }, translate),
    ).toThrow(expect.objectContaining({ status: 403 }))

    expect(() =>
      assertExplicitBodyScopeMatches({ tenantId: otherTenantId }, { organizationId: orgB, tenantId }, translate),
    ).toThrow(expect.objectContaining({ status: 403 }))
  })
})

type RouteCase = {
  name: string
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  isMultiOrgRead?: boolean
  expectNotFoundOnCrossOrgBody?: boolean
  invoke: (options?: { cookie?: string; bodyOverride?: Record<string, unknown> }) => Promise<Response>
  commandId?: string
}

const routeCases: RouteCase[] = [
  {
    name: 'POST /api/customers/interactions/cancel',
    method: 'POST',
    commandId: 'customers.interactions.cancel',
    invoke: ({ cookie, bodyOverride } = {}) =>
      cancelInteraction(makeRequest('http://localhost/api/customers/interactions/cancel', {
        method: 'POST',
        cookie,
        body: { id: interactionId, ...bodyOverride },
      })),
  },
  {
    name: 'POST /api/customers/interactions/complete',
    method: 'POST',
    commandId: 'customers.interactions.complete',
    invoke: ({ cookie, bodyOverride } = {}) =>
      completeInteraction(makeRequest('http://localhost/api/customers/interactions/complete', {
        method: 'POST',
        cookie,
        body: { id: interactionId, ...bodyOverride },
      })),
  },
  {
    name: 'GET /api/customers/labels',
    method: 'GET',
    invoke: ({ cookie } = {}) =>
      getLabels(makeRequest('http://localhost/api/customers/labels', { method: 'GET', cookie })),
  },
  {
    name: 'POST /api/customers/labels',
    method: 'POST',
    commandId: 'customers.labels.create',
    invoke: ({ cookie, bodyOverride } = {}) =>
      createLabel(makeRequest('http://localhost/api/customers/labels', {
        method: 'POST',
        cookie,
        body: { label: 'VIP', ...bodyOverride },
      })),
  },
  {
    name: 'POST /api/customers/labels/assign',
    method: 'POST',
    commandId: 'customers.labels.assign',
    invoke: ({ cookie, bodyOverride } = {}) =>
      assignLabel(makeRequest('http://localhost/api/customers/labels/assign', {
        method: 'POST',
        cookie,
        body: { labelId, entityId, ...bodyOverride },
      })),
  },
  {
    name: 'POST /api/customers/labels/unassign',
    method: 'POST',
    commandId: 'customers.labels.unassign',
    invoke: ({ cookie, bodyOverride } = {}) =>
      unassignLabel(makeRequest('http://localhost/api/customers/labels/unassign', {
        method: 'POST',
        cookie,
        body: { labelId, entityId, ...bodyOverride },
      })),
  },
  {
    name: 'GET /api/customers/pipelines',
    method: 'GET',
    isMultiOrgRead: true,
    invoke: ({ cookie } = {}) =>
      getPipelines(makeRequest('http://localhost/api/customers/pipelines', { method: 'GET', cookie })),
  },
  {
    name: 'POST /api/customers/pipelines',
    method: 'POST',
    commandId: 'customers.pipelines.create',
    invoke: ({ cookie, bodyOverride } = {}) =>
      createPipeline(makeRequest('http://localhost/api/customers/pipelines', {
        method: 'POST',
        cookie,
        body: { name: 'Sales', ...bodyOverride },
      })),
  },
  {
    name: 'PUT /api/customers/pipelines',
    method: 'PUT',
    commandId: 'customers.pipelines.update',
    expectNotFoundOnCrossOrgBody: true,
    invoke: ({ cookie, bodyOverride } = {}) =>
      updatePipeline(makeRequest('http://localhost/api/customers/pipelines', {
        method: 'PUT',
        cookie,
        body: { id: pipelineId, name: 'Renamed', ...bodyOverride },
      })),
  },
  {
    name: 'DELETE /api/customers/pipelines',
    method: 'DELETE',
    commandId: 'customers.pipelines.delete',
    expectNotFoundOnCrossOrgBody: true,
    invoke: ({ cookie, bodyOverride } = {}) =>
      deletePipeline(makeRequest('http://localhost/api/customers/pipelines', {
        method: 'DELETE',
        cookie,
        body: { id: pipelineId, ...bodyOverride },
      })),
  },
  {
    name: 'GET /api/customers/pipeline-stages',
    method: 'GET',
    isMultiOrgRead: true,
    invoke: ({ cookie } = {}) =>
      getPipelineStages(makeRequest('http://localhost/api/customers/pipeline-stages', { method: 'GET', cookie })),
  },
  {
    name: 'POST /api/customers/pipeline-stages',
    method: 'POST',
    commandId: 'customers.pipeline-stages.create',
    invoke: ({ cookie, bodyOverride } = {}) =>
      createPipelineStage(makeRequest('http://localhost/api/customers/pipeline-stages', {
        method: 'POST',
        cookie,
        body: { pipelineId, label: 'Qualified', ...bodyOverride },
      })),
  },
  {
    name: 'PUT /api/customers/pipeline-stages',
    method: 'PUT',
    commandId: 'customers.pipeline-stages.update',
    expectNotFoundOnCrossOrgBody: true,
    invoke: ({ cookie, bodyOverride } = {}) =>
      updatePipelineStage(makeRequest('http://localhost/api/customers/pipeline-stages', {
        method: 'PUT',
        cookie,
        body: { id: stageId, label: 'Updated', ...bodyOverride },
      })),
  },
  {
    name: 'DELETE /api/customers/pipeline-stages',
    method: 'DELETE',
    commandId: 'customers.pipeline-stages.delete',
    expectNotFoundOnCrossOrgBody: true,
    invoke: ({ cookie, bodyOverride } = {}) =>
      deletePipelineStage(makeRequest('http://localhost/api/customers/pipeline-stages', {
        method: 'DELETE',
        cookie,
        body: { id: stageId, ...bodyOverride },
      })),
  },
  {
    name: 'POST /api/customers/pipeline-stages/reorder',
    method: 'POST',
    commandId: 'customers.pipeline-stages.reorder',
    invoke: ({ cookie, bodyOverride } = {}) =>
      reorderPipelineStages(makeRequest('http://localhost/api/customers/pipeline-stages/reorder', {
        method: 'POST',
        cookie,
        body: { stages: [{ id: stageId, order: 0 }], ...bodyOverride },
      })),
  },
  {
    name: 'GET /api/customers/settings/address-format',
    method: 'GET',
    invoke: ({ cookie } = {}) =>
      getAddressFormat(makeRequest('http://localhost/api/customers/settings/address-format', { method: 'GET', cookie })),
  },
  {
    name: 'PUT /api/customers/settings/address-format',
    method: 'PUT',
    commandId: 'customers.settings.save',
    invoke: ({ cookie, bodyOverride } = {}) =>
      putAddressFormat(makeRequest('http://localhost/api/customers/settings/address-format', {
        method: 'PUT',
        cookie,
        body: { addressFormat: 'street_first', ...bodyOverride },
      })),
  },
  {
    name: 'GET /api/customers/settings/dictionary-sort-modes',
    method: 'GET',
    invoke: ({ cookie } = {}) =>
      getDictionarySortModes(makeRequest('http://localhost/api/customers/settings/dictionary-sort-modes', { method: 'GET', cookie })),
  },
  {
    name: 'PATCH /api/customers/settings/dictionary-sort-modes',
    method: 'PATCH',
    commandId: 'customers.settings.save_dictionary_sort_modes',
    invoke: ({ cookie, bodyOverride } = {}) =>
      patchDictionarySortModes(makeRequest('http://localhost/api/customers/settings/dictionary-sort-modes', {
        method: 'PATCH',
        cookie,
        body: { dictionarySortModes: { statuses: 'label_asc' }, ...bodyOverride },
      })),
  },
  {
    name: 'GET /api/customers/settings/stuck-threshold',
    method: 'GET',
    invoke: ({ cookie } = {}) =>
      getStuckThreshold(makeRequest('http://localhost/api/customers/settings/stuck-threshold', { method: 'GET', cookie })),
  },
  {
    name: 'PUT /api/customers/settings/stuck-threshold',
    method: 'PUT',
    commandId: 'customers.settings.save_stuck_threshold',
    invoke: ({ cookie, bodyOverride } = {}) =>
      putStuckThreshold(makeRequest('http://localhost/api/customers/settings/stuck-threshold', {
        method: 'PUT',
        cookie,
        body: { stuckThresholdDays: 21, ...bodyOverride },
      })),
  },
  {
    name: 'POST /api/customers/tags/assign',
    method: 'POST',
    commandId: 'customers.tags.assign',
    invoke: ({ cookie, bodyOverride } = {}) =>
      assignTag(makeRequest('http://localhost/api/customers/tags/assign', {
        method: 'POST',
        cookie,
        body: { tagId, entityId, ...bodyOverride },
      })),
  },
  {
    name: 'POST /api/customers/tags/unassign',
    method: 'POST',
    commandId: 'customers.tags.unassign',
    invoke: ({ cookie, bodyOverride } = {}) =>
      unassignTag(makeRequest('http://localhost/api/customers/tags/unassign', {
        method: 'POST',
        cookie,
        body: { tagId, entityId, ...bodyOverride },
      })),
  },
]

describe('13 customers action & settings routes enforce authorized organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEm.fork.mockReturnValue(mockEm)
    mockEm.find.mockResolvedValue([])
    mockEm.findOne.mockResolvedValue({ id: entityId, kind: 'person' })
    mockRbacService.userHasAllFeatures.mockResolvedValue(true)
    mockMutationGuard.validateMutation.mockResolvedValue({
      ok: true,
      shouldRunAfterSuccess: true,
      metadata: { token: 'guard' },
    })
    mockMutationGuard.afterMutationSuccess.mockResolvedValue(undefined)
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockLoadCustomerSettings.mockResolvedValue(null)
    mockCommandBus.execute.mockResolvedValue({
      result: {
        interactionId,
        labelId,
        slug: 'vip',
        label: 'VIP',
        assignmentId: entityId,
        created: true,
        entityKind: 'person',
        pipelineId,
        stageId,
        settingsId: entityId,
        addressFormat: 'street_first',
        dictionarySortModes: { statuses: 'label_asc' },
        stuckThresholdDays: 21,
      },
      logEntry: null,
    })
    // User's home org is orgA, but authorized selected org is orgB.
    mockGetAuthFromRequest.mockResolvedValue({
      sub: userId,
      tenantId,
      orgId: orgA,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId,
      selectedId: orgB,
      filterIds: [orgB],
      allowedIds: [orgB],
    })
  })

  it.each(routeCases)('$name returns 401 when unauthenticated', async (routeCase) => {
    mockGetAuthFromRequest.mockResolvedValueOnce(null)
    const response = await routeCase.invoke()
    expect(response.status).toBe(401)
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
    expect(mockEm.find).not.toHaveBeenCalled()
  })

  it.each(routeCases)('$name rejects selectionRejected with 422 (clears cookie on GET only)', async (routeCase) => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId,
      selectedId: orgA,
      filterIds: [orgA],
      allowedIds: [orgA],
      selectionRejected: true,
    })
    const response = await routeCase.invoke({ cookie: `om_selected_org=${orgB}` })
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
    if (routeCase.method === 'GET') {
      expect(response.headers.get('set-cookie')).toContain('om_selected_org=;')
      expect(response.headers.get('set-cookie')).toContain('Max-Age=0')
    } else {
      expect(response.headers.get('set-cookie')).toBeNull()
    }
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
    expect(mockEm.find).not.toHaveBeenCalled()
  })

  it.each(routeCases)('$name handles explicitly empty filterIds without falling back to auth.orgId', async (routeCase) => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId,
      selectedId: null,
      filterIds: [],
      allowedIds: [],
    })
    const response = await routeCase.invoke()
    if (routeCase.isMultiOrgRead) {
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ items: [], total: 0 })
    } else {
      expect(response.status).toBe(403)
    }
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
    expect(mockEm.find).not.toHaveBeenCalled()
  })

  it.each(routeCases.filter((c) => !c.isMultiOrgRead))(
    '$name rejects All-organizations cookie with 400 organization_scope_required',
    async (routeCase) => {
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId,
        selectedId: null,
        filterIds: [orgB],
        allowedIds: [orgB],
      })
      const response = await routeCase.invoke({ cookie: 'om_selected_org=__all__' })
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ code: 'organization_scope_required' })
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    },
  )

  it.each(routeCases.filter((c) => c.isMultiOrgRead))(
    '$name scopes multi-org GET to authorized allowed/filter orgs under All-organizations without leaking home orgA',
    async (routeCase) => {
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId,
        selectedId: null,
        filterIds: [orgB],
        allowedIds: [orgB],
      })
      const response = await routeCase.invoke({ cookie: 'om_selected_org=__all__' })
      expect(response.status).toBe(200)
      expect(mockEm.find).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          tenantId,
          organizationId: { $in: [orgB] },
        }),
        expect.anything(),
      )
    },
  )

  it.each(routeCases.filter((c) => c.commandId))(
    '$name executes $commandId with rewritten scopedAuth.orgId = orgB and validated organizationIds = [orgB]',
    async (routeCase) => {
      const response = await routeCase.invoke({ cookie: `om_selected_org=${orgB}` })
      expect([200, 201]).toContain(response.status)
      expect(mockCommandBus.execute).toHaveBeenCalledTimes(1)
      const [executedId, payload] = mockCommandBus.execute.mock.calls[0] as [
        string,
        { ctx: { auth: { orgId?: string | null }; selectedOrganizationId?: string | null; organizationIds?: string[] | null } },
      ]
      expect(executedId).toBe(routeCase.commandId)
      expect(payload.ctx.auth.orgId).toBe(orgB)
      expect(payload.ctx.selectedOrganizationId).toBe(orgB)
      expect(payload.ctx.organizationIds).toEqual([orgB])
    },
  )

  it.each(routeCases.filter((c) => c.method !== 'GET'))(
    '$name rejects cross-org body organizationId pointing to home orgA',
    async (routeCase) => {
      const response = await routeCase.invoke({
        cookie: `om_selected_org=${orgB}`,
        bodyOverride: { organizationId: orgA },
      })
      expect(response.status).toBe(routeCase.expectNotFoundOnCrossOrgBody ? 404 : 403)
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    },
  )

  it('prevents cross-org dictionary color/icon bleed on multi-org GET /api/customers/pipeline-stages', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId,
      selectedId: null,
      filterIds: [orgA, orgB],
      allowedIds: [orgA, orgB],
    })
    mockEm.find
      .mockResolvedValueOnce([
        {
          id: '10000000-0000-4000-8000-000000000001',
          pipelineId,
          label: 'Qualified',
          order: 0,
          defaultProbability: 25,
          organizationId: orgA,
          tenantId,
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
          updatedAt: new Date('2026-01-01T00:00:00.000Z'),
        },
        {
          id: '10000000-0000-4000-8000-000000000002',
          pipelineId,
          label: 'Qualified',
          order: 1,
          defaultProbability: 50,
          organizationId: orgB,
          tenantId,
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
          updatedAt: new Date('2026-01-01T00:00:00.000Z'),
        },
      ])
      .mockResolvedValueOnce([
        { organizationId: orgA, normalizedValue: 'qualified', color: '#111111', icon: 'lucide:a' },
        { organizationId: orgB, normalizedValue: 'qualified', color: '#222222', icon: 'lucide:b' },
      ])

    const response = await getPipelineStages(
      makeRequest('http://localhost/api/customers/pipeline-stages', { method: 'GET', cookie: 'om_selected_org=__all__' }),
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as { items: Array<{ organizationId: string; color: string | null; icon: string | null }> }
    expect(body.items.find((item) => item.organizationId === orgA)).toMatchObject({ color: '#111111', icon: 'lucide:a' })
    expect(body.items.find((item) => item.organizationId === orgB)).toMatchObject({ color: '#222222', icon: 'lucide:b' })
  })

  it.each([
    ['POST /api/customers/labels', createLabel, 'http://localhost/api/customers/labels'],
    ['POST /api/customers/labels/assign', assignLabel, 'http://localhost/api/customers/labels/assign'],
    ['POST /api/customers/labels/unassign', unassignLabel, 'http://localhost/api/customers/labels/unassign'],
  ] as const)('%s returns 422 before Zod validation when selection is rejected', async (_name, handler, url) => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId,
      selectedId: orgA,
      filterIds: [orgA],
      allowedIds: [orgA],
      selectionRejected: true,
    })

    const response = await handler(makeRequest(url, { method: 'POST', body: {} }))
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(mockEm.findOne).not.toHaveBeenCalled()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it.each([
    ['POST /api/customers/labels/assign', assignLabel, 'http://localhost/api/customers/labels/assign'],
    ['POST /api/customers/labels/unassign', unassignLabel, 'http://localhost/api/customers/labels/unassign'],
  ] as const)('%s returns 403 before querying CustomerEntity when caller lacks both manage features', async (_name, handler, url) => {
    mockRbacService.userHasAllFeatures.mockResolvedValue(false)

    const response = await handler(
      makeRequest(url, {
        method: 'POST',
        cookie: `om_selected_org=${orgB}`,
        body: { labelId, entityId },
      }),
    )
    expect(response.status).toBe(403)
    expect(mockEm.findOne).not.toHaveBeenCalled()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it.each([
    [
      'POST /api/customers/pipelines',
      () =>
        createPipeline(
          makeRequest('http://localhost/api/customers/pipelines', {
            method: 'POST',
            cookie: `om_selected_org=${orgA}`,
            body: { name: 'Sibling Pipeline', organizationId: orgB },
          }),
        ),
      'customers.pipelines.create',
      201,
    ],
    [
      'PUT /api/customers/settings/stuck-threshold',
      () =>
        putStuckThreshold(
          makeRequest('http://localhost/api/customers/settings/stuck-threshold', {
            method: 'PUT',
            cookie: `om_selected_org=${orgA}`,
            body: { stuckThresholdDays: 11, organizationId: orgB },
          }),
        ),
      'customers.settings.save_stuck_threshold',
      200,
    ],
  ] as const)(
    '%s honors an authorized sibling body organizationId override and returns 403 when rejected (#12248)',
    async (_name, invoke, commandId, expectedStatus) => {
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId,
        selectedId: orgB,
        filterIds: [orgB],
        allowedIds: null,
      })
      const okRes = await invoke()
      expect(okRes.status).toBe(expectedStatus)
      expect(mockResolveOrganizationScopeForRequest).toHaveBeenCalledWith(
        expect.objectContaining({ selectedId: orgB }),
      )
      expect(mockCommandBus.execute).toHaveBeenCalledWith(
        commandId,
        expect.objectContaining({
          input: expect.objectContaining({ organizationId: orgB, tenantId }),
          ctx: expect.objectContaining({ selectedOrganizationId: orgB, organizationIds: [orgB] }),
        }),
      )

      mockCommandBus.execute.mockClear()
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId,
        selectedId: orgA,
        filterIds: [orgA],
        allowedIds: null,
        selectionRejected: true,
      })
      const deniedRes = await invoke()
      expect(deniedRes.status).toBe(403)
      expect(await deniedRes.json()).toMatchObject({ error: 'Forbidden' })
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    },
  )
})
