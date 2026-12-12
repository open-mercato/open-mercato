import { resolveOnboardingTermsSnapshot } from '../modules/onboarding/lib/optionalLegalServices'

describe('resolveOnboardingTermsSnapshot', () => {
  it('captures published terms snapshot on platform host', async () => {
    const resolveCurrent = jest.fn(async () => ({
      documentId: '33333333-3333-4333-8333-333333333333',
      kind: 'terms',
      version: 4,
      contentHash: 'sha256:123456',
    }))
    const container = {
      hasRegistration: (key: string) => key === 'legalDocumentService',
      resolve: () => ({ resolveCurrent }),
    }
    const headers = new Headers({ host: 'localhost:3000' })
    const result = await resolveOnboardingTermsSnapshot(container, { headers, locale: 'en' })
    expect(result).toEqual({
      termsDocumentId: '33333333-3333-4333-8333-333333333333',
      termsDocumentVersion: 4,
      termsDocumentContentHash: 'sha256:123456',
    })
    expect(resolveCurrent).toHaveBeenCalledWith({
      kind: 'terms',
      scope: { tenantId: null },
      locale: 'en',
    })
  })

  it('returns nulls on unknown host or when content module is disabled', async () => {
    const container = {
      hasRegistration: () => false,
      resolve: () => {
        throw new Error('missing')
      },
    }
    const absent = await resolveOnboardingTermsSnapshot(container, {
      headers: new Headers({ host: 'localhost:3000' }),
      locale: 'en',
    })
    expect(absent).toEqual({
      termsDocumentId: null,
      termsDocumentVersion: null,
      termsDocumentContentHash: null,
    })

    const unknownHost = await resolveOnboardingTermsSnapshot(
      {
        hasRegistration: () => true,
        resolve: () => ({
          resolveCurrent: async () => ({
            documentId: 'doc-1',
            kind: 'terms',
            version: 1,
            contentHash: 'sha256:abc',
          }),
        }),
      },
      { headers: new Headers({ host: 'stranger.example.org' }), locale: 'en' },
    )
    expect(unknownHost).toEqual({
      termsDocumentId: null,
      termsDocumentVersion: null,
      termsDocumentContentHash: null,
    })
  })
})
