/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/core'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { decryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { CustomFieldDef, CustomFieldValue } from '../../data/entities'
import { setRecordCustomFields, setRecordCustomFieldsBatch } from '../helpers'
import { withRequireWriteDek } from '@open-mercato/shared/lib/testing/encryptionServiceDouble'

const reportErrorMock = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: reportErrorMock }),
}))

afterEach(() => {
  reportErrorMock.mockClear()
})

type StoredDefinition = Record<string, unknown>

// Mirrors PostgreSQL comparison semantics for the operators the definition
// lookup uses. The point of the org-NULL regression tests below is that
// `IN (?, NULL)` never matches a NULL column, so a stub that ignores the where
// clause (or treats `$in` as JS `includes`) would pass against the bug.
function matchesWhere(definition: StoredDefinition, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === '$and') return (condition as Record<string, unknown>[]).every((sub) => matchesWhere(definition, sub))
    if (key === '$or') return (condition as Record<string, unknown>[]).some((sub) => matchesWhere(definition, sub))
    const columnValue = definition[key] ?? null
    if (condition && typeof condition === 'object' && '$in' in (condition as Record<string, unknown>)) {
      const candidates = (condition as { $in: unknown[] }).$in
      if (columnValue === null) return false
      return candidates.some((candidate) => candidate !== null && candidate === columnValue)
    }
    return columnValue === (condition ?? null)
  })
}

function createScopedEm(definitions: StoredDefinition[], encryptionService?: TenantDataEncryptionService) {
  const persist = jest.fn()
  const create = jest.fn((entity: unknown, data: Record<string, unknown>) => ({ ...data, entity }))
  const find = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
    if (entity !== CustomFieldDef) return []
    return definitions.filter((definition) => matchesWhere(definition, where))
  })
  const em = {
    find,
    findOne: jest.fn(async () => null),
    create,
    persist,
    flush: jest.fn(async () => undefined),
  } as unknown as EntityManager
  return { em, find, create, persist, encryptionService }
}

const TEST_DEK = Buffer.alloc(32, 7).toString('base64')

function createEnabledEncryptionService(): TenantDataEncryptionService {
  return withRequireWriteDek({
    isEnabled: () => true,
    getWriteDek: async () => ({ key: TEST_DEK }),
    getCurrentReadDek: async () => ({ key: TEST_DEK }), getReadDeks: async () => [{ key: TEST_DEK }],
    createDek: async () => ({ key: TEST_DEK }),
  }) as unknown as TenantDataEncryptionService
}

describe('setRecordCustomFields', () => {
  describe('empty multi-value writes', () => {
    const scope = { entityId: 'example:todo', recordId: 'record-1', organizationId: 'org-1', tenantId: 'tenant-1' }

    function createValueStore(encrypted = false) {
      const definitions = [
        { key: 'labels', kind: 'text', configJson: { multi: true, encrypted } },
        { key: 'protected', kind: 'text', configJson: { encrypted } },
        { key: 'assignee', kind: 'select', configJson: { multi: true } },
        { key: 'counts', kind: 'integer', configJson: { multi: true, encrypted } },
        { key: 'flags', kind: 'boolean', configJson: { multi: true, encrypted } },
        { key: 'priority', kind: 'integer', configJson: {} },
        { key: 'blocked', kind: 'boolean', configJson: {} },
        { key: 'description', kind: 'text', configJson: {} },
      ].map((definition) => ({ ...scope, ...definition, isActive: true, deletedAt: null }))
      const rows: Array<Record<string, unknown>> = []
      const emMock = {
        find: jest.fn(async (entity: unknown, where: Record<string, unknown>) =>
          (entity === CustomFieldDef ? definitions : rows).filter((row) => matchesWhere(row, where))),
        nativeDelete: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
          const removed = rows.filter((row) => matchesWhere(row, where))
          for (const row of removed) rows.splice(rows.indexOf(row), 1)
          return removed.length
        }),
        create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data, id: `value-${rows.length}` })),
        persist: jest.fn((created: Array<Record<string, unknown>>) => rows.push(...created)),
        flush: jest.fn(async () => undefined),
        begin: jest.fn(async () => undefined),
        commit: jest.fn(async () => undefined),
        rollback: jest.fn(async () => undefined),
        isInTransaction: jest.fn(() => false),
      }
      return { rows, emMock, em: emMock as unknown as EntityManager }
    }

    it('rolls back a multi-value replacement when the encrypted field has no usable key', async () => {
      const previousEncryptionToggle = process.env.TENANT_DATA_ENCRYPTION
      process.env.TENANT_DATA_ENCRYPTION = 'yes'
      try {
        const { em, emMock } = createValueStore(true)
        const encryptionService = withRequireWriteDek({
          isEnabled: () => true,
          getWriteDek: async () => null,
          getCurrentReadDek: async () => null,
          getReadDeks: async () => [],
          createDek: async () => null,
        }) as unknown as TenantDataEncryptionService
        const onChanged = jest.fn()

        await expect(setRecordCustomFields(em, {
          ...scope,
          encryptionService,
          values: { labels: ['replacement'] },
          onChanged,
        })).rejects.toMatchObject({ status: 503, body: { code: 'ENCRYPTION_UNAVAILABLE' } })

        expect(emMock.begin).toHaveBeenCalledTimes(1)
        expect(emMock.nativeDelete).toHaveBeenCalledTimes(1)
        expect(emMock.rollback).toHaveBeenCalledTimes(1)
        expect(emMock.persist).not.toHaveBeenCalled()
        expect(emMock.flush).not.toHaveBeenCalled()
        expect(emMock.commit).not.toHaveBeenCalled()
        expect(onChanged).not.toHaveBeenCalled()
      } finally {
        if (previousEncryptionToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
        else process.env.TENANT_DATA_ENCRYPTION = previousEncryptionToggle
      }
    })

    it('stores the replacement as is under the plaintext policy when the encrypted field has no key', async () => {
      const previousEncryptionToggle = process.env.TENANT_DATA_ENCRYPTION
      const previousPolicy = process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
      process.env.TENANT_DATA_ENCRYPTION = 'yes'
      process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
      try {
        const { em, emMock, rows } = createValueStore(true)
        const encryptionService = withRequireWriteDek({
          isEnabled: () => true,
          getWriteDek: async () => null,
          getCurrentReadDek: async () => null,
          getReadDeks: async () => [],
          createDek: async () => null,
        }) as unknown as TenantDataEncryptionService

        await setRecordCustomFields(em, { ...scope, encryptionService, values: { labels: ['replacement'] } })

        expect(emMock.commit).toHaveBeenCalledTimes(1)
        expect(rows.map((row) => row.valueText)).toEqual(['replacement'])
      } finally {
        if (previousEncryptionToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
        else process.env.TENANT_DATA_ENCRYPTION = previousEncryptionToggle
        if (previousPolicy === undefined) delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
        else process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = previousPolicy
      }
    })

    it('rejects scalar reconciliation when the existing encrypted value cannot obtain its key', async () => {
      const { rows, em, emMock } = createValueStore(true)
      rows.push({ ...scope, id: 'existing', fieldKey: 'protected', valueText: 'existing value' })
      const before = structuredClone(rows)
      const cause = new Error('[internal] test key provider failure')
      const encryptionService = withRequireWriteDek({
        isEnabled: () => true,
        getWriteDek: async () => { throw cause },
        getCurrentReadDek: async () => { throw cause },
        getReadDeks: async () => { throw cause },
      }) as unknown as TenantDataEncryptionService

      await expect(setRecordCustomFields(em, {
        ...scope,
        encryptionService,
        values: { protected: ['existing value', 'extra legacy row'] },
      })).rejects.toMatchObject({ status: 503, body: { code: 'ENCRYPTION_UNAVAILABLE' }, cause })

      expect(rows).toEqual(before)
      expect(emMock.rollback).toHaveBeenCalledTimes(1)
      expect(emMock.nativeDelete).not.toHaveBeenCalled()
      expect(emMock.commit).not.toHaveBeenCalled()
    })

    it.each([{ values: [] }, { values: [null, null] }])(
      'clears an encrypted scalar during a key outage with $values',
      async ({ values }) => {
        const { rows, em, emMock } = createValueStore(true)
        rows.push({ ...scope, id: 'existing', fieldKey: 'protected', valueText: 'existing value' })
        const getDek = jest.fn(async () => { throw new Error('[internal] test key provider failure') })
        const encryptionService = withRequireWriteDek({ isEnabled: () => true, getWriteDek: getDek, getCurrentReadDek: getDek, getReadDeks: getDek }) as unknown as TenantDataEncryptionService

        await setRecordCustomFields(em, { ...scope, encryptionService, values: { protected: values } })

        expect(rows).toHaveLength(1)
        expect(rows[0]?.valueText).toBeNull()
        expect(getDek).not.toHaveBeenCalled()
        expect(emMock.commit).toHaveBeenCalledTimes(1)
      },
    )

    it('keeps empty fields absent and all other values intact when an unrelated edit echoes nulls', async () => {
      const { rows, em, emMock } = createValueStore()
      await setRecordCustomFields(em, { ...scope, values: { priority: 3, blocked: false, description: 'Keep me' } })
      const before = structuredClone(rows)
      const onChanged = jest.fn()

      await setRecordCustomFields(em, {
        ...scope,
        values: { labels: null, assignee: null, priority: 3, blocked: false },
        onChanged,
      })

      expect(rows).toEqual(before)
      expect(rows.filter((row) => row.fieldKey === 'labels' || row.fieldKey === 'assignee')).toEqual([])
      expect(onChanged).toHaveBeenCalledTimes(1)
      expect(onChanged).toHaveBeenCalledWith(scope)
      expect(emMock.commit).toHaveBeenCalledTimes(2)
      expect(emMock.rollback).not.toHaveBeenCalled()
    })

    it('reports a failing onChanged callback through telemetry instead of swallowing it, and still resolves', async () => {
      const { em } = createValueStore()
      const callbackError = new Error('[internal] indexing unavailable')
      const onChanged = jest.fn(async () => { throw callbackError })

      await expect(setRecordCustomFields(em, { ...scope, values: { priority: 1 }, onChanged })).resolves.toBeUndefined()

      expect(reportErrorMock).toHaveBeenCalledWith(callbackError, expect.objectContaining({
        module: 'entities',
        code: 'entities.custom_field_on_changed_failed',
        attributes: expect.objectContaining({ entityId: scope.entityId, recordId: scope.recordId }),
      }))
    })

    it('reports a failing rollback through telemetry while still surfacing the original error', async () => {
      const { em, emMock } = createValueStore()
      const rollbackError = new Error('[internal] rollback unavailable')
      emMock.rollback.mockRejectedValueOnce(rollbackError)
      const writeError = new Error('[internal] write failed')
      emMock.flush.mockRejectedValueOnce(writeError)

      await expect(setRecordCustomFields(em, { ...scope, values: { priority: 1 } })).rejects.toBe(writeError)

      expect(reportErrorMock).toHaveBeenCalledWith(rollbackError, expect.objectContaining({
        module: 'entities',
        code: 'entities.custom_field_write_rollback_failed',
        attributes: expect.objectContaining({ entityId: scope.entityId, recordId: scope.recordId }),
      }))
    })

    it('still resolves when both the onChanged callback and the telemetry reporter itself throw', async () => {
      const { em } = createValueStore()
      const callbackError = new Error('[internal] indexing unavailable')
      const onChanged = jest.fn(async () => { throw callbackError })
      reportErrorMock.mockImplementationOnce(() => { throw new Error('[internal] telemetry runtime unavailable') })

      await expect(setRecordCustomFields(em, { ...scope, values: { priority: 1 }, onChanged }))
        .resolves.toBeUndefined()

      expect(onChanged).toHaveBeenCalledTimes(1)
      expect(reportErrorMock).toHaveBeenCalledWith(callbackError, expect.objectContaining({
        code: 'entities.custom_field_on_changed_failed',
      }))
    })

    it('still surfaces the original write error when both the rollback and the telemetry reporter throw', async () => {
      const { em, emMock } = createValueStore()
      const rollbackError = new Error('[internal] rollback unavailable')
      emMock.rollback.mockRejectedValueOnce(rollbackError)
      const writeError = new Error('[internal] write failed')
      emMock.flush.mockRejectedValueOnce(writeError)
      reportErrorMock.mockImplementationOnce(() => { throw new Error('[internal] telemetry runtime unavailable') })

      await expect(setRecordCustomFields(em, { ...scope, values: { priority: 1 } })).rejects.toBe(writeError)

      expect(reportErrorMock).toHaveBeenCalledWith(rollbackError, expect.objectContaining({
        code: 'entities.custom_field_write_rollback_failed',
      }))
    })

    it.each([
      { empty: null },
      { empty: [] },
      { empty: [null] },
      { empty: [undefined, null] },
    ])('clears a populated multi-value field with $empty without empty rows', async ({ empty }) => {
      const { rows, em } = createValueStore()
      await setRecordCustomFields(em, { ...scope, values: { labels: ['frontend', 'backend'], assignee: ['alice'] } })
      const assignee = structuredClone(rows.filter((row) => row.fieldKey === 'assignee'))

      await setRecordCustomFields(em, { ...scope, values: { labels: empty } })

      expect(rows).toEqual(assignee)
    })

    it('skips undefined writes and preserves false, zero, empty strings and populated selections', async () => {
      const { rows, em } = createValueStore()
      await setRecordCustomFields(em, {
        ...scope,
        values: { labels: [null, '', 'frontend', undefined], counts: [0, null, 2], flags: [false, null, true] },
      })
      const before = structuredClone(rows)
      await setRecordCustomFields(em, { ...scope, values: { labels: undefined } })

      expect(rows).toEqual(before)
      expect(rows.filter((row) => row.fieldKey === 'labels').map((row) => row.valueText)).toEqual(['', 'frontend'])
      expect(rows.filter((row) => row.fieldKey === 'counts').map((row) => row.valueInt)).toEqual([0, 2])
      expect(rows.filter((row) => row.fieldKey === 'flags').map((row) => row.valueBool)).toEqual([false, true])
    })

    it('retains scalar null clearing', async () => {
      const { rows, em } = createValueStore()
      await setRecordCustomFields(em, { ...scope, values: { description: 'Clear me' } })
      await setRecordCustomFields(em, { ...scope, values: { description: null } })

      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ fieldKey: 'description', valueText: null })
    })

    it('retains tenant and pinned organization boundaries during empty replacement', async () => {
      const { rows, em } = createValueStore()
      const otherTenant = { ...scope, tenantId: 'tenant-2' }
      const otherOrganization = { ...scope, organizationId: 'org-2' }
      for (const target of [scope, otherTenant, otherOrganization]) {
        await setRecordCustomFields(em, { ...target, pinOrganizationId: true, values: { labels: ['keep'] } })
      }
      const others = structuredClone(rows.filter((row) => row.tenantId !== scope.tenantId || row.organizationId !== scope.organizationId))

      await setRecordCustomFields(em, { ...scope, pinOrganizationId: true, values: { labels: null } })

      expect(rows).toEqual(others)
      expect(rows).toHaveLength(2)
    })

    it('encrypts present values and clears encrypted multi-value fields without creating null ciphertext rows', async () => {
      const { rows, em } = createValueStore(true)
      const encryptionService = createEnabledEncryptionService()
      await setRecordCustomFields(em, {
        ...scope, encryptionService,
        values: { labels: [null, 'private'], counts: [null, 0], flags: [false, undefined] },
      })

      expect(rows).toHaveLength(3)
      expect(rows.map((row) => decryptWithAesGcm(String(row.valueText), TEST_DEK))).toEqual(['private', '0', 'false'])
      await setRecordCustomFields(em, {
        ...scope, encryptionService, values: { labels: null, counts: [], flags: [null] },
      })
      expect(rows).toEqual([])
    })
  })

  it('persists dynamic keys for trusted command writes (whitelist is enforced upstream)', async () => {
    const definition = {
      key: 'priority',
      kind: 'integer',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      updatedAt: new Date('2026-03-31T00:00:00.000Z'),
      configJson: {},
    }
    const persist = jest.fn()
    const create = jest.fn((entity: unknown, data: Record<string, unknown>) => ({ ...data, entity }))
    const em = {
      find: jest.fn(async (entity: unknown) => (entity === CustomFieldDef ? [definition] : [])),
      create,
      persist,
      flush: jest.fn(async () => undefined),
    } as unknown as EntityManager

    // First-party flows (CRM dialog, todo adapters, example sync) intentionally
    // persist undeclared/internal keys; the EAV mass-assignment guard lives at the
    // untrusted `/api/entities/records` boundary, not here.
    await setRecordCustomFields(em, {
      entityId: 'example:todo',
      recordId: 'record-1',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      values: { priority: 3, callPhoneNumber: '+15555550100' },
    })

    expect(create).toHaveBeenCalledTimes(2)
    expect(create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ fieldKey: 'priority' }),
    )
    expect(create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ fieldKey: 'callPhoneNumber' }),
    )
    expect(persist).toHaveBeenCalledTimes(1)
  })

  it('stores phone custom fields in the value_text column (#62)', async () => {
    const definition = {
      key: 'work_phone',
      kind: 'phone',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      updatedAt: new Date('2026-07-13T00:00:00.000Z'),
      configJson: {},
    }
    const persist = jest.fn()
    const create = jest.fn((entity: unknown, data: Record<string, unknown>) => ({ ...data, entity }))
    const em = {
      find: jest.fn(async (entity: unknown) => (entity === CustomFieldDef ? [definition] : [])),
      create,
      persist,
      flush: jest.fn(async () => undefined),
    } as unknown as EntityManager

    await setRecordCustomFields(em, {
      entityId: 'auth:user',
      recordId: 'user-1',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      values: { work_phone: '+1 212 555 1234' },
    })

    const persisted = (persist.mock.calls[0]?.[0] ?? []) as Array<Record<string, unknown>>
    const row = persisted.find((entry) => entry.fieldKey === 'work_phone')
    expect(row?.valueText).toBe('+1 212 555 1234')
    // Discriminating: a wrong column mapping would leave valueText null.
    expect(row?.valueInt ?? null).toBeNull()
    expect(row?.valueMultiline ?? null).toBeNull()
  })

  it('still enforces the per-record key cap as the unbounded-injection backstop', async () => {
    const persist = jest.fn()
    const create = jest.fn((entity: unknown, data: Record<string, unknown>) => ({ ...data, entity }))
    const em = {
      find: jest.fn(async () => []),
      create,
      persist,
      flush: jest.fn(async () => undefined),
    } as unknown as EntityManager

    const values: Record<string, number> = {}
    for (let index = 0; index < 200; index++) values[`field_${index}`] = index

    await expect(
      setRecordCustomFields(em, {
        entityId: 'example:todo',
        recordId: 'record-1',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        values,
      }),
    ).rejects.toThrow()
    expect(persist).not.toHaveBeenCalled()
  })

  it('replaces multi-value custom fields without deleting the replacement rows', async () => {
    const definition = {
      key: 'segments',
      kind: 'select',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      updatedAt: new Date('2026-06-05T00:00:00.000Z'),
      configJson: { multi: true },
    }
    const persist = jest.fn()
    const remove = jest.fn()
    const nativeDelete = jest.fn(async () => 2)
    const create = jest.fn((entity: unknown, data: Record<string, unknown>) => ({ ...data, entity }))
    const emMock = {
      find: jest.fn(async (entity: unknown) => {
        if (entity === CustomFieldDef) return [definition]
        if (entity === CustomFieldValue) return []
        return []
      }),
      create,
      remove,
      nativeDelete,
      persist,
      flush: jest.fn(async () => undefined),
      begin: jest.fn(async () => undefined),
      commit: jest.fn(async () => undefined),
      rollback: jest.fn(async () => undefined),
      isInTransaction: jest.fn(() => false),
    }
    const em = emMock as unknown as EntityManager

    await setRecordCustomFields(em, {
      entityId: 'customers:customer_deal',
      recordId: 'deal-1',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      values: { segments: ['gamma', 'delta'] },
    })

    expect(remove).not.toHaveBeenCalled()
    expect(nativeDelete).toHaveBeenCalledTimes(1)
    // Organization-free on purpose (#5970): the replacement must also clear rows written
    // under an organization the record has since left. The tenant boundary stays — the
    // filter reaches the caller's tenant and the instance-global NULL tenant, nothing else.
    expect(nativeDelete).toHaveBeenCalledWith(CustomFieldValue, {
      entityId: 'customers:customer_deal',
      recordId: 'deal-1',
      fieldKey: 'segments',
      $or: [{ tenantId: 'tenant-1' }, { tenantId: null }],
    })
    expect(persist).toHaveBeenCalledTimes(1)
    expect(persist).toHaveBeenCalledWith([
      expect.objectContaining({ fieldKey: 'segments', valueText: 'gamma' }),
      expect.objectContaining({ fieldKey: 'segments', valueText: 'delta' }),
    ])
    expect(nativeDelete.mock.invocationCallOrder[0]).toBeLessThan(create.mock.invocationCallOrder[0])
    expect(emMock.flush).toHaveBeenCalledTimes(1)
    expect(emMock.begin).toHaveBeenCalledTimes(1)
    expect(emMock.commit).toHaveBeenCalledTimes(1)
    expect(emMock.rollback).not.toHaveBeenCalled()
  })

  describe('logical-key reconciliation (#5970)', () => {
    const definition = {
      key: 'priority',
      kind: 'integer',
      organizationId: null,
      tenantId: 'tenant-1',
      updatedAt: new Date('2026-09-01T00:00:00.000Z'),
      configJson: {},
    }

    const makeEm = (rows: Array<Partial<CustomFieldValue>>, def: Record<string, unknown> = definition) => {
      // The batched value read groups rows by `fieldKey`, so pin the key on fixtures whose
      // earlier per-key lookup did not need it. Mutating in place keeps the tests' identity
      // assertions (they read `current.valueInt` afterwards) meaningful.
      for (const row of rows) {
        if ((row as Record<string, unknown>).fieldKey === undefined) {
          (row as Record<string, unknown>).fieldKey = String(def.key)
        }
      }
      const nativeDelete = jest.fn(async () => rows.length)
      const create = jest.fn((entity: unknown, data: Record<string, unknown>) => ({ ...data, entity }))
      const persist = jest.fn()
      const find = jest.fn(async (entity: unknown) => (entity === CustomFieldDef ? [def] : rows))
      const emMock = {
        find,
        create,
        persist,
        nativeDelete,
        flush: jest.fn(async () => undefined),
      }
      return { emMock, em: emMock as unknown as EntityManager, find, nativeDelete, create, persist }
    }

    it('deletes the row left behind by the record\'s previous organization instead of adding a second one', async () => {
      const staleRow = { id: 'value-org-a', organizationId: 'org-a', tenantId: 'tenant-1', valueInt: 3 }
      const { em, nativeDelete, create, persist } = makeEm([staleRow])

      await setRecordCustomFields(em, {
        entityId: 'example:todo',
        recordId: 'record-1',
        organizationId: 'org-b',
        tenantId: 'tenant-1',
        values: { priority: 7 },
      })

      // Without the fix the org-a row is invisible to the scoped lookup and survives next to
      // the org-b row, so (entity_id, record_id, field_key) resolves to two live values.
      expect(nativeDelete).toHaveBeenCalledWith(CustomFieldValue, { id: { $in: ['value-org-a'] } })
      expect(create).toHaveBeenCalledTimes(1)
      expect(persist).toHaveBeenCalledWith([
        expect.objectContaining({ fieldKey: 'priority', organizationId: 'org-b', valueInt: 7 }),
      ])
      expect(nativeDelete.mock.invocationCallOrder[0]).toBeLessThan(create.mock.invocationCallOrder[0])
    })

    it('removes a stale NULL-scoped row that a SQL inequality predicate would have spared', async () => {
      const staleRow = { id: 'value-unscoped', organizationId: null, tenantId: null, valueInt: 1 }
      const { em, nativeDelete } = makeEm([staleRow])

      await setRecordCustomFields(em, {
        entityId: 'example:todo',
        recordId: 'record-1',
        organizationId: 'org-b',
        tenantId: 'tenant-1',
        values: { priority: 7 },
      })

      expect(nativeDelete).toHaveBeenCalledWith(CustomFieldValue, { id: { $in: ['value-unscoped'] } })
    })

    it('updates the row already in the current scope and collapses same-scope duplicates', async () => {
      const current = { id: 'value-current', organizationId: 'org-b', tenantId: 'tenant-1', valueInt: 3 }
      const duplicate = { id: 'value-duplicate', organizationId: 'org-b', tenantId: 'tenant-1', valueInt: 4 }
      const { em, nativeDelete, create, persist } = makeEm([current, duplicate])

      await setRecordCustomFields(em, {
        entityId: 'example:todo',
        recordId: 'record-1',
        organizationId: 'org-b',
        tenantId: 'tenant-1',
        values: { priority: 7 },
      })

      expect(current.valueInt).toBe(7)
      expect(create).not.toHaveBeenCalled()
      expect(persist).not.toHaveBeenCalled()
      expect(nativeDelete).toHaveBeenCalledWith(CustomFieldValue, { id: { $in: ['value-duplicate'] } })
    })

    it('never reaches past the tenant boundary when looking for stale rows', async () => {
      const { em, find } = makeEm([])

      await setRecordCustomFields(em, {
        entityId: 'example:todo',
        recordId: 'record-1',
        organizationId: 'org-b',
        tenantId: 'tenant-1',
        values: { priority: 7 },
      })

      // Organization is deliberately absent from the filter; tenant is not. Another
      // tenant's rows for a colliding (entityId, recordId) must stay invisible to this
      // write, because a cross-tenant delete is a worse failure than a duplicate row.
      expect(find).toHaveBeenCalledWith(CustomFieldValue, {
        entityId: 'example:todo',
        recordId: 'record-1',
        fieldKey: { $in: ['priority'] },
        $or: [{ tenantId: 'tenant-1' }, { tenantId: null }],
      })
    })

    it('never writes the new value onto a soft-deleted row', async () => {
      const tombstone = { id: 'value-tombstone', organizationId: 'org-b', tenantId: 'tenant-1', valueInt: 3, deletedAt: new Date('2026-09-01T00:00:00.000Z') }
      const live = { id: 'value-live', organizationId: 'org-b', tenantId: 'tenant-1', valueInt: 4 }
      const { em, nativeDelete, create } = makeEm([tombstone, live])

      await setRecordCustomFields(em, {
        entityId: 'example:todo',
        recordId: 'record-1',
        organizationId: 'org-b',
        tenantId: 'tenant-1',
        values: { priority: 7 },
      })

      // Picking the tombstone would leave deleted_at set on the surviving row, hiding the
      // field from loadCustomFieldValues while the live row it replaced is deleted as stale.
      expect(live.valueInt).toBe(7)
      expect(tombstone.valueInt).toBe(3)
      expect(create).not.toHaveBeenCalled()
      // The tombstone is still removed: the Query Engine's join does not filter deleted_at.
      expect(nativeDelete).toHaveBeenCalledWith(CustomFieldValue, { id: { $in: ['value-tombstone'] } })
    })

    it('collapses a multi-value field to one row when the caller writes a scalar', async () => {
      const multiDefinition = { ...definition, configJson: { multi: true } }
      const first = { id: 'value-a', organizationId: 'org-b', tenantId: 'tenant-1', valueInt: 1 }
      const second = { id: 'value-b', organizationId: 'org-b', tenantId: 'tenant-1', valueInt: 2 }
      const { em, nativeDelete } = makeEm([first, second], multiDefinition)

      await setRecordCustomFields(em, {
        entityId: 'example:todo',
        recordId: 'record-1',
        organizationId: 'org-b',
        tenantId: 'tenant-1',
        values: { priority: 7 },
      })

      // The branch is chosen by Array.isArray(raw), not by the definition's multi flag, so a
      // scalar payload is a set-to-one write. Deliberate: leaving the other selections alive
      // is what produced the ambiguous multi-row read this reconciliation removes.
      expect(first.valueInt).toBe(7)
      expect(nativeDelete).toHaveBeenCalledWith(CustomFieldValue, { id: { $in: ['value-b'] } })
    })

    describe('array echoed back for a single-value field (#6468)', () => {
      const textDefinition = { ...definition, key: 'note', kind: 'text' }

      it('heals the duplicates to one row, keeping the value the caller\'s scope already holds', async () => {
        const stale = { id: 'value-org-a', organizationId: 'org-a', tenantId: 'tenant-1', valueText: 'A-stale' }
        const current = { id: 'value-org-b', organizationId: 'org-b', tenantId: 'tenant-1', valueText: 'B-ui' }
        const { em, find, nativeDelete, create, persist } = makeEm([stale, current], textDefinition)

        await setRecordCustomFields(em, {
          entityId: 'auth:user',
          recordId: 'user-1',
          organizationId: 'org-b',
          tenantId: 'tenant-1',
          values: { note: ['A-stale', 'B-ui'] },
        })

        // Without the fix the array took the multi-value branch: one key-wide delete, then
        // both values re-created under org-b — still two live rows for a single-value field.
        expect(nativeDelete).toHaveBeenCalledTimes(1)
        expect(nativeDelete).toHaveBeenCalledWith(CustomFieldValue, { id: { $in: ['value-org-a'] } })
        // The batched read must include the key: the branch it feeds is the one that heals.
        expect(find).toHaveBeenCalledWith(CustomFieldValue, expect.objectContaining({
          fieldKey: { $in: ['note'] },
        }))
        expect(current.valueText).toBe('B-ui')
        expect(create).not.toHaveBeenCalled()
        expect(persist).not.toHaveBeenCalled()
      })

      it('writes exactly one row when no duplicate lives in the caller\'s scope', async () => {
        const staleA = { id: 'value-org-a', organizationId: 'org-a', tenantId: 'tenant-1', valueText: 'first' }
        const staleC = { id: 'value-org-c', organizationId: 'org-c', tenantId: 'tenant-1', valueText: 'second' }
        const { em, nativeDelete, create, persist } = makeEm([staleA, staleC], textDefinition)

        await setRecordCustomFields(em, {
          entityId: 'auth:user',
          recordId: 'user-1',
          organizationId: 'org-b',
          tenantId: 'tenant-1',
          values: { note: ['first', 'second'] },
        })

        expect(nativeDelete).toHaveBeenCalledWith(CustomFieldValue, { id: { $in: ['value-org-a', 'value-org-c'] } })
        expect(create).toHaveBeenCalledTimes(1)
        expect(persist).toHaveBeenCalledWith([
          expect.objectContaining({ fieldKey: 'note', organizationId: 'org-b', valueText: 'second' }),
        ])
      })

      it('stores null for an empty array instead of leaving the field multi-valued', async () => {
        const current = { id: 'value-org-b', organizationId: 'org-b', tenantId: 'tenant-1', valueText: 'B-ui' }
        const { em } = makeEm([current], textDefinition)

        await setRecordCustomFields(em, {
          entityId: 'auth:user',
          recordId: 'user-1',
          organizationId: 'org-b',
          tenantId: 'tenant-1',
          values: { note: [] },
        })

        expect(current.valueText).toBeNull()
      })

      it('keeps replacing every row for a multi-value field', async () => {
        const multiDefinition = { ...textDefinition, configJson: { multi: true } }
        const { em, nativeDelete, persist } = makeEm([], multiDefinition)

        await setRecordCustomFields(em, {
          entityId: 'auth:user',
          recordId: 'user-1',
          organizationId: 'org-b',
          tenantId: 'tenant-1',
          values: { note: ['x', 'y'] },
        })

        expect(nativeDelete).toHaveBeenCalledWith(CustomFieldValue, {
          entityId: 'auth:user',
          recordId: 'user-1',
          fieldKey: 'note',
          $or: [{ tenantId: 'tenant-1' }, { tenantId: null }],
        })
        expect(persist).toHaveBeenCalledWith([
          expect.objectContaining({ valueText: 'x' }),
          expect.objectContaining({ valueText: 'y' }),
        ])
      })

      it('keeps the multi-value branch for an undeclared key, whose arity is unknown', async () => {
        const { em, persist } = makeEm([], textDefinition)

        await setRecordCustomFields(em, {
          entityId: 'auth:user',
          recordId: 'user-1',
          organizationId: 'org-b',
          tenantId: 'tenant-1',
          values: { tags: ['x', 'y'] },
        })

        expect(persist).toHaveBeenCalledWith([
          expect.objectContaining({ fieldKey: 'tags', valueText: 'x' }),
          expect.objectContaining({ fieldKey: 'tags', valueText: 'y' }),
        ])
      })
    })

    it('does not delete anything when the record has never left its scope', async () => {
      const current = { id: 'value-current', organizationId: 'org-b', tenantId: 'tenant-1', valueInt: 3 }
      const { em, nativeDelete } = makeEm([current])

      await setRecordCustomFields(em, {
        entityId: 'example:todo',
        recordId: 'record-1',
        organizationId: 'org-b',
        tenantId: 'tenant-1',
        values: { priority: 7 },
      })

      expect(nativeDelete).not.toHaveBeenCalled()
      expect(current.valueInt).toBe(7)
    })

    it('scopes the lookup by organizationId when pinOrganizationId is set, so a colliding recordId in another organization cannot be reached (#6034)', async () => {
      // custom_entities_storage upserts on (entity_type, entity_id, organization_id), so the
      // same recordId can be a live record in org-a and org-b at once — the recordId-is-globally-
      // unique invariant this reconciliation otherwise relies on does not hold for those writes.
      // pinOrganizationId adds organizationId back to the query, so org-a's row is never even
      // fetched by an org-b write, and cannot be picked up as "left behind" and deleted.
      const { em, find } = makeEm([])

      await setRecordCustomFields(em, {
        entityId: 'example:todo',
        recordId: 'record-1',
        organizationId: 'org-b',
        tenantId: 'tenant-1',
        values: { priority: 7 },
        pinOrganizationId: true,
      })

      expect(find).toHaveBeenCalledWith(CustomFieldValue, {
        entityId: 'example:todo',
        recordId: 'record-1',
        fieldKey: { $in: ['priority'] },
        organizationId: 'org-b',
        $or: [{ tenantId: 'tenant-1' }, { tenantId: null }],
      })
    })

    it('leaves organizationId out of the lookup by default, matching another organization\'s row for the same recordId (#5970)', async () => {
      const { em, find } = makeEm([])

      await setRecordCustomFields(em, {
        entityId: 'example:todo',
        recordId: 'record-1',
        organizationId: 'org-b',
        tenantId: 'tenant-1',
        values: { priority: 7 },
      })

      const [, where] = find.mock.calls.find(([entity]) => entity === CustomFieldValue) ?? []
      expect(where).not.toHaveProperty('organizationId')
    })
  })

  describe('batched existing-value read (#6147)', () => {
    const scope = { entityId: 'example:todo', recordId: 'record-1', organizationId: 'org-b', tenantId: 'tenant-1' }

    const define = (key: string, configJson: Record<string, unknown> = {}) => ({
      key,
      kind: 'text',
      organizationId: null,
      tenantId: 'tenant-1',
      updatedAt: new Date('2026-09-01T00:00:00.000Z'),
      configJson,
    })

    const makeEm = (definitions: Array<Record<string, unknown>>, rows: Array<Record<string, unknown>>) => {
      const nativeDelete = jest.fn(async () => 0)
      const create = jest.fn((entity: unknown, data: Record<string, unknown>) => ({ ...data, entity }))
      const persist = jest.fn()
      const find = jest.fn(async (entity: unknown) => (entity === CustomFieldDef ? definitions : rows))
      const emMock = {
        find,
        findOne: jest.fn(async () => null),
        create,
        persist,
        nativeDelete,
        flush: jest.fn(async () => undefined),
        begin: jest.fn(async () => undefined),
        commit: jest.fn(async () => undefined),
        rollback: jest.fn(async () => undefined),
        isInTransaction: jest.fn(() => false),
      }
      return { em: emMock as unknown as EntityManager, emMock, find, nativeDelete, create, persist }
    }

    const valueCalls = (find: jest.Mock) => find.mock.calls.filter(([entity]) => entity === CustomFieldValue)

    it('reads every scalar key in one query, not one query per key', async () => {
      const existing = { id: 'value-beta', fieldKey: 'beta', organizationId: 'org-b', tenantId: 'tenant-1', valueText: 'stale' }
      const { em, find, create, nativeDelete } = makeEm(
        [define('alpha'), define('beta'), define('gamma')],
        [existing],
      )

      await setRecordCustomFields(em, { ...scope, values: { alpha: 'a', beta: 'b', gamma: 'c' } })

      expect(valueCalls(find)).toHaveLength(1)
      expect(valueCalls(find)[0]?.[1]).toEqual({
        entityId: 'example:todo',
        recordId: 'record-1',
        fieldKey: { $in: ['alpha', 'beta', 'gamma'] },
        $or: [{ tenantId: 'tenant-1' }, { tenantId: null }],
      })
      // The prefetched row is UPDATED in place; only the two keys without one are created.
      expect(existing.valueText).toBe('b')
      expect(nativeDelete).not.toHaveBeenCalled()
      expect(create).toHaveBeenCalledTimes(2)
      expect(create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ fieldKey: 'alpha' }))
      expect(create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ fieldKey: 'gamma' }))
      // The batched read runs before anything is written, so it cannot observe half-applied work.
      expect(find.mock.invocationCallOrder[1]).toBeLessThan(create.mock.invocationCallOrder[0])
    })

    it('leaves a multi-value key out of the prefetch, whose rows the array branch replaces wholesale', async () => {
      const { em, find, nativeDelete } = makeEm(
        [define('note'), define('segments', { multi: true })],
        [],
      )

      await setRecordCustomFields(em, { ...scope, values: { note: 'hello', segments: ['gamma', 'delta'] } })

      expect(valueCalls(find)).toHaveLength(1)
      expect(valueCalls(find)[0]?.[1]).toMatchObject({ fieldKey: { $in: ['note'] } })
      expect(nativeDelete).toHaveBeenCalledTimes(1)
    })

    it('spends no value read when every key takes the array branch', async () => {
      const { em, find } = makeEm([define('segments', { multi: true })], [])

      await setRecordCustomFields(em, { ...scope, values: { segments: ['gamma'] } })

      expect(valueCalls(find)).toHaveLength(0)
    })

    it('reconciles each prefetched key from the same read: stale rows go, a missing key is created', async () => {
      const alphaStale = { id: 'alpha-stale', fieldKey: 'alpha', organizationId: 'org-a', tenantId: 'tenant-1', valueText: 'old' }
      const alphaCurrent = { id: 'alpha-current', fieldKey: 'alpha', organizationId: 'org-b', tenantId: 'tenant-1', valueText: 'ui' }
      const betaStale = { id: 'beta-stale', fieldKey: 'beta', organizationId: 'org-a', tenantId: 'tenant-1', valueText: 'old' }
      const { em, find, nativeDelete, create } = makeEm(
        [define('alpha'), define('beta')],
        [alphaStale, alphaCurrent, betaStale],
      )

      await setRecordCustomFields(em, { ...scope, values: { alpha: 'A', beta: 'B' } })

      expect(valueCalls(find)).toHaveLength(1)
      expect(alphaCurrent.valueText).toBe('A')
      expect(alphaStale.valueText).toBe('old')
      expect(nativeDelete).toHaveBeenCalledWith(CustomFieldValue, { id: { $in: ['alpha-stale'] } })
      expect(nativeDelete).toHaveBeenCalledWith(CustomFieldValue, { id: { $in: ['beta-stale'] } })
      expect(create).toHaveBeenCalledTimes(1)
      expect(create).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ fieldKey: 'beta', organizationId: 'org-b' }),
      )
    })
  })

  it('encrypts values for a tenant-wide definition that leaves organization_id null (#5919)', async () => {
    const definition = {
      key: 'ssn',
      kind: 'text',
      entityId: 'customers:person',
      isActive: true,
      deletedAt: null,
      organizationId: null,
      tenantId: 'tenant-1',
      updatedAt: new Date('2026-09-01T00:00:00.000Z'),
      configJson: { encrypted: true },
    }
    const { em, persist } = createScopedEm([definition])

    await setRecordCustomFields(em, {
      entityId: 'customers:person',
      recordId: 'person-1',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      values: { ssn: '123-45-6789' },
      encryptionService: createEnabledEncryptionService(),
    })

    const persisted = (persist.mock.calls[0]?.[0] ?? []) as Array<Record<string, unknown>>
    const row = persisted.find((entry) => entry.fieldKey === 'ssn')
    // Before the fix the definition lookup returned nothing, the `encrypted`
    // flag was never seen, and the raw value landed in value_text as plaintext.
    expect(row?.valueText).not.toBe('123-45-6789')
    expect(decryptWithAesGcm(String(row?.valueText), TEST_DEK)).toBe('123-45-6789')
  })

  it('honours the declared kind of a fully global definition (#5919)', async () => {
    const definition = {
      key: 'headcount',
      kind: 'integer',
      entityId: 'customers:company',
      isActive: true,
      deletedAt: null,
      organizationId: null,
      tenantId: null,
      updatedAt: new Date('2026-09-01T00:00:00.000Z'),
      configJson: {},
    }
    const { em, persist } = createScopedEm([definition])

    await setRecordCustomFields(em, {
      entityId: 'customers:company',
      recordId: 'company-1',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      values: { headcount: '42' },
    })

    const persisted = (persist.mock.calls[0]?.[0] ?? []) as Array<Record<string, unknown>>
    const row = persisted.find((entry) => entry.fieldKey === 'headcount')
    // Without the definition the write path falls back to the JS type of the
    // incoming value, so the string '42' would be stored in value_text.
    expect(row?.valueInt).toBe(42)
    expect(row?.valueText ?? null).toBeNull()
  })

  it('still prefers the org-scoped definition over the global one for the same key (#5919)', async () => {
    const shared = {
      key: 'tier',
      entityId: 'customers:person',
      isActive: true,
      deletedAt: null,
      updatedAt: new Date('2026-09-01T00:00:00.000Z'),
      configJson: {},
    }
    const { em, persist } = createScopedEm([
      { ...shared, kind: 'text', organizationId: null, tenantId: null },
      { ...shared, kind: 'integer', organizationId: 'org-1', tenantId: 'tenant-1' },
    ])

    await setRecordCustomFields(em, {
      entityId: 'customers:person',
      recordId: 'person-2',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      values: { tier: '3' },
    })

    const persisted = (persist.mock.calls[0]?.[0] ?? []) as Array<Record<string, unknown>>
    const row = persisted.find((entry) => entry.fieldKey === 'tier')
    expect(row?.valueInt).toBe(3)
    expect(row?.valueText ?? null).toBeNull()
  })

  it('never filters definition scope with a literal null inside $in (#5919)', async () => {
    const { em, find } = createScopedEm([])

    await setRecordCustomFields(em, {
      entityId: 'customers:person',
      recordId: 'person-3',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      values: { anything: 'x' },
    })

    const where = JSON.stringify(find.mock.calls[0]?.[1] ?? {})
    expect(where).not.toContain('"$in"')
    expect(find.mock.calls[0]?.[1]).toMatchObject({
      $and: [
        { $or: [{ organizationId: 'org-1' }, { organizationId: null }] },
        { $or: [{ tenantId: 'tenant-1' }, { tenantId: null }] },
      ],
    })
  })
})

describe('setRecordCustomFieldsBatch (#10904 review — N-child write cost)', () => {
  const scope = { entityId: 'sales:sales_shipment_item', organizationId: 'org-b', tenantId: 'tenant-1' }

  const define = (key: string, configJson: Record<string, unknown> = {}) => ({
    key,
    kind: 'text',
    organizationId: null,
    tenantId: 'tenant-1',
    updatedAt: new Date('2026-09-01T00:00:00.000Z'),
    configJson,
  })

  const makeEm = (definitions: Array<Record<string, unknown>>, rows: Array<Record<string, unknown>>) => {
    const nativeDelete = jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
      const removed = rows.filter((row) => matchesWhere(row, where))
      for (const row of removed) rows.splice(rows.indexOf(row), 1)
      return removed.length
    })
    const create = jest.fn((entity: unknown, data: Record<string, unknown>) => ({ ...data, entity }))
    const persist = jest.fn((created: Array<Record<string, unknown>>) => rows.push(...created))
    const findCalls: Array<{ entity: unknown; where: Record<string, unknown> }> = []
    const find = jest.fn(async (entity: unknown, where: Record<string, unknown> = {}) => {
      findCalls.push({ entity, where })
      if (entity === CustomFieldDef) return definitions
      return rows.filter((row) => matchesWhere(row, where))
    })
    const emMock = {
      find,
      findOne: jest.fn(async () => null),
      create,
      persist,
      nativeDelete,
      flush: jest.fn(async () => undefined),
      begin: jest.fn(async () => undefined),
      commit: jest.fn(async () => undefined),
      rollback: jest.fn(async () => undefined),
      isInTransaction: jest.fn(() => false),
    }
    return { em: emMock as unknown as EntityManager, emMock, find, findCalls, nativeDelete, create, persist, rows }
  }

  const defCalls = (findCalls: Array<{ entity: unknown; where: Record<string, unknown> }>) =>
    findCalls.filter((call) => call.entity === CustomFieldDef)
  const valueCalls = (findCalls: Array<{ entity: unknown; where: Record<string, unknown> }>) =>
    findCalls.filter((call) => call.entity === CustomFieldValue)

  it('loads definitions once and flushes once for N children, not once per child', async () => {
    const { em, emMock, findCalls } = makeEm([define('priority'), define('note')], [])

    await setRecordCustomFieldsBatch(em, {
      ...scope,
      items: [
        { recordId: 'item-1', values: { priority: 'high', note: 'first' } },
        { recordId: 'item-2', values: { priority: 'low', note: 'second' } },
        { recordId: 'item-3', values: { priority: 'medium', note: 'third' } },
      ],
    })

    expect(defCalls(findCalls)).toHaveLength(1)
    // One batched existing-rows read across all three records, not one per record.
    expect(valueCalls(findCalls)).toHaveLength(1)
    expect(emMock.flush).toHaveBeenCalledTimes(1)
    expect(emMock.begin).toHaveBeenCalledTimes(1)
    expect(emMock.commit).toHaveBeenCalledTimes(1)
  })

  it('writes distinguishable values for each child, scoped to its own recordId', async () => {
    const { em, rows } = makeEm([define('priority')], [])

    await setRecordCustomFieldsBatch(em, {
      ...scope,
      items: [
        { recordId: 'item-1', values: { priority: 'high' } },
        { recordId: 'item-2', values: { priority: 'low' } },
      ],
    })

    expect(rows.find((row) => row.recordId === 'item-1')?.valueText).toBe('high')
    expect(rows.find((row) => row.recordId === 'item-2')?.valueText).toBe('low')
  })

  it('reconciles each child from the same batched read: a stale row for one child never leaks into another', async () => {
    const staleItem1 = { id: 'stale-1', entityId: scope.entityId, recordId: 'item-1', fieldKey: 'priority', organizationId: 'org-a', tenantId: 'tenant-1', valueText: 'old-1' }
    const staleItem2 = { id: 'stale-2', entityId: scope.entityId, recordId: 'item-2', fieldKey: 'priority', organizationId: 'org-a', tenantId: 'tenant-1', valueText: 'old-2' }
    const { em, nativeDelete, rows } = makeEm([define('priority')], [staleItem1, staleItem2])

    await setRecordCustomFieldsBatch(em, {
      ...scope,
      items: [
        { recordId: 'item-1', values: { priority: 'high' } },
        { recordId: 'item-2', values: { priority: 'low' } },
      ],
    })

    expect(nativeDelete).toHaveBeenCalledWith(CustomFieldValue, { id: { $in: ['stale-1'] } })
    expect(nativeDelete).toHaveBeenCalledWith(CustomFieldValue, { id: { $in: ['stale-2'] } })
    expect(rows.find((row) => row.recordId === 'item-1')?.valueText).toBe('high')
    expect(rows.find((row) => row.recordId === 'item-2')?.valueText).toBe('low')
  })

  it('replaces a multi-value field independently per child', async () => {
    const { em, nativeDelete, rows } = makeEm([define('segments', { multi: true })], [])

    await setRecordCustomFieldsBatch(em, {
      ...scope,
      items: [
        { recordId: 'item-1', values: { segments: ['a', 'b'] } },
        { recordId: 'item-2', values: { segments: ['c'] } },
      ],
    })

    expect(nativeDelete).toHaveBeenCalledWith(CustomFieldValue, {
      entityId: scope.entityId, recordId: 'item-1', fieldKey: 'segments',
      $or: [{ tenantId: 'tenant-1' }, { tenantId: null }],
    })
    expect(nativeDelete).toHaveBeenCalledWith(CustomFieldValue, {
      entityId: scope.entityId, recordId: 'item-2', fieldKey: 'segments',
      $or: [{ tenantId: 'tenant-1' }, { tenantId: null }],
    })
    expect(rows.filter((row) => row.recordId === 'item-1').map((row) => row.valueText).sort()).toEqual(['a', 'b'])
    expect(rows.filter((row) => row.recordId === 'item-2').map((row) => row.valueText)).toEqual(['c'])
  })

  it('calls onChanged for every item after the shared commit', async () => {
    const { em, emMock } = makeEm([define('priority')], [])
    const onChangedItem1 = jest.fn()
    const onChangedItem2 = jest.fn()

    await setRecordCustomFieldsBatch(em, {
      ...scope,
      items: [
        { recordId: 'item-1', values: { priority: 'high' }, onChanged: onChangedItem1 },
        { recordId: 'item-2', values: { priority: 'low' }, onChanged: onChangedItem2 },
      ],
    })

    expect(onChangedItem1).toHaveBeenCalledWith({ entityId: scope.entityId, recordId: 'item-1', organizationId: scope.organizationId, tenantId: scope.tenantId })
    expect(onChangedItem2).toHaveBeenCalledWith({ entityId: scope.entityId, recordId: 'item-2', organizationId: scope.organizationId, tenantId: scope.tenantId })
    expect(emMock.commit.mock.invocationCallOrder[0]).toBeLessThan(onChangedItem1.mock.invocationCallOrder[0])
  })

  it('reports one failing child onChanged through telemetry without blocking the other children', async () => {
    const { em } = makeEm([define('priority')], [])
    const callbackError = new Error('[internal] indexing unavailable for item-1')
    const onChangedItem1 = jest.fn(async () => { throw callbackError })
    const onChangedItem2 = jest.fn()

    await setRecordCustomFieldsBatch(em, {
      ...scope,
      items: [
        { recordId: 'item-1', values: { priority: 'high' }, onChanged: onChangedItem1 },
        { recordId: 'item-2', values: { priority: 'low' }, onChanged: onChangedItem2 },
      ],
    })

    expect(onChangedItem2).toHaveBeenCalledTimes(1)
    expect(reportErrorMock).toHaveBeenCalledWith(callbackError, expect.objectContaining({
      module: 'entities',
      code: 'entities.custom_field_on_changed_failed',
      attributes: expect.objectContaining({ entityId: scope.entityId, recordId: 'item-1' }),
    }))
  })

  it('still calls the next child\'s onChanged when the first child\'s callback and the telemetry reporter both throw', async () => {
    const { em } = makeEm([define('priority')], [])
    const callbackError = new Error('[internal] indexing unavailable for item-1')
    const onChangedItem1 = jest.fn(async () => { throw callbackError })
    const onChangedItem2 = jest.fn()
    reportErrorMock.mockImplementationOnce(() => { throw new Error('[internal] telemetry runtime unavailable') })

    await setRecordCustomFieldsBatch(em, {
      ...scope,
      items: [
        { recordId: 'item-1', values: { priority: 'high' }, onChanged: onChangedItem1 },
        { recordId: 'item-2', values: { priority: 'low' }, onChanged: onChangedItem2 },
      ],
    })

    expect(onChangedItem1).toHaveBeenCalledTimes(1)
    expect(onChangedItem2).toHaveBeenCalledTimes(1)
    expect(reportErrorMock).toHaveBeenCalledWith(callbackError, expect.objectContaining({
      code: 'entities.custom_field_on_changed_failed',
      attributes: expect.objectContaining({ recordId: 'item-1' }),
    }))
  })

  it('falls back to the single-record path (and definition cache) for exactly one item', async () => {
    const { em, findCalls } = makeEm([define('priority')], [])

    await setRecordCustomFieldsBatch(em, {
      ...scope,
      items: [{ recordId: 'item-1', values: { priority: 'high' } }],
    })

    expect(defCalls(findCalls)).toHaveLength(1)
  })

  it('rolls back every child write when one fails mid-batch, same as a single-record failure', async () => {
    const { em, emMock } = makeEm([define('priority')], [])
    emMock.create.mockImplementationOnce(() => { throw new Error('boom') })

    await expect(setRecordCustomFieldsBatch(em, {
      ...scope,
      items: [
        { recordId: 'item-1', values: { priority: 'high' } },
        { recordId: 'item-2', values: { priority: 'low' } },
      ],
    })).rejects.toThrow('boom')

    expect(emMock.rollback).toHaveBeenCalledTimes(1)
    expect(emMock.commit).not.toHaveBeenCalled()
  })

  it('reports a failing batch rollback through telemetry while still surfacing the original error', async () => {
    const { em, emMock } = makeEm([define('priority')], [])
    const rollbackError = new Error('[internal] rollback unavailable')
    emMock.rollback.mockRejectedValueOnce(rollbackError)
    const writeError = new Error('boom')
    emMock.create.mockImplementationOnce(() => { throw writeError })

    await expect(setRecordCustomFieldsBatch(em, {
      ...scope,
      items: [
        { recordId: 'item-1', values: { priority: 'high' } },
        { recordId: 'item-2', values: { priority: 'low' } },
      ],
    })).rejects.toBe(writeError)

    expect(reportErrorMock).toHaveBeenCalledWith(rollbackError, expect.objectContaining({
      module: 'entities',
      code: 'entities.custom_field_write_rollback_failed',
      attributes: expect.objectContaining({ entityId: scope.entityId, recordCount: 2 }),
    }))
  })

  it('is a no-op for an empty item list', async () => {
    const { em, emMock } = makeEm([define('priority')], [])

    await setRecordCustomFieldsBatch(em, { ...scope, items: [] })

    expect(emMock.flush).not.toHaveBeenCalled()
    expect(emMock.begin).not.toHaveBeenCalled()
  })
})
