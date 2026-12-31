/** @jest-environment node */

import { NextRequest } from 'next/server'
import { CommandBus } from '@open-mercato/shared/lib/commands'
import { registerCommandInterceptors } from '@open-mercato/shared/lib/commands/command-interceptor-store'
import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import '../commands/submission'
import { DistributionService } from '../services/distribution-service'
import { POST as publicStart } from '../api/public/start/route'
import { POST as reopen } from '../api/submissions/[submissionId]/reopen/route'
import { POST as assign } from '../api/submissions/[submissionId]/actors/route'
import { DELETE as revoke } from '../api/submissions/[submissionId]/actors/[actorId]/route'
import { POST as portalStart } from '../api/form-submissions/route'
import { POST as portalSubmit } from '../api/form-submissions/[id]/submit/route'
import { POST as publicSubmit } from '../api/public/submissions/[id]/submit/route'
import { PATCH as portalSave } from '../api/form-submissions/[id]/route'
import { PATCH as publicSave } from '../api/public/submissions/[id]/route'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const submissionId = '33333333-3333-4333-8333-333333333333'
const userId = '44444444-4444-4444-8444-444444444444'
const actorId = '55555555-5555-4555-8555-555555555555'
const revisionId = '66666666-6666-4666-8666-666666666666'
const mockAuth = { sub: userId, tenantId, orgId: organizationId }
const mockPrincipal = { source: 'token', principal: actorId, tenantId, organizationId, role: 'participant' }
const mockService = {
  start: jest.fn(async () => ({
    submission: { id: submissionId },
    revision: { id: revisionId },
    decodedData: { name: 'private answer' },
    actors: [],
  })),
  reopen: jest.fn(async () => ({ id: submissionId, status: 'reopened' })),
  assignActor: jest.fn(async () => ({ id: actorId, submissionId, userId, role: 'reviewer' })),
  revokeActor: jest.fn(),
  save: jest.fn(async () => ({ revision: { id: revisionId }, coalesced: true })),
  submit: jest.fn(async () => ({ id: submissionId, status: 'submitted' })),
}
const mockDistribution = {
  resolveBySlug: jest.fn(),
  resolvePortalStartDistribution: jest.fn(async () => null),
  reservePortalResponseSlot: jest.fn(async () => null),
  beginAnonymous: jest.fn(),
  reserveResponseSlot: jest.fn(),
  markInvitationSubmitted: jest.fn(),
  refreshAccessToken: jest.fn(() => 'refreshed'),
}
const mockLog = jest.fn()
const mockStore = { get: jest.fn(), set: jest.fn() }
const mockBus = new CommandBus()
const validate = jest.fn()
const afterSuccess = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: async () => mockAuth }))
jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  getCustomerAuthFromRequest: async () => mockAuth,
}))
jest.mock('../lib/runtime-principal', () => ({ resolveRuntimePrincipal: async () => mockPrincipal }))
jest.mock('../api/public/rate-limit', () => ({
  getPublicClientIp: jest.fn(),
  buildPublicRateLimitKey: jest.fn(),
  enforcePublicRateLimit: async () => null,
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => {
    const services = new Map<string, () => unknown>([
      ['commandBus', () => mockBus],
      ['commandOperationStore', () => mockStore],
      ['actionLogService', () => ({ log: mockLog })],
      ['formsSubmissionService', () => mockService],
      ['formsDistributionService', () => mockDistribution],
      ['em', () => ({ findOne: async () => ({ distributionId: actorId }) })],
    ])
    return {
      hasRegistration: (name: string) => services.has(name),
      resolve: (name: string) => services.get(name)?.(),
    }
  },
}))

function request(method: string, body?: unknown) {
  return new NextRequest('https://example.test/api/forms', { method, body: JSON.stringify(body) })
}

const staff = [
  { command: 'reopen', run: () => reopen(request('POST'), { params: { submissionId } }), status: 200 },
  { command: 'assign_actor', run: () => assign(request('POST', { user_id: userId, role: 'participant' }), { params: { submissionId } }), status: 201 },
  { command: 'revoke_actor', run: () => revoke(request('DELETE'), { params: { submissionId, actorId } }), status: 200 },
]

beforeEach(() => {
  jest.clearAllMocks()
  registerMutationGuards([{
    moduleId: 'forms',
    guards: [{ id: 'forms.test', targetEntity: 'forms.submission', operations: ['update'], validate, afterSuccess }],
  }])
})

afterEach(() => {
  registerMutationGuards([])
  registerCommandInterceptors([])
})

it.each(staff)('blocks $command before writing', async ({ run }) => {
  validate.mockResolvedValue({ ok: false, status: 423, body: { error: 'locked' } })
  const response = await run()
  expect(response.status).toBe(423)
  await expect(response.json()).resolves.toEqual({ error: 'locked' })
  for (const write of Object.values(mockService)) expect(write).not.toHaveBeenCalled()
  expect(mockLog).not.toHaveBeenCalled()
  expect(afterSuccess).not.toHaveBeenCalled()
})

it.each(staff)('logs $command in staff scope and completes the guard', async ({ command, run, status }) => {
  validate.mockResolvedValue({
    ok: true,
    modifiedPayload: { role: 'reviewer', tenantId: 'other', submissionId: 'other' },
    shouldRunAfterSuccess: true,
  })
  const response = await run()
  expect(response.status).toBe(status)
  expect(mockLog).toHaveBeenCalledWith(expect.objectContaining({
    commandId: `forms.submission.${command}`, actorUserId: userId,
    resourceKind: 'forms.submission', resourceId: submissionId, tenantId, organizationId,
  }))
  expect(afterSuccess).toHaveBeenCalledWith(expect.objectContaining({ resourceId: submissionId }))
  if (command === 'assign_actor') {
    expect(mockService.assignActor).toHaveBeenCalledWith({ tenantId, organizationId, submissionId, userId, role: 'reviewer', assignedBy: userId })
    await expect(response.json()).resolves.toMatchObject({ actor: { id: actorId, role: 'reviewer' } })
  }
})

it.each([['portal', portalSubmit], ['public', publicSubmit]] as const)('honors a submit interceptor on the %s route', async (_source, submit) => {
  const beforeExecute = jest.fn(async () => ({ ok: false, status: 409, message: 'closed', body: { error: 'closed' } }))
  registerCommandInterceptors([{
    moduleId: 'forms', interceptors: [{ id: 'forms.test', targetCommand: 'forms.submission.submit', beforeExecute }],
  }])
  const response = await submit(request('POST', { base_revision_id: revisionId }), { params: { id: submissionId } })
  expect(beforeExecute).toHaveBeenCalledTimes(1)
  expect(response.status).toBe(409)
  await expect(response.json()).resolves.toEqual({ error: 'closed' })
  expect(mockService.submit).not.toHaveBeenCalled()
  expect(mockDistribution.reserveResponseSlot).not.toHaveBeenCalled()
  expect(mockDistribution.markInvitationSubmitted).not.toHaveBeenCalled()
  expect(validate).not.toHaveBeenCalled()
})

it.each([['portal', portalSave], ['public', publicSave]] as const)('logs %s autosaves without answers', async (source, save) => {
  const response = await save(request('PATCH', { base_revision_id: revisionId, patch: { name: 'private answer' } }), { params: { id: submissionId } })
  expect(response.status).toBe(200)
  await expect(response.json()).resolves.toMatchObject({
    revision: { id: revisionId },
    ...(source === 'portal' ? { coalesced: true } : { access_token: 'refreshed' }),
  })
  expect(mockLog).toHaveBeenCalledWith(expect.objectContaining({
    commandId: 'forms.submission.save', tenantId, organizationId, resourceId: submissionId,
    context: expect.objectContaining({
      respondent: source === 'portal' ? { source: 'customer', principal: userId } : { source: 'token', principal: actorId },
    }),
  }))
  expect(JSON.stringify([mockLog.mock.calls, mockStore.set.mock.calls])).not.toContain('private answer')
  expect(validate).not.toHaveBeenCalled()
})

it('returns portal answers only to the caller and stores identifiers for recovery', async () => {
  const response = await portalStart(request('POST', {
    form_key: 'consent_form', subject_type: 'customer', subject_id: userId,
  }))
  expect(response.status).toBe(201)
  await expect(response.json()).resolves.toMatchObject({
    submission: { id: submissionId }, revision: { id: revisionId }, decoded_data: { name: 'private answer' },
  })
  expect(mockLog).toHaveBeenCalledWith(expect.objectContaining({ commandId: 'forms.submission.start', resourceId: submissionId }))
  expect(mockStore.set).toHaveBeenCalledWith(expect.objectContaining({ result: { submissionId, revisionId } }))
  expect(JSON.stringify([mockLog.mock.calls, mockStore.set.mock.calls])).not.toContain('private answer')
})

it('rejects a change to the authorized submission before reserving a slot', async () => {
  registerCommandInterceptors([{
    moduleId: 'forms',
    interceptors: [{
      id: 'forms.test',
      targetCommand: 'forms.submission.submit',
      beforeExecute: async () => ({ modifiedInput: { submissionId: revisionId } }),
    }],
  }])
  const response = await publicSubmit(request('POST', { base_revision_id: revisionId }), { params: { id: submissionId } })
  expect(response.status).toBe(403)
  expect(mockDistribution.reserveResponseSlot).not.toHaveBeenCalled()
  expect(mockService.submit).not.toHaveBeenCalled()
})

it('rejects invalid guard changes before assignment and skips the success hook', async () => {
  validate.mockResolvedValue({ ok: true, modifiedPayload: { user_id: 'invalid' }, shouldRunAfterSuccess: true })
  const response = await assign(request('POST', { user_id: userId, role: 'participant' }), { params: { submissionId } })
  expect(response.status).toBe(422)
  expect(mockService.assignActor).not.toHaveBeenCalled()
  expect(afterSuccess).not.toHaveBeenCalled()
})

it('leaves no started invitation when a public start is rejected', async () => {
  const em = {
    findOne: async () => ({ key: 'consent_form' }),
    create: jest.fn((_entity: unknown, data: unknown) => data),
    persist: jest.fn(),
    flush: jest.fn(),
  }
  const distribution = new DistributionService({
    emFactory: () => em as never,
    submissionService: mockService as never,
    emitEvent: jest.fn(),
  })
  mockDistribution.resolveBySlug.mockResolvedValue({
    distribution: { id: actorId, tenantId, organizationId, status: 'active', settings: {} },
  })
  mockDistribution.beginAnonymous.mockImplementation(distribution.beginAnonymous.bind(distribution))
  registerCommandInterceptors([{
    moduleId: 'forms',
    interceptors: [{
      id: 'forms.test',
      targetCommand: 'forms.submission.start',
      beforeExecute: async () => ({ ok: false, status: 409, message: 'closed' }),
    }],
  }])
  const response = await publicStart(request('POST', { slug: 'public-form' }))
  expect(response.status).toBe(409)
  expect(em.persist).not.toHaveBeenCalled()
  expect(em.flush).not.toHaveBeenCalled()
  expect(mockService.start).not.toHaveBeenCalled()
})

it('does not send post-commit log errors to the respondent', async () => {
  mockLog.mockRejectedValueOnce(new Error('[internal] database error'))
  const response = await portalSubmit(request('POST', { base_revision_id: revisionId }), { params: { id: submissionId } })
  expect(mockService.submit).toHaveBeenCalledTimes(1)
  expect(response.status).toBe(500)
  await expect(response.json()).resolves.toEqual({ error: 'INTERNAL_ERROR', message: 'forms.errors.internal' })
})
