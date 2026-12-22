import type { EntityManager } from '@mikro-orm/postgresql'

export const CATALOG_VARIANTS_TABLE_SQL = `create table catalog_product_variants (
  id uuid primary key,
  organization_id uuid not null,
  tenant_id uuid not null,
  product_id uuid not null,
  is_active boolean not null default true,
  deleted_at timestamptz null
)`

export async function seedCatalogVariant(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  productId: string,
  variantId: string,
): Promise<void> {
  await em.execute(
    'insert into catalog_product_variants (id, organization_id, tenant_id, product_id) values (?, ?, ?, ?)',
    [variantId, scope.organizationId, scope.tenantId, productId],
  )
}

export async function softDeleteCatalogVariant(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  variantId: string,
): Promise<void> {
  await em.execute(
    'update catalog_product_variants set deleted_at = now() where id = ? and organization_id = ? and tenant_id = ?',
    [variantId, scope.organizationId, scope.tenantId],
  )
}
