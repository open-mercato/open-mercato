/** @jest-environment node */

import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import { POST } from '../api/route'

jest.mock('../data/entities', () => ({}))
jest.mock('../commands/shared', () => ({ FORM_RESOURCE_KIND: 'forms.form' }))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({
    tenantId,
    selectedId: organizationId,
    filterIds: [organizationId],
    allowedIds: [organizationId],
  }),
  isSelectionRejectedByFeatureScope: () => false,
  resolveAuthorizedOrganizationIdForRequest: async () => organizationId,
}))

const mockExecute = jest.fn()
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => name === 'commandBus' ? { execute: mockExecute } : undefined,
  }),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const validate = jest.fn()
const afterSuccess = jest.fn()

function createRequest() {
  return new Request('https://example.test/api/forms', {
    method: 'POST',
    body: JSON.stringify({ key: 'intake', name: 'Intake', defaultLocale: 'en', supportedLocales: ['en'] }),
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: 'user-1', tenantId, orgId: organizationId })
  registerMutationGuards([{
    moduleId: 'forms',
    guards: [{ id: 'forms.test-guard', targetEntity: 'forms.form', operations: ['create'], validate, afterSuccess }],
  }])
})
afterEach(() => registerMutationGuards([]))

it('returns a registered guard rejection without running the create command', async () => {
  validate.mockResolvedValue({ ok: false, status: 423, body: { error: 'locked' } })
  const response = await POST(createRequest())
  expect(response.status).toBe(423)
  await expect(response.json()).resolves.toEqual({ error: 'locked' })
  expect(mockExecute).not.toHaveBeenCalled()
  expect(afterSuccess).not.toHaveBeenCalled()
})

it('passes the validated transformation to the create command in the original scope', async () => {
  validate.mockResolvedValue({
    ok: true,
    modifiedPayload: { name: 'Guarded intake', tenantId: 'different-tenant' },
    shouldRunAfterSuccess: true,
  })
  mockExecute.mockResolvedValue({ result: { formId: 'created' } })
  const response = await POST(createRequest())
  expect(response.status).toBe(201)
  expect(mockExecute).toHaveBeenCalledWith('forms.form.create', expect.objectContaining({
    input: expect.objectContaining({ name: 'Guarded intake', tenantId, organizationId }),
  }))
  expect(afterSuccess).toHaveBeenCalledTimes(1)
})
