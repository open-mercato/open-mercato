import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Reviewed safe scalar leaf paths inside `ecommerce_stores.settings`, matching
 * the strict write-side schemas in `data/validators.ts`:
 * - `branding.*`: asset URLs and theme styling tokens (`ecommerceStoreBrandingSchema`)
 * - `contact.{email,phone,address}`: scalar store contact details
 *   (`ecommerceStoreContactSchema`)
 * - `display.{priceDisplayModeDefault,enableSearch}`: storefront display flags
 *   (`ecommerceStoreDisplaySchema`)
 * - `seo.{siteName,defaultMetaDescription,googleSiteVerification,robotsTxt}`:
 *   public storefront SEO metadata (`ecommerceStoreSeoSchema`;
 *   `googleSiteVerification` is a public HTML `<meta>` ownership tag served on
 *   the storefront context endpoint, not a credential or secret)
 *
 * `settings.contact.social` is a dynamic `Record<string, string>` map keyed by
 * arbitrary user-chosen network codes (`/^[a-z0-9_-]{1,32}$/`, including
 * hyphenated keys that cannot be represented as static dot-path identifiers in
 * `allowNestedPaths`). It is omitted fail-closed under the static leaf-path
 * projection contract along with any unreviewed nested keys.
 */
const ECOMMERCE_STORE_SETTINGS_ALLOWED_PATHS = [
  'branding.logoUrl',
  'branding.faviconUrl',
  'branding.primaryColor',
  'branding.primaryForeground',
  'branding.accentColor',
  'branding.accentForeground',
  'branding.backgroundColor',
  'branding.foregroundColor',
  'branding.borderRadius',
  'branding.fontFamilyBase',
  'branding.fontFamilyHeading',
  'contact.email',
  'contact.phone',
  'contact.address',
  'display.priceDisplayModeDefault',
  'display.enableSearch',
  'seo.siteName',
  'seo.defaultMetaDescription',
  'seo.googleSiteVerification',
  'seo.robotsTxt',
] as const

/**
 * Reviewed UUID-array leaf paths inside
 * `ecommerce_store_channel_bindings.assortment_scope`.
 *
 * Matches the strict write-side schema `ecommerceAssortmentScopeSchema` in
 * `data/validators.ts` and mirrors `customer_groups:customer_group_terms.assortment_scope`.
 * Any unreviewed keys or recursive `allOf` branches are omitted fail-closed by
 * the GDPR return row projector.
 */
const ECOMMERCE_ASSORTMENT_SCOPE_ALLOWED_PATHS = [
  'categoryIds',
  'tagIds',
  'excludeProductIds',
  'excludeCategoryIds',
  'excludeTagIds',
] as const

/**
 * Data Exit declaration for the `@open-mercato/ecommerce` (`ecommerce`) module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * exclusions, no `denyFields` because none of the 3 owned tables carry
 * credential/secret/token/hash columns, and no tenant-shared opt-in).
 *
 * Scoping notes:
 * - All 3 owned tables (`ecommerce_stores`, `ecommerce_store_domain_bindings`,
 *   `ecommerce_store_channel_bindings`) carry non-null `tenant_id` and non-null
 *   `organization_id` for strict tenant+organization isolation.
 * - `ecommerce_stores.supported_locales` is a JSONB primitive string array
 *   (`string[]` of validated BCP-47 locale codes) and is allowlisted as a
 *   primitive array; any malformed object entries are rejected fail-closed by
 *   `projectGdprReturnRow`.
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted across all 3 entities as the scope root.
 * - `ecommerce:ecommerce_store.settings.contact.social.*`: dynamic user-keyed
 *   social-network URL map (`Record<string, string>` with arbitrary keys
 *   including hyphens) omitted fail-closed under the static leaf-path
 *   projection contract; exporting dynamic maps requires a separate reviewed
 *   dynamic-map projection design.
 * - Any unreviewed nested keys inside `ecommerce:ecommerce_store.settings` or
 *   `ecommerce:ecommerce_store_channel_bindings.assortment_scope` (including
 *   recursive `allOf` branches).
 *
 * External files audit:
 * - `ecommerce` reads `attachments` / `attachment_partitions` solely to serve
 *   public product-gallery imagery owned by `catalog` / `attachments`; those
 *   stored files are owned and enumerated in-scope by the `attachments`
 *   module's `attachments.files` external object source.
 * - `ecommerce_stores.settings.branding.{logoUrl,faviconUrl}` store asset URLs
 *   (external HTTP(S) URLs or root-relative paths), not module-owned
 *   storage-driver objects.
 * - `ecommerce` owns no out-of-database files, attachments, or external object
 *   sources.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'ecommerce:ecommerce_store': {
        allowFields: [
          'id',
          'organization_id',
          'code',
          'name',
          'slug',
          'status',
          'default_locale',
          'supported_locales',
          'default_currency_code',
          'is_primary',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          settings: [...ECOMMERCE_STORE_SETTINGS_ALLOWED_PATHS],
        },
      },
      'ecommerce:ecommerce_store_domain_binding': {
        allowFields: [
          'id',
          'organization_id',
          'store_id',
          'domain_mapping_id',
          'path_prefix',
          'is_primary',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'ecommerce:ecommerce_store_channel_binding': {
        allowFields: [
          'id',
          'organization_id',
          'store_id',
          'sales_channel_id',
          'price_kind_id',
          'price_sort_fallback',
          'is_default',
          'require_authentication',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          assortment_scope: [...ECOMMERCE_ASSORTMENT_SCOPE_ALLOWED_PATHS],
        },
      },
    },
  },
}

export default dataExit
