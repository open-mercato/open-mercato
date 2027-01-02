import { asValue, createContainer } from 'awilix'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { POST as createExternalClaim } from '../api/external/claims/route'
import { POST as createPortalClaim } from '../api/portal/claims/route'
import { resolveAuthorizedLinkedCustomerAuth } from '../lib/portalAuthGuard'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({
    tenantId,
    selectedId: organizationId,
    filterIds: [organizationId],
    allowedIds: [organizationId],
  }),
  getSelectedOrganizationFromRequest: () => null,
  isSelectionRejectedByFeatureScope: () => false,
}))
jest.mock('../lib/portalAuthGuard', () => ({ resolveAuthorizedLinkedCustomerAuth: jest.fn() }))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const customerUserId = '33333333-3333-4333-8333-333333333333'
const customerId = '44444444-4444-4444-8444-444444444444'
const claimId = '55555555-5555-4555-8555-555555555555'
const apiKeyId = '66666666-6666-4666-8666-666666666666'
const externalRef = 'fixture-claim'
const lines = [{ faultDescription: 'Fixture defect' }]
const externalClaim = { id: claimId, claimNumber: 'WC-001', status: 'submitted', externalRef }
const externalResponse = { ok: true, ...externalClaim, lines: [] }

const validate = jest.fn()
const afterSuccess = jest.fn()
const execute = jest.fn()

function externalRequest() {
  return new Request('https://example.test/api/warranty_claims/external/claims', {
    method: 'POST',
    body: JSON.stringify({ externalRef, contactEmail: 'fixture@example.test', lines }),
  })
}

function portalRequest() {
  return new Request('https://example.test/api/warranty_claims/portal/claims', {
    method: 'POST',
    body: JSON.stringify({ reasonCode: 'defect', lines }),
  })
}

beforeEach(() => {
  jest.resetAllMocks()
  jest.mocked(resolveAuthorizedLinkedCustomerAuth).mockResolvedValue({
    sub: customerUserId,
    sid: 'fixture-session',
    type: 'customer',
    tenantId,
    orgId: organizationId,
    customerEntityId: customerId,
    email: 'fixture@example.test',
    displayName: 'Fixture customer',
    resolvedFeatures: [],
  })
  jest.mocked(getAuthFromRequest).mockResolvedValue({
    sub: customerUserId,
    tenantId,
    orgId: organizationId,
    isApiKey: true,
    keyId: apiKeyId,
  })
  const em = { fork: () => em, findOne: async () => null }
  jest.mocked(createRequestContainer).mockResolvedValue(createContainer().register({
    commandBus: asValue({ execute }),
    em: asValue(em),
  }))
  jest.mocked(findOneWithDecryption).mockResolvedValueOnce(null).mockResolvedValue(externalClaim)
  jest.mocked(findWithDecryption).mockResolvedValue([])
  execute.mockResolvedValue({ result: { claimId } })
  validate.mockResolvedValue({ ok: true, shouldRunAfterSuccess: true })
  registerMutationGuards([{
    moduleId: 'warranty_claims',
    guards: [{
      id: 'claim-create-audit',
      targetEntity: 'warranty_claims.claim',
      operations: ['create'],
      validate,
      afterSuccess,
    }],
  }])
})

afterEach(() => {
  registerMutationGuards([])
})

test.each([
  ['portal', createPortalClaim, portalRequest, customerUserId, { ok: true, claimId }],
  ['external', createExternalClaim, externalRequest, apiKeyId, externalResponse],
] as const)('%s intake passes the committed claim ID to its guard', async (_name, post, request, userId, body) => {
  const response = await post(request())

  expect(response.status).toBe(201)
  await expect(response.json()).resolves.toEqual(body)
  expect(validate).toHaveBeenCalledWith(expect.objectContaining({ resourceId: null, operation: 'create' }))
  expect(afterSuccess).toHaveBeenCalledTimes(1)
  expect(afterSuccess).toHaveBeenCalledWith(expect.objectContaining({
    resourceId: claimId,
    userId,
    tenantId,
    organizationId,
    operation: 'create',
  }))
  expect(execute.mock.calls.map(([command]) => command)).toEqual([
    'warranty_claims.claim.create',
    'warranty_claims.claim.submit',
  ])
  expect(afterSuccess.mock.invocationCallOrder[0]).toBeGreaterThan(execute.mock.invocationCallOrder[1])
})

test('external intake returns an existing claim without a create callback', async () => {
  jest.mocked(findOneWithDecryption).mockReset().mockResolvedValue(externalClaim)

  const response = await createExternalClaim(externalRequest())

  expect(response.status).toBe(200)
  await expect(response.json()).resolves.toEqual(externalResponse)
  expect(execute).not.toHaveBeenCalled()
  expect(afterSuccess).not.toHaveBeenCalled()
})

const draft = {
  ...externalClaim, status: 'draft', channel: 'api', claimType: 'warranty',
  contactEmail: 'fixture@example.test', updatedAt: new Date('2026-07-12T10:00:00Z'),
}
const draftLine = {
  ...lines[0], lineStatus: 'pending', lineNo: 1, qtyClaimed: '1.0000', quarantineStatus: 'none',
  warrantyStatus: 'unknown', creditAmount: null, qtyApproved: null, qtyReceived: null, orderLineId: null,
}

test('a failed submit and failed cleanup can be retried without creating or submitting twice', async () => {
  jest.mocked(findOneWithDecryption).mockReset()
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(draft)
    .mockResolvedValueOnce(draft)
    .mockResolvedValue(externalClaim)
  jest.mocked(findWithDecryption).mockResolvedValueOnce([draftLine])
  execute.mockResolvedValueOnce({ result: { claimId } })
    .mockRejectedValueOnce(new CrudHttpError(409, { error: 'warranty_claims.errors.conflict' }))
    .mockRejectedValueOnce(new Error('[internal] cleanup interrupted'))
  expect((await createExternalClaim(externalRequest())).status).toBe(409)
  const retry = await createExternalClaim(externalRequest())
  const replay = await createExternalClaim(externalRequest())
  expect(retry.status).toBe(200)
  await expect(retry.json()).resolves.toEqual(externalResponse)
  await expect(replay.json()).resolves.toEqual(externalResponse)
  expect(execute.mock.calls.map(([command]) => command)).toEqual([
    'warranty_claims.claim.create',
    'warranty_claims.claim.submit',
    'warranty_claims.claim.delete',
    'warranty_claims.claim.submit',
  ])
})

test('external retries submit the same interrupted intake and read the winner after a conflict', async () => {
  jest.mocked(findOneWithDecryption).mockReset().mockResolvedValueOnce(draft).mockResolvedValue(externalClaim)
  jest.mocked(findWithDecryption).mockResolvedValueOnce([draftLine])
  execute.mockRejectedValueOnce(new Error('[internal] another request submitted first'))
  const retry = await createExternalClaim(externalRequest())
  const second = await createExternalClaim(externalRequest())
  expect(retry.status).toBe(200)
  expect(second.status).toBe(200)
  await expect(retry.json()).resolves.toEqual(externalResponse)
  expect(validate).toHaveBeenCalledTimes(1)
  expect(execute).toHaveBeenCalledTimes(1)
  expect(execute).toHaveBeenCalledWith('warranty_claims.claim.submit', expect.objectContaining({
    input: { id: claimId, organizationId, tenantId, updatedAt: draft.updatedAt },
  }))
})

test.each([
  [{ ...draft, channel: 'staff' }, 0],
  [{ ...draft, contactEmail: 'other@example.test' }, 0],
  [{ ...draft, currencyCode: 'EUR' }, 0],
  [{ ...draft, totalClaimedAmount: '9' }, 0],
  [{ ...draft, creditMemoId: claimId }, 0],
  [draft, 1],
] as const)('never reports a completed submission for draft %j', async (existing, attempts) => {
  jest.mocked(findOneWithDecryption).mockReset().mockResolvedValue(existing)
  jest.mocked(findWithDecryption).mockResolvedValueOnce([draftLine])
  const response = await createExternalClaim(externalRequest())
  expect(response.status).toBe(409)
  await expect(response.json()).resolves.not.toHaveProperty('ok', true)
  expect(execute).toHaveBeenCalledTimes(attempts)
})

test.each([
  { qtyClaimed: '2' }, { creditAmount: '5' }, { creditAmount: '0' }, { qtyApproved: '1' },
  { disposition: 'credit_only' }, { orderLineId: claimId }, { variantId: claimId },
  { vendorClaimLineId: claimId }, { coreCreditAmount: '2' }, { restockingFee: '1' },
])('does not resume an external draft after a staff line edit %j', async (edit) => {
  jest.mocked(findOneWithDecryption).mockReset().mockResolvedValue(draft)
  jest.mocked(findWithDecryption).mockResolvedValueOnce([{ ...draftLine, ...edit }])
  const response = await createExternalClaim(externalRequest())
  expect(response.status).toBe(409)
  expect(execute).not.toHaveBeenCalled()
})
