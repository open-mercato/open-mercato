import { Migration } from '@mikro-orm/migrations';

export const provisionMissingOrganizationRolesSql = `
with defaults(slug, name, description, is_default, customer_assignable, is_portal_admin, features) as (
  values
    ('portal_admin', 'Portal Admin', 'Full portal administration access', false, false, true,
      '["portal.*"]'::jsonb),
    ('buyer', 'Buyer', 'Standard buyer access with ordering capabilities', true, true, false,
      '["portal.account.manage","portal.orders.view","portal.orders.create","portal.quotes.view","portal.quotes.request","portal.invoices.view","portal.catalog.view"]'::jsonb),
    ('viewer', 'Viewer', 'Read-only portal access', false, true, false,
      '["portal.account.manage","portal.orders.view","portal.invoices.view","portal.catalog.view"]'::jsonb)
), inserted as (
  insert into customer_roles (
    tenant_id, organization_id, slug, name, description, is_default,
    is_system, customer_assignable, created_at, updated_at
  )
  select org.tenant_id, org.id, defaults.slug || ':' || org.id, defaults.name, defaults.description,
    defaults.is_default and not exists (
      select 1 from customer_roles current_default
      where current_default.tenant_id = org.tenant_id
        and current_default.organization_id = org.id
        and current_default.is_default and current_default.deleted_at is null
    ), true, defaults.customer_assignable, now(), now()
  from organizations org
  cross join defaults
  where org.deleted_at is null
    and not exists (
      select 1 from customer_roles existing
      where existing.tenant_id = org.tenant_id and existing.organization_id = org.id
        and existing.slug in (defaults.slug, defaults.slug || ':' || org.id)
    )
  on conflict (tenant_id, slug) do nothing
  returning id, tenant_id, organization_id, slug
)
insert into customer_role_acls (role_id, tenant_id, features_json, is_portal_admin, created_at)
select role.id, role.tenant_id, defaults.features, defaults.is_portal_admin, now()
from inserted role
join defaults on role.slug = defaults.slug || ':' || role.organization_id;
`;

export class Migration20261207120000_customer_accounts extends Migration {
  override name = 'Migration20261207120000';

  override up(): void {
    this.addSql(`do $$
begin
  if to_regclass('organizations') is not null then
    ${provisionMissingOrganizationRolesSql}
  end if;
end
$$;`);
  }

  override down(): void {
    // Forward-only. Roles and their grants can have been edited since provisioning.
  }
}
