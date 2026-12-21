import type { EntityManager } from '@mikro-orm/postgresql'
import { currentDatabaseExecutionContext, runWithDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type {
  TenantBranding,
  TenantBrandingProvider,
  TenantBrandingResolveInput,
} from '@open-mercato/shared/lib/branding/tenantBranding'
import { BrandingLogoAsset, BrandingProfile } from '../data/entities'
import { resolveStoredBrandStyle } from './palette'
import { buildBrandingLogoUrl } from './logo'

export const BRANDING_PROFILES_PROVIDER_ID = 'branding_profiles'

export function createBrandingProfileProvider({ em }: { em: EntityManager }): TenantBrandingProvider {
  async function resolveBranding(input: TenantBrandingResolveInput): Promise<TenantBranding | null> {
    const tenantId = input.tenantId
    if (!tenantId) return null

    // Inactive or soft-deleted tenants resolve null on every surface.
    const tenant = await findOneWithDecryption(
      em,
      Tenant,
      { id: tenantId, deletedAt: null, isActive: true },
      { fields: ['id'] },
      { tenantId },
    )
    if (!tenant) return null

    const profile = await findOneWithDecryption(
      em,
      BrandingProfile,
      { tenantId, deletedAt: null, isActive: true },
      {},
      { tenantId },
    )
    if (!profile) return null

    if (input.surface === 'auth' && !profile.applyToLogin) return null
    if (input.surface === 'portal' && !profile.applyToPortal) return null

    const assetIds = [profile.logoLightAssetId, profile.logoDarkAssetId].filter(
      (id): id is string => typeof id === 'string' && id.length > 0,
    )

    const assetsById = new Map<string, Pick<BrandingLogoAsset, 'id' | 'sha256' | 'width' | 'height'>>()
    if (assetIds.length > 0) {
      const assets = await findWithDecryption(
        em,
        BrandingLogoAsset,
        { id: { $in: assetIds }, tenantId },
        { fields: ['id', 'sha256', 'width', 'height'] },
        { tenantId },
      )
      for (const asset of assets) {
        assetsById.set(String(asset.id), asset)
      }
    }

    const branding: TenantBranding = {}

    if (profile.productName && profile.productName.trim().length > 0) {
      branding.productName = profile.productName.trim()
    }

    const lightAsset = profile.logoLightAssetId ? assetsById.get(profile.logoLightAssetId) : undefined
    const darkAsset = profile.logoDarkAssetId ? assetsById.get(profile.logoDarkAssetId) : undefined
    const primaryLogoAsset = lightAsset ?? darkAsset
    if (primaryLogoAsset) {
      const primaryVariant: 'light' | 'dark' = lightAsset ? 'light' : 'dark'
      branding.logos = {
        light: {
          src: buildBrandingLogoUrl(tenantId, primaryVariant, primaryLogoAsset.sha256),
          ...(primaryLogoAsset.width ? { width: primaryLogoAsset.width } : {}),
          ...(primaryLogoAsset.height ? { height: primaryLogoAsset.height } : {}),
        },
        ...(darkAsset
          ? {
              dark: {
                src: buildBrandingLogoUrl(tenantId, 'dark', darkAsset.sha256),
                ...(darkAsset.width ? { width: darkAsset.width } : {}),
                ...(darkAsset.height ? { height: darkAsset.height } : {}),
              },
            }
          : {}),
      }
    }

    const style = resolveStoredBrandStyle(profile)
    if (style) branding.style = style

    if (!branding.productName && !branding.logos && !branding.style) {
      return null
    }
    return branding
  }

  return {
    id: BRANDING_PROFILES_PROVIDER_ID,
    varyByHost: false,
    varyByOrganization: false,
    resolve(input) {
      if (currentDatabaseExecutionContext()) return resolveBranding(input)
      return runWithDatabaseExecutionContext(
        { kind: 'identity', tenantId: null, source: 'identity', operation: 'public-tenant-branding' },
        () => resolveBranding(input),
      )
    },
  }
}
