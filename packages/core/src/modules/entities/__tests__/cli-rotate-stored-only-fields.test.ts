/** @jest-environment node */
import { EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { decryptWithAesGcm, encryptWithAesGcm, isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import type { RotationProtectionService } from '@open-mercato/shared/lib/encryption/rotationProtection'
import { registerCliModules } from '@open-mercato/shared/modules/registry'

const tenantId = 'a0000000-0000-4000-8000-000000000001'
const organizationId = 'b0000000-0000-4000-8000-000000000001'
const entityId = 'audit_logs:action_log'
const previousKey = Buffer.alloc(32, 1).toString('base64')
const targetKey = Buffer.alloc(32, 2).toString('base64')
const storedFields = [{ field: 'command_id' }, { field: 'action_type' }]
const execute = jest.fn()

const kmsWith = (key: string) => ({
  isHealthy: () => true,
  getTenantDek: async (id: string) => ({ tenantId: id, key, fetchedAt: 0 }),
  createTenantDek: async () => null,
})
const mockProtection: RotationProtectionService = {
  protect: async (_context, operation) => operation({ kms: kmsWith(targetKey), previousKms: kmsWith(previousKey) }),
}
const textColumn = (name: string, column: string) => ({ name, fieldNames: [column], columnTypes: ['text'], type: 'text' })
const mockEntityManager = {
  execute: (...args: unknown[]) => execute(...args),
  getConnection: () => ({ execute }),
  getMetadata: () => ({
    getAll: () => [{
      className: 'ActionLog',
      name: 'ActionLog',
      tableName: 'action_logs',
      primaryKeys: ['id'],
      properties: {
        commandId: textColumn('commandId', 'command_id'),
        actionType: textColumn('actionType', 'action_type'),
      },
    }],
  }),
  find: async (entity: unknown) => entity === EncryptionMap
    ? [{ id: 'stored-map', entityId, tenantId, organizationId, fieldsJson: storedFields, isActive: true, deletedAt: null }]
    : [],
}

jest.mock('../lib/rotate-unmapped-stores', () => ({ rotateUnmappedStores: jest.fn(async () => 0) }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => (name === 'rotationProtectionService' ? mockProtection : mockEntityManager),
  }),
}))

const originalEnv = process.env

beforeEach(() => {
  process.env = { ...originalEnv, TENANT_DATA_ENCRYPTION: 'true' }
  registerEntityIds({ audit_logs: { action_log: entityId } })
  registerCliModules([{ id: 'audit_logs', defaultEncryptionMaps: [{ entityId, fields: [{ field: 'command_id' }] }] }])
})
afterEach(() => { process.env = originalEnv })

async function rotateRow(row: Record<string, unknown>): Promise<Record<string, unknown>> {
  const written: Record<string, unknown> = {}
  execute.mockImplementation(async (sql: string, parameters: unknown[] = []) => {
    if (sql.startsWith('UPDATE')) {
      const columns = [...sql.slice(0, sql.indexOf('WHERE')).matchAll(/"(\w+)" = /g)].map((match) => match[1]!)
      columns.forEach((column, index) => { written[column] = parameters[index] })
      return [{ id: 'row-1' }]
    }
    if (sql.includes('count(')) return [{ verified: '1' }]
    if (sql.includes('AS maintenance_rows')) return [{ id: 'row-1', ...row }]
    if (sql.includes('fields_json') && !sql.includes('candidate')) {
      return [{ entity_id: entityId, tenant_id: tenantId, organization_id: organizationId, fields_json: storedFields }]
    }
    return []
  })
  const cli = (await import('../cli')).default
  await cli.find((entry) => entry.command === 'rotate-encryption-key')!.run(['--tenant', tenantId, '--org', organizationId])
  return written
}

describe('rotating a field that only the stored map of a locked entity lists', () => {
  it('keeps its value encrypted, under the new key', async () => {
    const written = await rotateRow({
      command_id: encryptWithAesGcm('sales.orders.update', previousKey).value,
      action_type: encryptWithAesGcm('{"exact":1.0000000000000000001}', previousKey).value,
    })

    expect(decryptWithAesGcm(String(written.command_id), targetKey)).toBe('sales.orders.update')
    expect(isEncryptedPayloadShape(written.action_type)).toBe(true)
    expect(decryptWithAesGcm(String(written.action_type), targetKey)).toBe('{"exact":1.0000000000000000001}')
  })

  it('leaves a value that was never encrypted as it is', async () => {
    const written = await rotateRow({ command_id: encryptWithAesGcm('sales.orders.update', previousKey).value, action_type: 'edit' })

    expect(Object.keys(written)).toEqual(['command_id'])
  })

  it('leaves a value that already opens under the new key as it is', async () => {
    const written = await rotateRow({
      command_id: encryptWithAesGcm('sales.orders.update', previousKey).value,
      action_type: encryptWithAesGcm('edit', targetKey).value,
    })

    expect(Object.keys(written)).toEqual(['command_id'])
  })
})
