import { databaseDeclarations } from '../database'
import { ONBOARDING_SIGNUP_EMAIL_QUEUE } from '../lib/signup-email-queue'

const provider = databaseDeclarations.jobProviders![0]
const requestedAt = '2026-12-21T10:00:00.000Z'
const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '22222222-2222-4222-8222-222222222222'
const verification = { kind: 'verification', requestId: 'request-1', locale: 'en', requestedAt }
const tenantlessNotice = { kind: 'existing-account-notice', userId: 'user-1', tenantId: null, organizationId: null, requestedAt }
const tenantNotice = { ...tenantlessNotice, tenantId, organizationId: '33333333-3333-4333-8333-333333333333' }
const input = (payload: unknown, metadata?: Record<string, unknown>) => ({
  queue: ONBOARDING_SIGNUP_EMAIL_QUEUE,
  workerIds: ['onboarding:signup-email-delivery'],
  payload,
  metadata,
})

it('owns only the onboarding signup email worker on its dedicated queue', () => {
  expect(provider.matches(input(verification))).toBe(true)
  expect(provider.matches({ ...input(verification), queue: 'other' })).toBe(false)
  expect(provider.matches({ ...input(verification), workerIds: ['other:worker'] })).toBe(false)
  expect(provider.matches({ ...input(verification), workerIds: ['onboarding:signup-email-delivery', 'other:worker'] })).toBe(false)
})

it.each([verification, { ...verification, kind: 'admin-notification' }, tenantlessNotice])(
  'uses restricted identity context for onboarding jobs without a tenant', async (payload) => {
    await expect(provider.resolve(input(payload))).resolves.toEqual({
      kind: 'identity', tenantId: null, source: 'identity', operation: ONBOARDING_SIGNUP_EMAIL_QUEUE,
    })
  },
)

it('retains the validated tenant context for an existing-account notice', async () => {
  await expect(provider.resolve(input(tenantNotice, { tenantId }))).resolves.toEqual({
    kind: 'tenant', tenantId, source: 'worker', operation: ONBOARDING_SIGNUP_EMAIL_QUEUE,
  })
})

it('rejects malformed or contradictory job scope declarations', async () => {
  await expect(provider.resolve(input(null))).rejects.toThrow('Invalid onboarding signup email job')
  await expect(provider.resolve(input({ ...tenantNotice, tenantId: '' }))).rejects.toThrow('verified tenant UUID')
  await expect(provider.resolve(input(tenantNotice, { tenantId: otherTenantId }))).rejects.toThrow('Conflicting')
  await expect(provider.resolve(input(verification, { tenantId }))).rejects.toThrow('Conflicting')
  await expect(provider.resolve(input(tenantlessNotice, { tenantId }))).rejects.toThrow('Conflicting')
})
