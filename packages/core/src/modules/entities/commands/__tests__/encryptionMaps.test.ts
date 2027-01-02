/** @jest-environment node */
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands'
import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import { defaultEncryptionMaps as auditLogMaps } from '@open-mercato/core/modules/audit_logs/encryption'
import { ENCRYPTION_MAP_UPSERT_COMMAND_ID, type UpsertEncryptionMapCommandInput } from '../encryptionMaps'

const TENANT_ID = 'tenant-1'
const ORGANIZATION_ID = 'org-1'
const SAVED = { id: 'map-1', updatedAt: new Date('2026-01-02T00:00:00.000Z') }

type StoredMap = { tenantId: string | null; organizationId: string | null; fields: Array<{ field: string; hashField?: string | null }>; isActive?: boolean }

const mockUpsert = jest.fn(async (..._args: unknown[]) => SAVED)

jest.mock('../../lib/encryption-maps', () => ({
  ...jest.requireActual('../../lib/encryption-maps'),
  upsertCanonicalEncryptionMap: (...args: unknown[]) => mockUpsert(...args),
}))

function makeContext(stored: StoredMap[] = [], overrides: Partial<CommandRuntimeContext> = {}) {
  const find = jest.fn(async (where: { tenantId: string | null; organizationId: string | null }) => stored
    .filter((map) => map.tenantId === where.tenantId && map.organizationId === where.organizationId)
    .map((map, index) => ({
      id: `stored-${index}`,
      entityId: 'people:person',
      fieldsJson: map.fields,
      isActive: map.isActive ?? true,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    })))
  const em = { getRepository: () => ({ find }) }
  const ctx = {
    container: { resolve: (name: string) => (name === 'em' ? em : null) },
    auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORGANIZATION_ID },
    organizationScope: { tenantId: TENANT_ID, selectedId: ORGANIZATION_ID, allowedIds: [ORGANIZATION_ID], filterIds: [ORGANIZATION_ID] },
    selectedOrganizationId: ORGANIZATION_ID,
    organizationIds: [ORGANIZATION_ID],
    ...overrides,
  } as unknown as CommandRuntimeContext
  return { ctx, em }
}

function makeInput(overrides: Partial<UpsertEncryptionMapCommandInput> = {}): UpsertEncryptionMapCommandInput {
  return {
    entityId: 'people:person',
    tenantId: TENANT_ID,
    organizationId: ORGANIZATION_ID,
    fields: [{ field: 'email', hashField: 'email_hash' }],
    isActive: true,
    expectedUpdatedAt: null,
    ...overrides,
  }
}

const command = commandRegistry.get<UpsertEncryptionMapCommandInput, typeof SAVED>(ENCRYPTION_MAP_UPSERT_COMMAND_ID)!

beforeAll(() => {
  registerModules([
    { id: 'people', defaultEncryptionMaps: [{ entityId: 'people:person', fields: [{ field: 'email', hashField: 'email_hash' }, { field: 'phone' }] }] },
    { id: 'audit_logs', defaultEncryptionMaps: auditLogMaps },
  ])
})

afterAll(() => registerModules([]))

beforeEach(() => mockUpsert.mockClear())

describe('entities.encryption_maps.upsert', () => {
  it('saves declared rules', async () => {
    const { ctx, em } = makeContext()
    await expect(command.execute(makeInput(), ctx)).resolves.toEqual(SAVED)
    expect(mockUpsert).toHaveBeenCalledWith(em, makeInput())
  })

  it.each(auditLogMaps.map((map) => map.entityId))('refuses %s even with its declared rules', async (entityId) => {
    const fields = auditLogMaps.find((map) => map.entityId === entityId)!.fields
    await expect(command.execute(makeInput({ entityId, fields }), makeContext().ctx))
      .rejects.toMatchObject({ status: 400, body: { code: 'encryption_settings_locked' } })
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  describe('hash columns', () => {
    const legacyRule = { field: 'phone', hashField: 'phone_digest' }

    it.each([
      ['a column of another field', { field: 'phone', hashField: 'email_hash' }],
      ['an undeclared column', { field: 'email', hashField: 'id' }],
    ])('refuses %s', async (_label, rule) => {
      await expect(command.execute(makeInput({ fields: [rule] }), makeContext().ctx))
        .rejects.toMatchObject({ status: 400, body: { code: 'encryption_hash_field_not_allowed', fields: [rule.field] } })
      expect(mockUpsert).not.toHaveBeenCalled()
    })

    it('refuses any hash column for an entity without a declared map', async () => {
      await expect(command.execute(makeInput({ entityId: 'user:vendors' }), makeContext().ctx))
        .rejects.toMatchObject({ body: { code: 'encryption_hash_field_not_allowed' } })
      await expect(command.execute(makeInput({ entityId: 'user:vendors', fields: [{ field: 'email' }] }), makeContext().ctx))
        .resolves.toEqual(SAVED)
    })

    it.each([
      ['the organization', { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID }],
      ['the tenant', { tenantId: TENANT_ID, organizationId: null }],
      ['the instance', { tenantId: null, organizationId: null }],
    ])('keeps an unchanged rule that %s already applies', async (_label, scope) => {
      const { ctx } = makeContext([{ ...scope, fields: [legacyRule] }])
      await expect(command.execute(makeInput({ fields: [legacyRule, { field: 'email' }] }), ctx)).resolves.toEqual(SAVED)
    })

    it.each([
      ['moved to another field', { field: 'email', hashField: 'phone_digest' }, true],
      ['pointed at another column', { field: 'phone', hashField: 'id' }, true],
      ['switched back on', legacyRule, false],
    ])('refuses a stored rule that is %s', async (_label, rule, storedActive) => {
      const { ctx } = makeContext([{ tenantId: TENANT_ID, organizationId: ORGANIZATION_ID, fields: [legacyRule], isActive: storedActive }])
      await expect(command.execute(makeInput({ fields: [rule] }), ctx))
        .rejects.toMatchObject({ body: { code: 'encryption_hash_field_not_allowed' } })
    })

    it('uses only the closest stored map', async () => {
      const { ctx } = makeContext([
        { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID, fields: [{ field: 'email' }] },
        { tenantId: TENANT_ID, organizationId: null, fields: [legacyRule] },
      ])
      await expect(command.execute(makeInput({ fields: [legacyRule] }), ctx))
        .rejects.toMatchObject({ body: { code: 'encryption_hash_field_not_allowed' } })
    })
  })

  describe('scope', () => {
    it('refuses another tenant and an organization outside the caller scope', async () => {
      await expect(command.execute(makeInput({ tenantId: 'tenant-2' }), makeContext().ctx)).rejects.toMatchObject({ status: 404 })
      await expect(command.execute(makeInput({ organizationId: 'org-2' }), makeContext().ctx)).rejects.toMatchObject({ status: 403 })
      expect(mockUpsert).not.toHaveBeenCalled()
    })

    it('lets only an unrestricted caller write the tenant-wide map', async () => {
      await expect(command.execute(makeInput({ organizationId: null }), makeContext().ctx)).rejects.toMatchObject({ status: 403 })
      const { ctx } = makeContext([], {
        organizationScope: { tenantId: TENANT_ID, selectedId: null, allowedIds: null, filterIds: null },
      })
      await expect(command.execute(makeInput({ organizationId: null }), ctx)).resolves.toEqual(SAVED)
    })
  })

  describe('action log', () => {
    it('records the entity, the field lists and the active flag before and after', async () => {
      const { ctx } = makeContext([{ tenantId: TENANT_ID, organizationId: ORGANIZATION_ID, fields: [{ field: 'phone' }], isActive: true }])
      const input = makeInput({ isActive: false })
      const prepared = await command.prepare!(input, ctx)
      const after = await command.captureAfter!(input, SAVED, ctx)
      const log = await command.buildLog!({ input, result: SAVED, ctx, snapshots: { before: prepared?.before, after } })

      expect(log).toMatchObject({
        resourceKind: 'entities.encryption_map',
        resourceId: SAVED.id,
        tenantId: TENANT_ID,
        organizationId: ORGANIZATION_ID,
        snapshotBefore: { entityId: 'people:person', fields: [{ field: 'phone', hashField: null }], isActive: true },
        snapshotAfter: { entityId: 'people:person', fields: [{ field: 'email', hashField: 'email_hash' }], isActive: false },
      })
    })

    it('commits with the change and cannot be undone', () => {
      expect(command.atomicWrite).toBe(true)
      expect(command.isUndoable).toBe(false)
      expect(command.undo).toBeUndefined()
      expect(command.redo).toBeUndefined()
    })
  })
})
