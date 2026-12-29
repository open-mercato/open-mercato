/** @jest-environment node */

import { NextRequest } from 'next/server'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const FORM_ID = '44444444-4444-4444-8444-444444444444'
const SUBMISSION_A_ID = '55555555-5555-4555-8555-555555555555'
const SUBMISSION_B_ID = '66666666-6666-4666-8666-666666666666'
const SUBJECT_ID = '77777777-7777-4777-8777-777777777777'

const mockGetAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockLoadAcl = jest.fn()
const mockAnonymize = jest.fn()
const mockListSubmissionsByForm = jest.fn()
const mockGetFormAnalytics = jest.fn()
const mockExportSubject = jest.fn()
const mockReopen = jest.fn()
const mockAuditLog = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    locale: 'en',
    t: (_key: string, fallback?: string) => fallback ?? _key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('../../events', () => ({
  emitFormsEvent: jest.fn(async () => undefined),
}))

import { POST as anonymizeSubmission } from '../submissions/[submissionId]/anonymize/route'
import { GET as listSubmissions } from '../[id]/submissions/route'
import { GET as getAnalytics } from '../[id]/analytics/route'
import { GET as exportSubject } from '../subjects/[subjectType]/[subjectId]/export/route'
import { POST as reopenSubmission } from '../submissions/[submissionId]/reopen/route'
import { AnonymizeServiceError } from '../../services/anonymize-service'

describe('Forms staff API org isolation (#13899: home org A, limited role on org B)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockAuditLog.mockResolvedValue(undefined)
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-a-limited-to-b',
      tenantId: TENANT_ID,
      orgId: ORG_A,
      roles: ['org-b-forms-admin'],
      isSuperAdmin: false,
    })
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: [
        'forms.view',
        'forms.submissions.anonymize',
        'forms.submissions.export',
        'forms.submissions.manage',
      ],
      organizations: [ORG_B],
    })
    const em = {
      find: jest.fn(async (Entity: { name?: string }) => {
        if (Entity?.name === 'Organization') {
          return [
            { id: ORG_A, isActive: true, descendantIds: [] },
            { id: ORG_B, isActive: true, descendantIds: [] },
          ]
        }
        return []
      }),
    }
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'rbacService') return { loadAcl: mockLoadAcl }
        if (name === 'formsAnonymizeService') return { anonymize: mockAnonymize }
        if (name === 'formsSubmissionService') return { listSubmissionsByForm: mockListSubmissionsByForm }
        if (name === 'commandBus') return { execute: mockReopen }
        if (name === 'formsAnalyticsService') return { computeFormAnalytics: mockGetFormAnalytics }
        if (name === 'formsExportService') return { exportSubject: mockExportSubject }
        if (name === 'formsAccessAuditLogger') return { log: mockAuditLog }
        throw new Error(`Unexpected dependency: ${name}`)
      },
    })
  })

  it.each([
    ['org B selected', { Cookie: `om_selected_org=${ORG_B}` }],
    ['no org cookie selected', {}],
  ])('POST /submissions/[id]/anonymize scopes to org B (%s), never home org A', async (_label, headers) => {
    mockAnonymize.mockImplementation(async (id: string, scope: { organizationId: string }) => {
      if (id === SUBMISSION_A_ID && scope.organizationId !== ORG_A) {
        throw new AnonymizeServiceError('SUBMISSION_NOT_FOUND', 'Submission not found')
      }
      return { revisionsAnonymized: 1, submissionAnonymizedAt: new Date('2026-05-01T00:00:00Z') }
    })

    // Attempt to anonymize org A's submission fails with 404 because scope resolves to ORG_B.
    const attackRes = await anonymizeSubmission(
      new NextRequest(`http://localhost/api/forms/submissions/${SUBMISSION_A_ID}/anonymize`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ confirm: 'DELETE' }),
      }),
      { params: Promise.resolve({ submissionId: SUBMISSION_A_ID }) },
    )
    expect(attackRes.status).toBe(404)
    expect(mockAnonymize).toHaveBeenCalledWith(SUBMISSION_A_ID, {
      tenantId: TENANT_ID,
      organizationId: ORG_B,
    })

    // Control: anonymizing org B's submission succeeds and audits under ORG_B.
    const okRes = await anonymizeSubmission(
      new NextRequest(`http://localhost/api/forms/submissions/${SUBMISSION_B_ID}/anonymize`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ confirm: 'DELETE' }),
      }),
      { params: Promise.resolve({ submissionId: SUBMISSION_B_ID }) },
    )
    expect(okRes.status).toBe(200)
    expect(mockAnonymize).toHaveBeenLastCalledWith(SUBMISSION_B_ID, {
      tenantId: TENANT_ID,
      organizationId: ORG_B,
    })
    expect(mockAuditLog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: ORG_B, submissionId: SUBMISSION_B_ID }),
    )
  })

  it('rejects explicitly selecting unauthorized home org A with 422 on anonymize', async () => {
    const res = await anonymizeSubmission(
      new NextRequest(`http://localhost/api/forms/submissions/${SUBMISSION_A_ID}/anonymize`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Cookie: `om_selected_org=${ORG_A}`,
        },
        body: JSON.stringify({ confirm: 'DELETE' }),
      }),
      { params: Promise.resolve({ submissionId: SUBMISSION_A_ID }) },
    )
    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(mockAnonymize).not.toHaveBeenCalled()
  })

  it('rejects explicitly empty allowed organization scope with 403', async () => {
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['forms.submissions.anonymize'],
      organizations: [],
    })

    const res = await anonymizeSubmission(
      new NextRequest(`http://localhost/api/forms/submissions/${SUBMISSION_A_ID}/anonymize`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirm: 'DELETE' }),
      }),
      { params: Promise.resolve({ submissionId: SUBMISSION_A_ID }) },
    )
    expect(res.status).toBe(403)
    expect(mockAnonymize).not.toHaveBeenCalled()
  })

  it('scopes GET /[id]/submissions, GET /[id]/analytics, GET /subjects/.../export, and POST /reopen to org B', async () => {
    mockListSubmissionsByForm.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 25 })
    mockGetFormAnalytics.mockResolvedValue({ summary: {} })
    mockExportSubject.mockResolvedValue({ document: {}, submissionIds: [] })
    mockReopen.mockImplementation(async (_commandId: string, args: { ctx: { submissionResults: Record<string, unknown> } }) => {
      args.ctx.submissionResults.reopen = {
        id: SUBMISSION_B_ID,
        formId: FORM_ID,
        formVersion: 1,
        organizationId: ORG_B,
        tenantId: TENANT_ID,
        status: 'reopened',
        createdAt: new Date('2026-05-01T00:00:00Z'),
        updatedAt: new Date('2026-05-01T00:00:00Z'),
      }
      return { result: { id: SUBMISSION_B_ID } }
    })

    const headers = { Cookie: `om_selected_org=${ORG_B}` }

    const subRes = await listSubmissions(
      new NextRequest(`http://localhost/api/forms/${FORM_ID}/submissions`, { headers }),
      { params: Promise.resolve({ id: FORM_ID }) },
    )
    expect(subRes.status).toBe(200)
    expect(mockListSubmissionsByForm).toHaveBeenCalledWith(expect.objectContaining({ organizationId: ORG_B }))

    const analyticsRes = await getAnalytics(
      new NextRequest(`http://localhost/api/forms/${FORM_ID}/analytics`, { headers }),
      { params: Promise.resolve({ id: FORM_ID }) },
    )
    expect(analyticsRes.status).toBe(200)
    expect(mockGetFormAnalytics).toHaveBeenCalledWith(
      expect.objectContaining({ formId: FORM_ID, tenantId: TENANT_ID, organizationId: ORG_B }),
    )

    const exportRes = await exportSubject(
      new NextRequest(`http://localhost/api/forms/subjects/customer:person/${SUBJECT_ID}/export`, { headers }),
      { params: { subjectType: 'customer:person', subjectId: SUBJECT_ID } },
    )
    expect(exportRes.status).toBe(200)
    expect(mockExportSubject).toHaveBeenCalledWith(
      expect.objectContaining({
        subjectType: 'customer:person',
        subjectId: SUBJECT_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_B,
      }),
    )

    const reopenRes = await reopenSubmission(
      new NextRequest(`http://localhost/api/forms/submissions/${SUBMISSION_B_ID}/reopen`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ submissionId: SUBMISSION_B_ID }) },
    )
    expect(reopenRes.status).toBe(200)
    expect(mockReopen).toHaveBeenCalledWith(
      'forms.submission.reopen',
      expect.objectContaining({
        input: expect.objectContaining({ submissionId: SUBMISSION_B_ID, tenantId: TENANT_ID, organizationId: ORG_B }),
      }),
    )
  })

  it('clears the stale cookie when a GET route rejects unauthorized home org A with 422', async () => {
    const res = await listSubmissions(
      new NextRequest(`http://localhost/api/forms/${FORM_ID}/submissions`, {
        headers: { Cookie: `om_selected_org=${ORG_A}` },
      }),
      { params: Promise.resolve({ id: FORM_ID }) },
    )
    expect(res.status).toBe(422)
    expect(res.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(mockListSubmissionsByForm).not.toHaveBeenCalled()
  })

  it('supports superadmin own-tenant fallback and returns 400 (never 401) for foreign-tenant null org', async () => {
    mockListSubmissionsByForm.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 25 })
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'superadmin-1',
      tenantId: TENANT_ID,
      actorTenantId: TENANT_ID,
      orgId: null,
      actorOrgId: ORG_A,
      roles: ['superadmin'],
      isSuperAdmin: true,
    })

    const ownRes = await listSubmissions(
      new NextRequest(`http://localhost/api/forms/${FORM_ID}/submissions`),
      { params: Promise.resolve({ id: FORM_ID }) },
    )
    expect(ownRes.status).toBe(200)
    expect(mockListSubmissionsByForm).toHaveBeenCalledWith(expect.objectContaining({ organizationId: ORG_A }))

    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'superadmin-1',
      tenantId: '99999999-9999-4999-8999-999999999999',
      actorTenantId: TENANT_ID,
      orgId: null,
      actorOrgId: ORG_A,
      roles: ['superadmin'],
      isSuperAdmin: true,
    })

    const foreignRes = await listSubmissions(
      new NextRequest(`http://localhost/api/forms/${FORM_ID}/submissions`),
      { params: Promise.resolve({ id: FORM_ID }) },
    )
    expect(foreignRes.status).toBe(400)
    expect(await foreignRes.json()).toMatchObject({ code: 'organization_scope_required' })
  })
})
