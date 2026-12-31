import { createHash } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { OnboardingStartInput } from '../../data/validators'
import { OnboardingService } from '../service'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

const input: OnboardingStartInput = {
  email: 'new@example.com',
  firstName: 'First',
  lastName: 'Last',
  organizationName: 'Organization',
  termsAccepted: true,
  marketingConsent: true,
  locale: 'pl',
}

function setup(existing: unknown = null) {
  jest.mocked(findOneWithDecryption).mockResolvedValue(existing as never)
  const em = {
    create: jest.fn((_entity: unknown, values: unknown) => values),
    persist: jest.fn(),
    transactional: (run: (transaction: EntityManager) => Promise<unknown>) => run(em as unknown as EntityManager),
  }
  return { em, service: new OnboardingService(em as unknown as EntityManager) }
}

test('persists the canonical wording hash for a new grant with no client label', async () => {
  const { service } = setup()
  const renderedMarketingLabel = 'Zgoda dla administratora'
  const { request } = await service.createOrUpdateRequest(input, { renderedMarketingLabel })

  expect(request).toMatchObject({
    locale: 'pl',
    marketingConsent: true,
    marketingLabelHash: createHash('sha256').update(renderedMarketingLabel).digest('hex'),
  })
})

test('client wording alone cannot create a grant', async () => {
  const { em, service } = setup()

  await expect(service.createOrUpdateRequest({ ...input, marketingLabelText: 'Untrusted' }))
    .rejects.toThrow('Missing server-rendered onboarding marketing label')
  expect(em.persist).not.toHaveBeenCalled()
})

test('resending a legacy pending request without a wording hash clears marketing consent while preserving locale', async () => {
  const existing = {
    status: 'pending',
    expiresAt: new Date(Date.now() + 60_000),
    createdAt: new Date(Date.now() - 15 * 60_000),
    tokenHash: 'old-token-hash',
    marketingLabelHash: null,
    marketingConsent: true,
    locale: 'en',
  }
  const { em, service } = setup(existing)
  const { request } = await service.createOrUpdateRequest(input, { renderedMarketingLabel: 'New wording' })

  expect(request).toBe(existing)
  expect(request).toMatchObject({ marketingLabelHash: null, marketingConsent: false, locale: 'en' })
  expect(request.tokenHash).not.toBe('old-token-hash')
  expect(em.persist).not.toHaveBeenCalled()
})

test('resending with the same marketing consent wording hash preserves consent', async () => {
  const renderedMarketingLabel = 'Zgoda dla administratora'
  const expectedHash = createHash('sha256').update(renderedMarketingLabel).digest('hex')
  const existing = {
    status: 'pending',
    expiresAt: new Date(Date.now() + 60_000),
    createdAt: new Date(Date.now() - 15 * 60_000),
    tokenHash: 'old-token-hash',
    marketingLabelHash: expectedHash,
    marketingConsent: true,
    locale: 'pl',
  }
  const { em, service } = setup(existing)
  const { request } = await service.createOrUpdateRequest(input, { renderedMarketingLabel })

  expect(request).toBe(existing)
  expect(request).toMatchObject({ marketingLabelHash: expectedHash, marketingConsent: true, locale: 'pl' })
  expect(request.tokenHash).not.toBe('old-token-hash')
  expect(em.persist).not.toHaveBeenCalled()
})

test('resending with a different marketing consent wording hash clears consent', async () => {
  const existingHash = createHash('sha256').update('Original wording').digest('hex')
  const existing = {
    status: 'pending',
    expiresAt: new Date(Date.now() + 60_000),
    createdAt: new Date(Date.now() - 15 * 60_000),
    tokenHash: 'old-token-hash',
    marketingLabelHash: existingHash,
    marketingConsent: true,
    locale: 'de',
  }
  const { em, service } = setup(existing)
  const { request } = await service.createOrUpdateRequest(input, { renderedMarketingLabel: 'Different wording' })

  expect(request).toBe(existing)
  expect(request).toMatchObject({ marketingLabelHash: null, marketingConsent: false, locale: 'de' })
  expect(em.persist).not.toHaveBeenCalled()
})
