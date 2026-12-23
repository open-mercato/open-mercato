import { NextRequest } from 'next/server'

const mockGetCustomerAuth = jest.fn()
const mockCreateContainer = jest.fn()

jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  getCustomerAuthFromRequest: (...args: unknown[]) => mockGetCustomerAuth(...args),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateContainer(...args),
}))

import { GET, PATCH } from '../api/form-submissions/[id]/route'
import { POST as uploadAttachment } from '../api/form-submissions/[id]/attachments/route'
import { POST as submit } from '../api/form-submissions/[id]/submit/route'
import { FormSubmissionActor } from '../data/entities'

const customer = {
  sub: '11111111-1111-4111-8111-111111111111',
  tenantId: '22222222-2222-4222-8222-222222222222',
  orgId: '33333333-3333-4333-8333-333333333333',
}

const routes = [
  { method: 'GET', suffix: '', handler: GET },
  { method: 'PATCH', suffix: '', handler: PATCH },
  { method: 'POST', suffix: '/submit', handler: submit },
  { method: 'POST', suffix: '/attachments', handler: uploadAttachment },
]

beforeEach(() => {
  jest.clearAllMocks()
  mockGetCustomerAuth.mockResolvedValue(customer)
})

describe('GET portal submission actor policy', () => {
  const submissionId = '44444444-4444-4444-8444-444444444444'
  const formId = '55555555-5555-4555-8555-555555555555'
  const assignment = {
    id: '66666666-6666-4666-8666-666666666666',
    submissionId,
    organizationId: customer.orgId,
    userId: customer.sub,
    role: 'respondent',
    revokedAt: null,
    deletedAt: null,
  }
  const inactiveAt = new Date('2026-01-01T00:00:00Z')
  const getCurrent = jest.fn()

  function getDetail(rows: Partial<FormSubmissionActor>[]) {
    const findOne = jest.fn(async (_entity: typeof FormSubmissionActor, criteria: Partial<FormSubmissionActor>) =>
      rows.find((row) => Object.entries(criteria).every(([key, value]) =>
        row[key as keyof FormSubmissionActor] === value,
      )) ?? null,
    )
    const services = { em: { findOne }, formsSubmissionService: { getCurrent } }
    mockCreateContainer.mockResolvedValue({ resolve: (name: keyof typeof services) => services[name] })
    const request = new NextRequest(`http://localhost/api/forms/form-submissions/${submissionId}`)
    return { findOne, response: GET(request, { params: { id: submissionId } }) }
  }

  it.each([
    { state: 'absent', rows: [] },
    { state: 'revoked', rows: [{ ...assignment, revokedAt: inactiveAt }] },
    { state: 'deleted', rows: [{ ...assignment, deletedAt: inactiveAt }] },
  ])('returns only not found when the assignment is $state', async ({ rows }) => {
    const { response } = getDetail(rows)
    const result = await response

    expect(result.status).toBe(404)
    expect(await result.json()).toEqual({ error: 'NOT_FOUND' })
    expect(getCurrent).not.toHaveBeenCalled()
  })

  it('returns the participant view using the active assignment and session scope', async () => {
    const submission = { id: submissionId, subjectType: 'customer', subjectId: customer.sub }
    const revision = { id: '77777777-7777-4777-8777-777777777777', submissionId, revisionNumber: 1 }
    const decodedData = { visibleAnswer: 'synthetic answer' }
    getCurrent.mockResolvedValue({ formVersion: { formId }, submission, revision, decodedData, actors: [assignment] })

    const { findOne, response } = getDetail([assignment])
    const result = await response

    expect(findOne).toHaveBeenCalledWith(FormSubmissionActor, {
      submissionId,
      organizationId: customer.orgId,
      userId: customer.sub,
      revokedAt: null,
      deletedAt: null,
    })
    expect(getCurrent).toHaveBeenCalledWith({
      submissionId,
      organizationId: customer.orgId,
      tenantId: customer.tenantId,
      viewerRole: assignment.role,
      viewerUserId: customer.sub,
    })
    expect(result.status).toBe(200)
    expect(await result.json()).toEqual({
      formId,
      submission: expect.objectContaining(submission),
      revision: expect.objectContaining(revision),
      decoded_data: decodedData,
      actors: [expect.objectContaining({ id: assignment.id, userId: customer.sub, role: assignment.role })],
    })
  })
})

describe.each(routes)('$method :id$suffix', ({ method, suffix, handler }) => {
  const id = 'incomplete-id'

  function callRoute() {
    const request = new NextRequest(`http://localhost/api/forms/form-submissions/${id}${suffix}`, {
      method,
      ...(method === 'GET' ? {} : { body: '{}' }),
    })
    return { request, response: handler(request, { params: Promise.resolve({ id }) }) }
  }

  it('returns not found before parsing the body or resolving services', async () => {
    const { request, response } = callRoute()
    const result = await response

    expect(result.status).toBe(404)
    expect(await result.json()).toEqual({ error: 'NOT_FOUND' })
    expect(request.bodyUsed).toBe(false)
    expect(mockCreateContainer).not.toHaveBeenCalled()
  })

  it('requires authentication before returning not found', async () => {
    mockGetCustomerAuth.mockResolvedValue(null)

    expect((await callRoute().response).status).toBe(401)
    expect(mockCreateContainer).not.toHaveBeenCalled()
  })
})
