import { resolveDocumentLogoUrl, toPublicDocumentLogoUrl } from '../documentLogo'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'

describe('toPublicDocumentLogoUrl', () => {
  it('accepts an absolute https URL', () => {
    expect(toPublicDocumentLogoUrl('https://cdn.example.com/brand/logo.png')).toBe('https://cdn.example.com/brand/logo.png')
    expect(toPublicDocumentLogoUrl('  https://cdn.example.com/logo.png  ')).toBe('https://cdn.example.com/logo.png')
  })

  it.each([
    ['http URL', 'http://cdn.example.com/logo.png'],
    ['relative path', '/images/logo.png'],
    ['relative attachment path', '/api/attachments/image/123'],
    ['absolute attachment URL', 'https://app.example.com/api/attachments/image/123/logo.png'],
    ['upper-case attachment path', 'https://app.example.com/API/Attachments/image/123'],
    ['percent-encoded attachment path', 'https://app.example.com/api/%61ttachments/image/123'],
    ['encoded slash attachment path', 'https://app.example.com/api%2Fattachments/image/123'],
    ['doubled slashes attachment path', 'https://app.example.com//api//attachments/image/123'],
    ['bare attachment root', 'https://app.example.com/api/attachments'],
    ['credentials in URL', 'https://user:pass@cdn.example.com/logo.png'],
    ['username only', 'https://user@cdn.example.com/logo.png'],
    ['data URL', 'data:image/png;base64,AAAA'],
    ['javascript URL', 'javascript:alert(1)'],
    ['protocol-relative URL', '//cdn.example.com/logo.png'],
    ['empty string', ''],
    ['whitespace', '   '],
    ['too long URL', `https://cdn.example.com/${'a'.repeat(2100)}.png`],
  ])('rejects %s', (_label, value) => {
    expect(toPublicDocumentLogoUrl(value)).toBeNull()
  })

  it('rejects null and undefined', () => {
    expect(toPublicDocumentLogoUrl(null)).toBeNull()
    expect(toPublicDocumentLogoUrl(undefined)).toBeNull()
  })
})

describe('resolveDocumentLogoUrl', () => {
  const findMock = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>

  beforeEach(() => {
    findMock.mockReset()
  })

  it('uses a preloaded organization without querying', async () => {
    const em = {} as never
    const url = await resolveDocumentLogoUrl(em, 'org-1', {
      organization: { id: 'org-1', logoUrl: 'https://cdn.example.com/logo.png' },
    })
    expect(url).toBe('https://cdn.example.com/logo.png')
    expect(findMock).not.toHaveBeenCalled()
  })

  it('loads the organization when none is preloaded and applies the https rule', async () => {
    findMock.mockResolvedValueOnce({ id: 'org-1', logoUrl: '/api/attachments/image/1' } as never)
    const url = await resolveDocumentLogoUrl({} as never, 'org-1', { tenantId: 'tenant-1' })
    expect(url).toBeNull()
    expect(findMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { id: 'org-1', deletedAt: null, tenant: 'tenant-1' },
      {},
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
  })

  it('returns null without an organization id', async () => {
    expect(await resolveDocumentLogoUrl({} as never, '')).toBeNull()
    expect(findMock).not.toHaveBeenCalled()
  })
})
