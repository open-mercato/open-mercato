import { OptionalProps } from '@mikro-orm/core'
import { Entity, Index, PrimaryKey, Property } from '@mikro-orm/decorators/legacy'
import type { BrandStyle } from '@open-mercato/shared/lib/branding/brand-style'

export type BrandingLogoMimeType = 'image/png' | 'image/jpeg' | 'image/webp'

@Entity({ tableName: 'branding_profiles' })
@Index({
  name: 'branding_profiles_tenant_active_unique',
  expression:
    'create unique index "branding_profiles_tenant_active_unique" on "branding_profiles" ("tenant_id") where deleted_at is null',
})
export class BrandingProfile {
  [OptionalProps]?:
    | 'productName'
    | 'primaryColor'
    | 'accentColor'
    | 'style'
    | 'logoLightAssetId'
    | 'logoDarkAssetId'
    | 'applyToLogin'
    | 'applyToPortal'
    | 'isActive'
    | 'createdAt'
    | 'updatedAt'
    | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'product_name', type: 'text', nullable: true })
  productName: string | null = null

  @Property({ name: 'primary_color', type: 'text', nullable: true })
  primaryColor: string | null = null

  @Property({ name: 'accent_color', type: 'text', nullable: true })
  accentColor: string | null = null

  @Property({ name: 'style', type: 'jsonb', nullable: true })
  style: BrandStyle | null = null

  @Property({ name: 'logo_light_asset_id', type: 'uuid', nullable: true })
  logoLightAssetId: string | null = null

  @Property({ name: 'logo_dark_asset_id', type: 'uuid', nullable: true })
  logoDarkAssetId: string | null = null

  @Property({ name: 'apply_to_login', type: 'boolean', default: true })
  applyToLogin: boolean = true

  @Property({ name: 'apply_to_portal', type: 'boolean', default: true })
  applyToPortal: boolean = true

  @Property({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean = true

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt: Date | null = null
}

@Entity({ tableName: 'branding_logo_assets' })
@Index({ name: 'branding_logo_assets_tenant_idx', properties: ['tenantId'] })
@Index({ name: 'branding_logo_assets_tenant_created_idx', properties: ['tenantId', 'createdAt'] })
export class BrandingLogoAsset {
  [OptionalProps]?: 'width' | 'height' | 'createdAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'mime_type', type: 'text' })
  mimeType!: BrandingLogoMimeType

  @Property({ name: 'content_base64', type: 'text' })
  contentBase64!: string

  @Property({ name: 'sha256', type: 'text' })
  sha256!: string

  @Property({ name: 'byte_size', type: 'integer' })
  byteSize!: number

  @Property({ name: 'width', type: 'integer', nullable: true })
  width: number | null = null

  @Property({ name: 'height', type: 'integer', nullable: true })
  height: number | null = null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}
