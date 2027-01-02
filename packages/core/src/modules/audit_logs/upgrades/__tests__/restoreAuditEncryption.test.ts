import type { UpgradeActionContext } from '@open-mercato/shared/modules/upgrade-actions'
import { isEncryptionSettingsLocked } from '@open-mercato/shared/lib/encryption/mapSettings'
import encryptionMaps from '../../encryption'
import { upgradeActions } from '../../upgrades'
import action from '../0.12.0-restore-audit-encryption'

const tenantId = 'tenant-1'
const organizationId = 'organization-1'
const accessLogFields = encryptionMaps.find((map) => map.entityId === 'audit_logs:access_log')!.fields

function createContext(inactiveOrganizationIds: Record<string, Array<string | null>>) {
  const execute = jest.fn(async (sql: string, params: unknown[]) => {
    if (sql.startsWith('select "organization_id"')) {
      return (inactiveOrganizationIds[String(params[0])] ?? []).map((organization_id) => ({ organization_id }))
    }
    return [{ id: 'map-1' }]
  })
  const em = { execute, transactional: async (run: (trx: unknown) => Promise<unknown>) => run(em) }
  const invalidateMap = jest.fn(async () => undefined)
  const afterCommit: Array<() => void | Promise<void>> = []
  const context = {
    tenantId,
    organizationId,
    em,
    container: { resolve: () => ({ invalidateMap }) },
    deferAfterCommit: (callback: () => void | Promise<void>) => { afterCommit.push(callback) },
  } as unknown as UpgradeActionContext
  const writes = () => execute.mock.calls.filter(([sql]) => !sql.startsWith('select'))
  return { context, execute, writes, invalidateMap, afterCommit }
}

describe('restore audit encryption upgrade action', () => {
  it('is a tenant-wide action for entities whose encryption settings are locked', () => {
    expect(upgradeActions).toContain(action)
    expect(action.scope).toBe('tenant')
    expect(action.requiredModules).toEqual(['entities'])
    expect(encryptionMaps.every(({ entityId }) => isEncryptionSettingsLocked(entityId))).toBe(true)
  })

  it('reactivates the inactive maps of the tenant with every declared field', async () => {
    const { context, execute, writes, invalidateMap, afterCommit } = createContext({
      'audit_logs:access_log': [null, organizationId],
    })

    await action.run(context)

    const selects = execute.mock.calls.filter(([sql]) => sql.startsWith('select "organization_id"'))
    expect(selects.map(([, params]) => params)).toEqual(encryptionMaps.map(({ entityId }) => [entityId, tenantId]))
    for (const [sql] of selects) {
      expect(sql).toContain('"is_active" = false and "deleted_at" is null')
      expect(sql).toContain('for update')
    }
    const activations = writes().filter(([sql]) => sql.includes('"is_active" = true'))
    expect(activations.map(([, params]) => params)).toEqual([
      ['audit_logs:access_log', tenantId, null, JSON.stringify(accessLogFields)],
      [JSON.stringify(accessLogFields), 'audit_logs:access_log', tenantId, organizationId],
    ])
    expect(invalidateMap).not.toHaveBeenCalled()
    for (const callback of afterCommit) await callback()
    expect(invalidateMap).toHaveBeenCalledWith('audit_logs:access_log', tenantId, null)
    expect(invalidateMap).toHaveBeenCalledWith('audit_logs:access_log', tenantId, organizationId)
  })

  it('writes nothing when every map is active or retired', async () => {
    const { context, writes, afterCommit } = createContext({})

    await action.run(context)

    expect(writes()).toEqual([])
    expect(afterCommit).toEqual([])
  })
})
