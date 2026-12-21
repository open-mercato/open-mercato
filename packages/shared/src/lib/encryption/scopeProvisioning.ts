import type { EntityManager } from '@mikro-orm/postgresql'

const provisioningModule = 'kms-scope-provisioning'
const bindingName = 'deployment-binding-v1'

export async function readScopeProvisioningBinding(em: EntityManager): Promise<string | undefined> {
  const [schema] = await em.getConnection().execute<{ available: boolean }[]>(
    "select to_regclass('module_configs') is not null as available",
  )
  if (!schema?.available) return undefined
  const rows = await em.getConnection().execute<{ value_json: unknown }[]>(
    'select value_json from module_configs where module_id = ? and name = ? and tenant_id is null',
    [provisioningModule, bindingName],
  )
  if (rows.length === 0) return undefined
  const identity = rows[0]?.value_json
  if (typeof identity !== 'string' || identity.length === 0) {
    throw new Error('[internal] The KMS scope provisioning binding is malformed.')
  }
  return identity
}

export async function pinFreshScopeProvisioningBinding(em: EntityManager, identity: string): Promise<void> {
  await em.getConnection().execute(
    `insert into module_configs (module_id, name, value_json, created_at, updated_at)
     select ?, ?, ?::json, now(), now()
     where not exists (select 1 from tenants)
     on conflict (module_id, name) where tenant_id is null do nothing`,
    [provisioningModule, bindingName, JSON.stringify(identity)],
  )
  await assertScopeProvisioningBinding(em, identity)
}

export async function assertScopeProvisioningBinding(em: EntityManager, identity: string): Promise<void> {
  if (await readScopeProvisioningBinding(em) !== identity) {
    throw new Error('[internal] Scope provisioning requires the deployment’s pinned KMS configuration.')
  }
}

export async function claimFirstSystemScopeIssuance(em: EntityManager, keyId: string): Promise<boolean> {
  const rows = await em.getConnection().execute<{ id: string }[]>(
    `insert into module_configs (module_id, name, value_json, created_at, updated_at)
     values (?, ?, 'true'::json, now(), now())
     on conflict (module_id, name) where tenant_id is null do nothing returning id`,
    [provisioningModule, keyId],
  )
  return rows.length === 1
}
