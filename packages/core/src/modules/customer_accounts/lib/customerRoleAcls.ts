/**
 * Merging every enabled module's `setup.defaultCustomerRoleFeatures` into the
 * `CustomerRoleAcl` rows a tenant already has.
 *
 * The staff side of this has always had two entry points: tenant bootstrap, and
 * `mercato auth sync-role-acls` for tenants that already existed when a module
 * declared a new feature. The customer side only ever ran at bootstrap, so a
 * portal feature shipped after a tenant was created never reached the `Buyer` and
 * `Viewer` roles that tenant is actually using — the page was simply invisible to
 * every real customer until somebody granted it by hand. It lives here rather than
 * in `setup.ts` so both entry points can call the same merge.
 *
 * Additive and idempotent: a feature is only ever added, never removed, and a role
 * or ACL row that does not exist is skipped rather than created — seeding roles is
 * `seedDefaultRoles`' job. When `CustomerRole` is not registered in the
 * EntityManager (customer_accounts disabled) it is a no-op rather than a
 * "Metadata for entity CustomerRole not found" crash.
 */

import type { EntityManager } from '@mikro-orm/postgresql'
import type { Module } from '@open-mercato/shared/modules/registry'
import {
  CustomerRole,
  CustomerRoleAcl,
} from '@open-mercato/core/modules/customer_accounts/data/entities'
import { collectDefaultCustomerRoleFeatures } from './customerRoleAclSync'
export { collectDefaultCustomerRoleFeatures }
import { findCustomerRolesForGrant } from './customerRoleSlugs'
import { isRegisteredModuleEntity } from './moduleEntityRegistration'

export type CustomerRoleAclSyncResult = {
  /** Role slugs whose ACL row gained at least one feature. */
  updatedRoleSlugs: string[]
  /** Features added, across every role, deduplicated — what to report to an operator. */
  addedFeatures: string[]
}

export async function ensureDefaultCustomerRoleAcls(
  em: EntityManager,
  tenantId: string,
  modules: Module[],
  options: { precomputedFeaturesByRole?: Record<string, string[]> } = {},
): Promise<CustomerRoleAclSyncResult> {
  const featuresByRole = options.precomputedFeaturesByRole ?? collectDefaultCustomerRoleFeatures(modules)
  const result: CustomerRoleAclSyncResult = { updatedRoleSlugs: [], addedFeatures: [] }
  const roleSlugs = Object.keys(featuresByRole)
  if (!roleSlugs.length) return result
  if (!isRegisteredModuleEntity(em, CustomerRole, 'customer_accounts.CustomerRole')) return result

  const added = new Set<string>()
  for (const roleSlug of roleSlugs) {
    for (const role of await findCustomerRolesForGrant(em, tenantId, roleSlug)) {
      const acl = await em.findOne(CustomerRoleAcl, { role: role.id, tenantId })
      if (!acl) continue

      const currentFeatures = Array.isArray(acl.featuresJson) ? acl.featuresJson : []
      const merged = Array.from(new Set([...currentFeatures, ...featuresByRole[roleSlug]]))
      const changed =
        merged.length !== currentFeatures.length ||
        merged.some((value, index) => value !== currentFeatures[index])
      if (!changed) continue

      const known = new Set(currentFeatures)
      acl.featuresJson = merged
      em.persist(acl)
      result.updatedRoleSlugs.push(role.slug)
      for (const feature of merged) {
        if (!known.has(feature)) added.add(feature)
      }
    }
  }
  result.addedFeatures = Array.from(added)
  if (result.updatedRoleSlugs.length > 0) {
    await em.flush()
  }
  return result
}

export type CustomerRoleProvisioningState = {
  count: number
  latestUpdatedAt: Date | null
}

/**
 * Row count and latest `updated_at` of `customer_roles`, across all tenants. The
 * staff role ACL sync stores this next to its fingerprint so that customer roles
 * provisioned after the last full sync are not skipped by `--if-changed`.
 */
export async function readCustomerRoleProvisioningState(em: EntityManager): Promise<CustomerRoleProvisioningState> {
  if (!isRegisteredModuleEntity(em, CustomerRole, 'customer_accounts.CustomerRole')) {
    return { count: 0, latestUpdatedAt: null }
  }
  const count = await em.count(CustomerRole, {})
  const latest = await em.findOne(
    CustomerRole,
    { updatedAt: { $ne: null } },
    { orderBy: { updatedAt: 'desc' }, fields: ['id', 'updatedAt'] },
  )
  return { count, latestUpdatedAt: latest?.updatedAt ?? null }
}
