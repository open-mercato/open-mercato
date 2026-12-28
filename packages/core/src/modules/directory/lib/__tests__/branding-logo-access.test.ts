import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Organization } from '../../data/entities'
import { isCurrentOrganizationBrandingLogo, matchesOrganizationLogoAttachment } from '../branding-logo-access'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

const em = {} as unknown as EntityManager
const findOrg = jest.mocked(findOneWithDecryption)

beforeEach(() => findOrg.mockReset())

describe('matchesOrganizationLogoAttachment', () => {
  const id = '11111111-1111-4111-8111-111111111111'

  it('matches current file URLs and legacy image URLs for the exact attachment id', () => {
    expect(matchesOrganizationLogoAttachment(`/api/attachments/file/${id}`, id)).toBe(true)
    expect(matchesOrganizationLogoAttachment(`/api/attachments/image/${id}`, id)).toBe(true)
    expect(matchesOrganizationLogoAttachment(`/api/attachments/image/${id}/logo.png?width=320&height=320`, id)).toBe(true)
    expect(matchesOrganizationLogoAttachment(`/api/attachments/image/${id}?width=200`, id)).toBe(true)
  })

  it('rejects empty, external, or prefix-colliding URLs', () => {
    expect(matchesOrganizationLogoAttachment(null, id)).toBe(false)
    expect(matchesOrganizationLogoAttachment('', id)).toBe(false)
    expect(matchesOrganizationLogoAttachment('https://example.com/logo.png', id)).toBe(false)
    expect(matchesOrganizationLogoAttachment(`/api/attachments/file/${id}-extra`, id)).toBe(false)
    expect(matchesOrganizationLogoAttachment(`/api/attachments/file/${id}/logo.png`, id)).toBe(false)
    expect(matchesOrganizationLogoAttachment(`/api/attachments/file/${id}?download=1`, id)).toBe(false)
    expect(matchesOrganizationLogoAttachment(`https://example.com/api/attachments/image/${id}`, id)).toBe(false)
    expect(matchesOrganizationLogoAttachment(`/api/attachments/image/other?next=${id}`, id)).toBe(false)
    expect(matchesOrganizationLogoAttachment(`/api/attachments/image/${id}2`, id)).toBe(false)
  })
})

describe('isCurrentOrganizationBrandingLogo', () => {
  const tenantId = '22222222-2222-4222-8222-222222222222'
  const organizationId = '33333333-3333-4333-8333-333333333333'
  const attachmentId = '11111111-1111-4111-8111-111111111111'

  it('returns true only when the active scoped organization points to the attachment', async () => {
    findOrg.mockResolvedValue({ id: organizationId, logoUrl: `/api/attachments/file/${attachmentId}` } as never)
    await expect(isCurrentOrganizationBrandingLogo({ em, tenantId, organizationId, attachmentId })).resolves.toBe(true)
    expect(findOrg).toHaveBeenCalledWith(
      em,
      Organization,
      { id: organizationId, tenant: tenantId, deletedAt: null, isActive: true },
      { fields: ['id', 'logoUrl'] },
      { tenantId, organizationId },
    )
  })

  it('returns false for replaced logos or missing organizations', async () => {
    findOrg.mockResolvedValueOnce({ id: organizationId, logoUrl: '/api/attachments/file/other-id' } as never)
    await expect(isCurrentOrganizationBrandingLogo({ em, tenantId, organizationId, attachmentId })).resolves.toBe(false)

    findOrg.mockResolvedValueOnce(null)
    await expect(isCurrentOrganizationBrandingLogo({ em, tenantId, organizationId, attachmentId })).resolves.toBe(false)
  })
})
