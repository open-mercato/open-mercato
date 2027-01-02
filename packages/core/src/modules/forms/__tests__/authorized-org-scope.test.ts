/** @jest-environment node */

import { NextRequest } from 'next/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '99999999-9999-4999-8999-999999999999'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const ORG_C = '44444444-4444-4444-8444-444444444444'
const FORM_ID = '55555555-5555-4555-8555-555555555555'
const VERSION_ID = '66666666-6666-4666-8666-666666666666'
const DISTRIBUTION_ID = '77777777-7777-4777-8777-777777777777'
const INVITATION_ID = '88888888-8888-4888-8888-888888888888'
const SUBMISSION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const USER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockResolveAuthorizedOrganizationIdForRequest = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn(() => false)
const mockCommandBusExecute = jest.fn()
const mockEmFindAndCount = jest.fn()
const mockEmFind = jest.fn()
const mockEmFindOne = jest.fn()
const mockAnonymize = jest.fn()
const mockListSubmissionsByForm = jest.fn()
const mockComputeFormAnalytics = jest.fn()
const mockAuditLog = jest.fn()

const mockContainer = {
  hasRegistration: jest.fn(() => true),
  resolve: jest.fn((token: string) => {
    if (token === 'em') {
      return {
        findAndCount: mockEmFindAndCount,
        find: mockEmFind,
        findOne: mockEmFindOne,
      }
    }
    if (token === 'commandBus') return { execute: mockCommandBusExecute }
    if (token === 'formsAnonymizeService') return { anonymize: mockAnonymize }
    if (token === 'formsSubmissionService') return { listSubmissionsByForm: mockListSubmissionsByForm }
    if (token === 'formsAnalyticsService') return { computeFormAnalytics: mockComputeFormAnalytics }
    if (token === 'formsAccessAuditLogger') return { log: mockAuditLog }
    if (token === 'formVersionCompiler') return { compile: jest.fn() }
    throw new Error(`Unexpected container token: ${token}`)
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScopeForRequest(...args),
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) => mockResolveAuthorizedOrganizationIdForRequest(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => mockIsSelectionRejectedByFeatureScope(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    locale: 'en',
    t: (_key: string, fallback?: string) => fallback ?? _key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn(async () => ({
    ok: true,
    runAfterSuccess: jest.fn(async () => undefined),
  })),
}))

jest.mock('../events', () => ({
  emitFormsEvent: jest.fn(async () => undefined),
}))

import {
  CLEAR_SELECTED_ORG_COOKIE,
  assertExplicitBodyScopeMatches,
  buildCrudErrorResponse,
  buildScopedCommandContext,
  resolveAuthorizedMultiOrgScope,
  resolveAuthorizedSingleOrgScope,
  throwIfSelectionRejected,
} from '../lib/authorizedOrgScope'
import { GET as listForms, POST as createForm } from '../api/route'
import { GET as getForm, PATCH as patchForm, DELETE as deleteForm } from '../api/[id]/route'
import { POST as createDistribution } from '../api/[id]/distributions/route'
import { GET as getRunContext } from '../api/[id]/run/context/route'
import { POST as postRunSubmission } from '../api/[id]/run/submissions/route'
import { POST as forkVersion } from '../api/[id]/versions/fork/route'
import { PATCH as patchVersion } from '../api/[id]/versions/[versionId]/route'
import { POST as publishVersion } from '../api/[id]/versions/[versionId]/publish/route'
import { PATCH as patchDistribution } from '../api/distributions/[distributionId]/route'
import { POST as createInvitations } from '../api/distributions/[distributionId]/invitations/route'
import { POST as sendInvitation } from '../api/distributions/[distributionId]/invitations/[invitationId]/send/route'
import { GET as listSubmissions } from '../api/[id]/submissions/route'
import { GET as getAnalytics } from '../api/[id]/analytics/route'
import { POST as anonymizeSubmission } from '../api/submissions/[submissionId]/anonymize/route'
import { POST as reopenSubmission } from '../api/submissions/[submissionId]/reopen/route'
import { POST as assignActor } from '../api/submissions/[submissionId]/actors/route'

const translate = (_key: string, fallback?: string) => fallback ?? _key

describe('forms/lib/authorizedOrgScope unit helpers', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
  })

  it('throwIfSelectionRejected throws 422 + Set-Cookie clear on GET, and 422 without Set-Cookie on POST', () => {
    const scope = {
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [],
      allowedIds: [ORG_B],
      selectionRejected: true,
    }

    let getErr: unknown
    try {
      throwIfSelectionRejected(scope, new Request('http://localhost/api/forms', { method: 'GET' }), translate)
    } catch (error) {
      getErr = error
    }
    expect(isCrudHttpError(getErr)).toBe(true)
    expect((getErr as CrudHttpError).status).toBe(422)
    expect((getErr as CrudHttpError).body).toMatchObject({ code: 'organization_selection_invalid' })
    expect((getErr as CrudHttpError).headers).toEqual({ 'set-cookie': CLEAR_SELECTED_ORG_COOKIE })

    let postErr: unknown
    try {
      throwIfSelectionRejected(scope, new Request('http://localhost/api/forms', { method: 'POST' }), translate)
    } catch (error) {
      postErr = error
    }
    expect(isCrudHttpError(postErr)).toBe(true)
    expect((postErr as CrudHttpError).status).toBe(422)
    expect((postErr as CrudHttpError).headers).toBeUndefined()
  })

  it('throwIfSelectionRejected throws 403 when feature-rejected or allowedIds is empty', () => {
    mockIsSelectionRejectedByFeatureScope.mockReturnValueOnce(true)
    expect(() =>
      throwIfSelectionRejected(
        { tenantId: TENANT_ID, selectedId: null, filterIds: [], allowedIds: [ORG_B], selectionRejected: true },
        new Request('http://localhost/api/forms', { method: 'GET' }),
        translate,
      ),
    ).toThrow(CrudHttpError)

    let emptyErr: unknown
    try {
      throwIfSelectionRejected(
        { tenantId: TENANT_ID, selectedId: null, filterIds: [], allowedIds: [], selectionRejected: true },
        new Request('http://localhost/api/forms', { method: 'GET' }),
        translate,
      )
    } catch (error) {
      emptyErr = error
    }
    expect(isCrudHttpError(emptyErr)).toBe(true)
    expect((emptyErr as CrudHttpError).status).toBe(403)
  })

  it('resolveAuthorizedSingleOrgScope denies missing auth, unresolved scope, tenant mismatch, empty scope, and __all__', async () => {
    const auth = { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A, isSuperAdmin: false }

    await expect(
      resolveAuthorizedSingleOrgScope({
        scope: { tenantId: TENANT_ID, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] },
        auth: null,
        translate,
      }),
    ).rejects.toMatchObject({ status: 401 })

    await expect(
      resolveAuthorizedSingleOrgScope({
        scope: { tenantId: null, selectedId: null, filterIds: null, allowedIds: null },
        auth,
        translate,
      }),
    ).rejects.toMatchObject({ status: 400, body: expect.objectContaining({ code: 'organization_scope_required' }) })

    await expect(
      resolveAuthorizedSingleOrgScope({
        scope: { tenantId: OTHER_TENANT_ID, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] },
        auth,
        translate,
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      resolveAuthorizedSingleOrgScope({
        scope: { tenantId: TENANT_ID, selectedId: null, filterIds: [], allowedIds: [] },
        auth,
        translate,
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      resolveAuthorizedSingleOrgScope({
        scope: { tenantId: TENANT_ID, selectedId: null, filterIds: null, allowedIds: null },
        auth,
        request: new Request('http://localhost/api/forms', { headers: { Cookie: 'om_selected_org=__all__' } }),
        translate,
      }),
    ).rejects.toMatchObject({ status: 400, body: expect.objectContaining({ code: 'organization_scope_required' }) })

    // Home org A outside allowedIds [ORG_B] with no org cookie -> 403 Forbidden (#13898)
    await expect(
      resolveAuthorizedSingleOrgScope({
        scope: { tenantId: TENANT_ID, selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B] },
        auth,
        request: new Request('http://localhost/api/forms'),
        translate,
      }),
    ).rejects.toMatchObject({ status: 403 })

    // Missing home org with no selection -> 400 organization_scope_required
    await expect(
      resolveAuthorizedSingleOrgScope({
        scope: { tenantId: TENANT_ID, selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B] },
        auth: { ...auth, orgId: null },
        request: new Request('http://localhost/api/forms'),
        translate,
      }),
    ).rejects.toMatchObject({ status: 400, body: expect.objectContaining({ code: 'organization_scope_required' }) })
  })

  it('resolveAuthorizedSingleOrgScope narrows auth and buildScopedCommandContext narrows scope + organizationIds', async () => {
    const auth = { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A, isSuperAdmin: false }
    const scope = {
      tenantId: TENANT_ID,
      selectedId: ORG_B,
      filterIds: [ORG_A, ORG_B],
      allowedIds: [ORG_B],
    }
    const resolved = await resolveAuthorizedSingleOrgScope({ scope, auth, translate })
    expect(resolved.organizationId).toBe(ORG_B)
    expect(resolved.tenantId).toBe(TENANT_ID)
    expect(resolved.scopedAuth.orgId).toBe(ORG_B)
    expect(resolved.organizationIds).toEqual([ORG_B])

    const req = new Request('http://localhost/api/forms')
    const cmdCtx = buildScopedCommandContext({ container: mockContainer as never, resolved, request: req })
    expect(cmdCtx.auth?.orgId).toBe(ORG_B)
    expect(cmdCtx.selectedOrganizationId).toBe(ORG_B)
    expect(cmdCtx.organizationIds).toEqual([ORG_B])
    expect(cmdCtx.organizationScope?.allowedIds).toEqual([ORG_B])
    expect(cmdCtx.organizationScope?.filterIds).toEqual([ORG_B])
  })

  it('resolveAuthorizedMultiOrgScope supports unrestricted __all__, restricted __all__, and empty scope', () => {
    const auth = { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A, isSuperAdmin: false }

    const unrestricted = resolveAuthorizedMultiOrgScope({
      scope: { tenantId: TENANT_ID, selectedId: null, filterIds: null, allowedIds: null },
      auth,
      translate,
    })
    expect(unrestricted.isEmpty).toBe(false)
    expect(unrestricted.organizationIds).toBeNull()
    expect(unrestricted.scopedAuth.orgId).toBeNull()

    const restricted = resolveAuthorizedMultiOrgScope({
      scope: { tenantId: TENANT_ID, selectedId: null, filterIds: [ORG_A, ORG_B], allowedIds: [ORG_B] },
      auth,
      translate,
    })
    expect(restricted.isEmpty).toBe(false)
    expect(restricted.organizationIds).toEqual([ORG_B])

    const empty = resolveAuthorizedMultiOrgScope({
      scope: { tenantId: TENANT_ID, selectedId: null, filterIds: [], allowedIds: [] },
      auth,
      translate,
      emptyScopeBehavior: 'empty',
    })
    expect(empty.isEmpty).toBe(true)
    expect(empty.organizationIds).toEqual([])

    expect(() =>
      resolveAuthorizedMultiOrgScope({
        scope: { tenantId: TENANT_ID, selectedId: null, filterIds: [], allowedIds: [] },
        auth,
        translate,
        emptyScopeBehavior: 'forbid',
      }),
    ).toThrow(CrudHttpError)

    // Concrete parent selection stays strictly limited to the selected organization (excludes descendants).
    const concreteParent = resolveAuthorizedMultiOrgScope({
      scope: { tenantId: TENANT_ID, selectedId: ORG_A, filterIds: [ORG_A, ORG_B], allowedIds: [ORG_A, ORG_B] },
      auth,
      translate,
    })
    expect(concreteParent.isEmpty).toBe(false)
    expect(concreteParent.selectedOrganizationId).toBe(ORG_A)
    expect(concreteParent.organizationIds).toEqual([ORG_A])
    expect(concreteParent.organizationScope.filterIds).toEqual([ORG_A])
    expect(concreteParent.organizationScope.allowedIds).toEqual([ORG_A])

    // Explicit __all__ cookie forces multi-org mode (selectedOrganizationId: null) even if scope.selectedId fell back.
    const explicitAll = resolveAuthorizedMultiOrgScope({
      scope: { tenantId: TENANT_ID, selectedId: ORG_A, filterIds: [ORG_A, ORG_B], allowedIds: [ORG_A, ORG_B] },
      auth,
      request: new Request('http://localhost/api/forms', { headers: { Cookie: 'om_selected_org=__all__' } }),
      translate,
    })
    expect(explicitAll.isEmpty).toBe(false)
    expect(explicitAll.selectedOrganizationId).toBeNull()
    expect(explicitAll.organizationIds).toEqual([ORG_A, ORG_B])
  })

  it('assertExplicitBodyScopeMatches rejects forged organizationId/tenantId and malformed values', () => {
    const resolved = { organizationId: ORG_B, tenantId: TENANT_ID }

    expect(() => assertExplicitBodyScopeMatches({ organizationId: ORG_A }, resolved, translate)).toThrow(
      expect.objectContaining({ status: 403 }),
    )
    expect(() => assertExplicitBodyScopeMatches({ organization_id: ORG_A }, resolved, translate)).toThrow(
      expect.objectContaining({ status: 403 }),
    )
    expect(() => assertExplicitBodyScopeMatches({ tenantId: OTHER_TENANT_ID }, resolved, translate)).toThrow(
      expect.objectContaining({ status: 403 }),
    )
    expect(() => assertExplicitBodyScopeMatches({ tenant_id: OTHER_TENANT_ID }, resolved, translate)).toThrow(
      expect.objectContaining({ status: 403 }),
    )
    expect(() => assertExplicitBodyScopeMatches({ organizationId: 123 }, resolved, translate)).toThrow(
      expect.objectContaining({ status: 400 }),
    )
    expect(() => assertExplicitBodyScopeMatches({ organizationId: '   ' }, resolved, translate)).toThrow(
      expect.objectContaining({ status: 400 }),
    )

    expect(
      assertExplicitBodyScopeMatches({ organizationId: ` ${ORG_B} `, tenantId: TENANT_ID, name: 'ok' }, resolved, translate),
    ).toEqual({ organizationId: ORG_B, tenantId: TENANT_ID, name: 'ok' })
  })

  it('buildCrudErrorResponse preserves Set-Cookie and extra headers', () => {
    const err = new CrudHttpError(
      422,
      { error: 'invalid', code: 'organization_selection_invalid' },
      { headers: { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE } },
    )
    const res = buildCrudErrorResponse(err, { 'x-extra': '1' })
    expect(res.status).toBe(422)
    expect(res.headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)
    expect(res.headers.get('x-extra')).toBe('1')
  })
})

describe('forms admin routes fail-closed org scope enforcement', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockGetAuthFromRequest.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A,
      isSuperAdmin: false,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: ORG_B,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
    })
    mockEmFindAndCount.mockResolvedValue([[], 0])
    mockEmFind.mockResolvedValue([])
    mockEmFindOne.mockResolvedValue(null)
    mockCommandBusExecute.mockResolvedValue({ result: { formId: FORM_ID, updatedAt: new Date().toISOString() }, logEntry: null })
  })

  it('GET /api/forms returns empty list on empty scope without hitting DB, filters by authorized orgs on __all__, and clears cookie on 422', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [],
      allowedIds: [],
    })
    const emptyRes = await listForms(new Request('http://localhost/api/forms'))
    expect(emptyRes.status).toBe(200)
    await expect(emptyRes.json()).resolves.toEqual({
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
      totalPages: 0,
      selectedOrganizationId: null,
    })
    expect(mockEmFindAndCount).not.toHaveBeenCalled()

    // Concrete parent selection limits GET /api/forms strictly to parent (no child leakage) and returns organizationId + selectedOrganizationId.
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: ORG_A,
      filterIds: [ORG_A, ORG_B],
      allowedIds: [ORG_A, ORG_B],
    })
    const now = new Date('2026-01-02T00:00:00.000Z')
    mockEmFindAndCount.mockResolvedValueOnce([
      [
        {
          id: FORM_ID,
          organizationId: ORG_A,
          key: 'parent_form',
          name: 'Parent Form',
          description: null,
          status: 'draft',
          defaultLocale: 'en',
          supportedLocales: ['en'],
          currentPublishedVersionId: null,
          createdAt: now,
          updatedAt: now,
        },
      ],
      1,
    ])
    const parentRes = await listForms(
      new Request('http://localhost/api/forms', { headers: { Cookie: `om_selected_org=${ORG_A}` } }),
    )
    expect(parentRes.status).toBe(200)
    expect(mockEmFindAndCount).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: TENANT_ID, organizationId: { $in: [ORG_A] } }),
      expect.anything(),
    )
    await expect(parentRes.json()).resolves.toMatchObject({
      selectedOrganizationId: ORG_A,
      items: [{ id: FORM_ID, organizationId: ORG_A, key: 'parent_form' }],
    })

    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
    })
    const restrictedAllRes = await listForms(
      new Request('http://localhost/api/forms', { headers: { Cookie: 'om_selected_org=__all__' } }),
    )
    expect(restrictedAllRes.status).toBe(200)
    expect(mockEmFindAndCount).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: TENANT_ID, organizationId: { $in: [ORG_B] } }),
      expect.anything(),
    )
    await expect(restrictedAllRes.json()).resolves.toMatchObject({
      selectedOrganizationId: null,
    })

    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [],
      allowedIds: [ORG_B],
      selectionRejected: true,
    })
    const rejectedRes = await listForms(
      new Request('http://localhost/api/forms', { headers: { Cookie: `om_selected_org=${ORG_C}` } }),
    )
    expect(rejectedRes.status).toBe(422)
    expect(rejectedRes.headers.get('set-cookie')).toContain('om_selected_org=;')
    await expect(rejectedRes.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
  })

  it('rejects forged body organizationId with 403 across all forms write routes before reaching commandBus', async () => {
    const forgedCases: Array<{ label: string; run: () => Promise<Response> }> = [
      {
        label: 'POST /api/forms',
        run: () =>
          createForm(
            new Request('http://localhost/api/forms', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ key: 'forged_form', name: 'Forged', organizationId: ORG_A }),
            }),
          ),
      },
      {
        label: 'PATCH /api/forms/[id]',
        run: () =>
          patchForm(
            new Request(`http://localhost/api/forms/${FORM_ID}`, {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ name: 'Forged', organizationId: ORG_A }),
            }),
          ),
      },
      {
        label: 'POST /api/forms/[id]/distributions',
        run: () =>
          createDistribution(
            new Request(`http://localhost/api/forms/${FORM_ID}/distributions`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ mode: 'open', defaultLocale: 'en', organizationId: ORG_A }),
            }),
          ),
      },
      {
        label: 'POST /api/forms/[id]/run/submissions',
        run: () =>
          postRunSubmission(
            new Request(`http://localhost/api/forms/${FORM_ID}/run/submissions`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                formVersionId: VERSION_ID,
                answers: {},
                hidden: {},
                endingKey: null,
                locale: 'en',
                organizationId: ORG_A,
              }),
            }),
            { params: Promise.resolve({ id: FORM_ID }) },
          ),
      },
      {
        label: 'POST /api/forms/[id]/versions/fork',
        run: () =>
          forkVersion(
            new Request(`http://localhost/api/forms/${FORM_ID}/versions/fork`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ organizationId: ORG_A }),
            }),
          ),
      },
      {
        label: 'PATCH /api/forms/[id]/versions/[versionId]',
        run: () =>
          patchVersion(
            new Request(`http://localhost/api/forms/${FORM_ID}/versions/${VERSION_ID}`, {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ changelog: 'x', organizationId: ORG_A }),
            }),
          ),
      },
      {
        label: 'POST /api/forms/[id]/versions/[versionId]/publish',
        run: () =>
          publishVersion(
            new Request(`http://localhost/api/forms/${FORM_ID}/versions/${VERSION_ID}/publish`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ changelog: 'x', organizationId: ORG_A }),
            }),
          ),
      },
      {
        label: 'PATCH /api/forms/distributions/[distributionId]',
        run: () =>
          patchDistribution(
            new Request(`http://localhost/api/forms/distributions/${DISTRIBUTION_ID}`, {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ status: 'paused', organizationId: ORG_A }),
            }),
          ),
      },
      {
        label: 'POST /api/forms/distributions/[distributionId]/invitations',
        run: () =>
          createInvitations(
            new Request(`http://localhost/api/forms/distributions/${DISTRIBUTION_ID}/invitations`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ recipients: [{ email: 'a@example.com' }], organizationId: ORG_A }),
            }),
          ),
      },
      {
        label: 'POST /api/forms/distributions/[distributionId]/invitations/[invitationId]/send',
        run: () =>
          sendInvitation(
            new Request(`http://localhost/api/forms/distributions/${DISTRIBUTION_ID}/invitations/${INVITATION_ID}/send`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ organizationId: ORG_A }),
            }),
          ),
      },
      {
        label: 'POST /api/forms/submissions/[submissionId]/anonymize',
        run: () =>
          anonymizeSubmission(
            new NextRequest(`http://localhost/api/forms/submissions/${SUBMISSION_ID}/anonymize`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ confirm: 'DELETE', organizationId: ORG_A }),
            }),
            { params: Promise.resolve({ submissionId: SUBMISSION_ID }) },
          ),
      },
      {
        label: 'POST /api/forms/submissions/[submissionId]/reopen',
        run: () =>
          reopenSubmission(
            new NextRequest(`http://localhost/api/forms/submissions/${SUBMISSION_ID}/reopen`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ organizationId: ORG_A }),
            }),
            { params: Promise.resolve({ submissionId: SUBMISSION_ID }) },
          ),
      },
      {
        label: 'POST /api/forms/submissions/[submissionId]/actors',
        run: () =>
          assignActor(
            new NextRequest(`http://localhost/api/forms/submissions/${SUBMISSION_ID}/actors`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ user_id: USER_ID, role: 'reviewer', organizationId: ORG_A }),
            }),
            { params: Promise.resolve({ submissionId: SUBMISSION_ID }) },
          ),
      },
    ]

    for (const testCase of forgedCases) {
      const res = await testCase.run()
      expect(res.status).toBe(403)
    }
    expect(mockCommandBusExecute).not.toHaveBeenCalled()
    expect(mockAnonymize).not.toHaveBeenCalled()
  })

  it('preserves Set-Cookie clear header on 422 in GET /api/forms/[id]/run/context and GET /api/forms/[id]', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [],
      allowedIds: [ORG_B],
      selectionRejected: true,
    })

    const runCtxRes = await getRunContext(
      new Request(`http://localhost/api/forms/${FORM_ID}/run/context`, {
        headers: { Cookie: `om_selected_org=${ORG_C}` },
      }),
      { params: Promise.resolve({ id: FORM_ID }) },
    )
    expect(runCtxRes.status).toBe(422)
    expect(runCtxRes.headers.get('set-cookie')).toContain('om_selected_org=;')
    await expect(runCtxRes.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })

    const detailRes = await getForm(
      new Request(`http://localhost/api/forms/${FORM_ID}`, {
        headers: { Cookie: `om_selected_org=${ORG_C}` },
      }),
    )
    expect(detailRes.status).toBe(422)
    expect(detailRes.headers.get('set-cookie')).toContain('om_selected_org=;')
    await expect(detailRes.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
  })

  it('rejects superadmin explicit __all__ with 400 and superadmin stale cookie with 422 on authorized-scope routes too', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      actorTenantId: TENANT_ID,
      orgId: null,
      actorOrgId: ORG_A,
      isSuperAdmin: true,
      roles: ['superadmin'],
    })

    // Explicit __all__ cookie -> 400 organization_scope_required
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })
    const allSubsRes = await listSubmissions(
      new NextRequest(`http://localhost/api/forms/${FORM_ID}/submissions`, {
        headers: { Cookie: 'om_selected_org=__all__' },
      }),
      { params: Promise.resolve({ id: FORM_ID }) },
    )
    expect(allSubsRes.status).toBe(400)
    await expect(allSubsRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

    // Stale cookie -> 422 + cookie clear on GET
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [],
      allowedIds: null,
      selectionRejected: true,
    })
    const staleAnalyticsRes = await getAnalytics(
      new NextRequest(`http://localhost/api/forms/${FORM_ID}/analytics`, {
        headers: { Cookie: `om_selected_org=${ORG_C}` },
      }),
      { params: Promise.resolve({ id: FORM_ID }) },
    )
    expect(staleAnalyticsRes.status).toBe(422)
    expect(staleAnalyticsRes.headers.get('set-cookie')).toContain('om_selected_org=;')
    await expect(staleAnalyticsRes.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(mockComputeFormAnalytics).not.toHaveBeenCalled()
    expect(mockListSubmissionsByForm).not.toHaveBeenCalled()
  })

  it('passes narrowed ctx.auth.orgId (org B, never home org A) to commandBus on POST /api/forms and DELETE /api/forms/[id]', async () => {
    const createRes = await createForm(
      new Request('http://localhost/api/forms', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          key: 'valid_org_b_form',
          name: 'Valid Org B',
          defaultLocale: 'en',
          supportedLocales: ['en'],
        }),
      }),
    )
    expect(createRes.status).toBe(201)
    expect(mockCommandBusExecute).toHaveBeenCalledWith(
      'forms.form.create',
      expect.objectContaining({
        input: expect.objectContaining({ organizationId: ORG_B, tenantId: TENANT_ID }),
        ctx: expect.objectContaining({
          selectedOrganizationId: ORG_B,
          organizationIds: [ORG_B],
          auth: expect.objectContaining({ orgId: ORG_B, tenantId: TENANT_ID }),
        }),
      }),
    )

    const delRes = await deleteForm(
      new Request(`http://localhost/api/forms/${FORM_ID}`, { method: 'DELETE' }),
    )
    expect(delRes.status).toBe(200)
    expect(mockCommandBusExecute).toHaveBeenLastCalledWith(
      'forms.form.archive',
      expect.objectContaining({
        input: expect.objectContaining({ id: FORM_ID, organizationId: ORG_B, tenantId: TENANT_ID }),
        ctx: expect.objectContaining({
          selectedOrganizationId: ORG_B,
          organizationIds: [ORG_B],
          auth: expect.objectContaining({ orgId: ORG_B, tenantId: TENANT_ID }),
        }),
      }),
    )
  })
})
