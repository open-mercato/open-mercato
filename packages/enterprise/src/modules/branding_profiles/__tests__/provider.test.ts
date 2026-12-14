import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { currentDatabaseExecutionContext, runWithDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { createBrandingProfileProvider } from '../lib/provider'
import { BrandingLogoAsset, BrandingProfile } from '../data/entities'
import { deriveBrandStyle } from '../lib/palette'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/db/runtime', () => ({
  currentDatabaseExecutionContext: jest.fn(),
  runWithDatabaseExecutionContext: jest.fn((_context, callback: () => unknown) => callback()),
}))

const mockFindOne = jest.mocked(findOneWithDecryption)
const mockFind = jest.mocked(findWithDecryption)

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const LIGHT_ASSET_ID = '22222222-2222-4222-8222-222222222222'
const DARK_ASSET_ID = '33333333-3333-4333-8333-333333333333'

describe('branding_profiles/lib/provider', () => {
  const em = {} as any
  const provider = createBrandingProfileProvider({ em })

  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(currentDatabaseExecutionContext).mockReturnValue(undefined)
  })

  it('resolves public branding without initializing the implicit page identity', async () => {
    mockFindOne.mockResolvedValueOnce(null)
    await provider.resolve({ tenantId: TENANT_ID, organizationId: null, surface: 'backend', host: null })
    expect(runWithDatabaseExecutionContext).toHaveBeenCalledWith(
      { kind: 'identity', tenantId: null, source: 'identity', operation: 'public-tenant-branding' },
      expect.any(Function),
    )
  })

  it('keeps an active tenant scope when resolving branding', async () => {
    jest.mocked(currentDatabaseExecutionContext).mockReturnValue({
      kind: 'tenant', tenantId: TENANT_ID, source: 'page',
    })
    mockFindOne.mockResolvedValueOnce(null)
    await provider.resolve({ tenantId: TENANT_ID, organizationId: null, surface: 'backend', host: null })
    expect(runWithDatabaseExecutionContext).not.toHaveBeenCalled()
    expect(mockFindOne).toHaveBeenCalledTimes(1)
  })

  it('returns null when tenant is inactive/missing or profile is missing', async () => {
    mockFindOne.mockResolvedValueOnce(null)
    expect(await provider.resolve({ tenantId: TENANT_ID, organizationId: null, surface: 'backend', host: null })).toBeNull()

    mockFindOne.mockResolvedValueOnce({ id: TENANT_ID }).mockResolvedValueOnce(null)
    expect(await provider.resolve({ tenantId: TENANT_ID, organizationId: null, surface: 'backend', host: null })).toBeNull()
  })

  it('respects applyToLogin and applyToPortal surface toggles', async () => {
    const profile: Partial<BrandingProfile> = {
      id: 'p1',
      tenantId: TENANT_ID,
      productName: 'Acme',
      applyToLogin: false,
      applyToPortal: true,
      isActive: true,
      logoLightAssetId: null,
      logoDarkAssetId: null,
      style: null,
    }

    mockFindOne.mockResolvedValueOnce({ id: TENANT_ID }).mockResolvedValueOnce(profile)
    expect(await provider.resolve({ tenantId: TENANT_ID, organizationId: null, surface: 'auth', host: null })).toBeNull()

    mockFindOne.mockResolvedValueOnce({ id: TENANT_ID }).mockResolvedValueOnce(profile)
    expect(await provider.resolve({ tenantId: TENANT_ID, organizationId: null, surface: 'portal', host: null })).toEqual({
      productName: 'Acme',
    })

    const portalOff = { ...profile, applyToLogin: true, applyToPortal: false }
    mockFindOne.mockResolvedValueOnce({ id: TENANT_ID }).mockResolvedValueOnce(portalOff)
    expect(await provider.resolve({ tenantId: TENANT_ID, organizationId: null, surface: 'portal', host: null })).toBeNull()
  })

  it('maps light/dark asset sha256 into same-origin URLs without reading contentBase64 blobs', async () => {
    const derived = deriveBrandStyle({ primaryColor: '#0C71C6', accentColor: '#7C3AED' })
    const profile: Partial<BrandingProfile> = {
      id: 'p1',
      tenantId: TENANT_ID,
      productName: 'Acme Commerce',
      applyToLogin: true,
      applyToPortal: true,
      isActive: true,
      logoLightAssetId: LIGHT_ASSET_ID,
      logoDarkAssetId: DARK_ASSET_ID,
      style: derived.style,
    }

    mockFindOne.mockResolvedValueOnce({ id: TENANT_ID }).mockResolvedValueOnce(profile)
    mockFind.mockResolvedValueOnce([
      { id: LIGHT_ASSET_ID, sha256: '1234567890abcdef9999', width: 120, height: 40 },
      { id: DARK_ASSET_ID, sha256: 'fedcba09876543219999', width: 120, height: 40 },
    ] as Partial<BrandingLogoAsset>[])

    const branding = await provider.resolve({
      tenantId: TENANT_ID,
      organizationId: null,
      surface: 'backend',
      host: null,
    })

    // Confirm query requested ONLY lightweight metadata fields, never contentBase64
    expect(mockFind).toHaveBeenCalledWith(
      em,
      BrandingLogoAsset,
      { id: { $in: [LIGHT_ASSET_ID, DARK_ASSET_ID] }, tenantId: TENANT_ID },
      { fields: ['id', 'sha256', 'width', 'height'] },
      { tenantId: TENANT_ID },
    )

    expect(branding).toEqual({
      productName: 'Acme Commerce',
      logos: {
        light: {
          src: `/api/branding_profiles/logo/${TENANT_ID}/light?v=1234567890abcdef`,
          width: 120,
          height: 40,
        },
        dark: {
          src: `/api/branding_profiles/logo/${TENANT_ID}/dark?v=fedcba0987654321`,
          width: 120,
          height: 40,
        },
      },
      style: derived.style,
    })
  })
})
