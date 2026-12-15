import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Reviewed safe scalar leaf paths inside `branding_profiles.style` (`BrandStyle`
 * in `@open-mercato/shared/lib/branding/brand-style`).
 *
 * Explicitly omits:
 * - `light.*` and `dark.*`: derived CSS custom-property maps whose keys start
 *   with `--` and contain hyphens (e.g. `--primary`, `--brand-violet-foreground`),
 *   which cannot be expressed as static dot-path identifiers in
 *   `allowNestedPaths`; the source colors remain exported via top-level
 *   `primary_color` and `accent_color`.
 * - `logo`: legacy inline data-URL slot (always `null` for `branding_profiles`,
 *   which persists tenant logo artwork in `branding_logo_assets`).
 * - any unexpected or unreviewed extra keys fail-closed.
 */
const BRANDING_STYLE_ALLOWED_PATHS = [
  'version',
  'actionShades.light',
  'actionShades.dark',
  'seeds.primary',
  'seeds.secondary',
  'seeds.tertiary',
] as const

/**
 * Data Exit declaration for the Enterprise `branding_profiles` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * exclusions, no `denyFields`, and no tenant-shared opt-in).
 *
 * Scoping & policy-exemption notes:
 * - Both `branding_profiles` and `branding_logo_assets` are strictly
 *   tenant-scoped (non-null `tenant_id`, no `organization_id`). Both tables
 *   export in tenant-scope runs and are policy-exempt as
 *   `tenant_only_in_organization_scope` in organization-scoped runs so
 *   tenant-wide branding configuration and logo assets never leak into a
 *   single organization's export.
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted across both entities as the scope root.
 * - `branding_profiles:branding_profile.style.{light.*,dark.*,logo}` and any
 *   nested keys outside `BRANDING_STYLE_ALLOWED_PATHS` (omitted fail-closed;
 *   CSS custom-property token maps use hyphenated `--*` keys incompatible with
 *   static `allowNestedPaths` identifiers, and exporting custom foreground
 *   token overrides requires a separate reviewed projection design).
 *
 * External files audit:
 * - `branding_profiles` owns no out-of-database files, attachments, or
 *   `StorageDriver` external object sources. Tenant logo artwork is validated
 *   (magic-byte-checked PNG/JPEG/WebP, max 256 KB) and stored directly in
 *   PostgreSQL in `branding_logo_assets.content_base64` (`text`), which is
 *   allowlisted alongside its `mime_type`, `sha256`, `byte_size`, `width`, and
 *   `height` metadata so tenant-scope GDPR returns include the tenant's logo
 *   assets cleanly with zero unresolved external sources.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'branding_profiles:branding_profile': {
        allowFields: [
          'id',
          'product_name',
          'primary_color',
          'accent_color',
          'logo_light_asset_id',
          'logo_dark_asset_id',
          'apply_to_login',
          'apply_to_portal',
          'is_active',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          style: [...BRANDING_STYLE_ALLOWED_PATHS],
        },
      },
      'branding_profiles:branding_logo_asset': {
        allowFields: [
          'id',
          'mime_type',
          'content_base64',
          'sha256',
          'byte_size',
          'width',
          'height',
          'created_at',
        ],
      },
    },
  },
}

export default dataExit
