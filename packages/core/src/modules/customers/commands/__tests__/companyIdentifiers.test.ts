import { randomUUID } from 'node:crypto'
import { LockMode } from '@mikro-orm/core'
import { asValue, createContainer } from 'awilix'
import type { AccessScopeFieldHook } from '@open-mercato/shared/lib/access/types'
import { CommandBus, commandRegistry, type CommandRuntimeContext, type CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import * as crudCache from '@open-mercato/shared/lib/crud/cache'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import type { CrudEmitContext, CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import { companyTransactionFixture } from './companyTransactionFixture'
import { CustomerCompanyIdentifier, CustomerCompanyProfile, CustomerEntity } from '../../data/entities'
import { legacyTaxIdentifier } from '../../lib/companyIdentifierValues'
import '../companyIdentifiers'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (em: { findOne: jest.Mock }, ...args: unknown[]) => em.findOne(...args),
  findWithDecryption: (em: { find: jest.Mock }, ...args: unknown[]) => em.find(...args),
}))

const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
const companyEntityId = randomUUID()
const tax = { companyEntityId, category: 'tax', type: 'eu_vat', country: 'DE', value: ' de-00 42 ' }
const registration = { companyEntityId, category: 'registration', type: 'de_hrb', country: 'DE', value: 'hrb 42' }
const originalVersion = new Date('2026-01-03T00:00:00Z')

type Effect = CrudEmitContext<CustomerCompanyIdentifier> & {
  indexer: CrudIndexerConfig
  events?: CrudEventsConfig<CustomerCompanyIdentifier>
}
type Result = { id: string; updatedAt: Date }
type Operation = 'create' | 'update' | 'delete'

function command(operation: Operation) {
  return commandRegistry.get<unknown, Result>(`customers.company_identifiers.${operation}`)!
}

function versionRequest(version: Date) {
  return new Request('https://example.test/api/customers/company-identifiers', {
    headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: version.toISOString() },
  })
}

function fixture(taxId: string | null = null) {
  const company = { ...scope, id: companyEntityId, kind: 'company', updatedAt: originalVersion }
  const profile = { ...scope, id: randomUUID(), entity: company, taxId }
  const rows: CustomerCompanyIdentifier[] = []
  const effect = jest.fn((_event: Effect) => undefined)
  const userHasAllFeaturesWithEntityManager = jest.fn(async () => true)
  const enforce = jest.fn(async () => undefined)
  const em = {
    fork: jest.fn(),
    begin: jest.fn(),
    flush: jest.fn(),
    commit: jest.fn(),
    rollback: jest.fn(),
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>, _options: unknown, decryption: unknown) => {
      expect(where).toMatchObject(scope)
      expect(decryption).toMatchObject(scope)
      if (entity === CustomerEntity) return where.id === company.id ? company : null
      if (entity === CustomerCompanyProfile) return where.entity === company.id ? profile : null
      if (entity !== CustomerCompanyIdentifier) throw new Error('[internal] Unexpected entity')
      return rows.find((row) => row.id === where.id && (where.deletedAt !== null || !row.deletedAt) &&
        (!where.companyEntityId || row.companyEntityId === where.companyEntityId)) ?? null
    }),
    find: jest.fn(async (entity: unknown, where: Record<string, unknown>, _options: unknown, decryption: unknown) => {
      expect(entity).toBe(CustomerCompanyIdentifier)
      expect(where).toMatchObject({ ...scope, companyEntityId, deletedAt: null })
      expect(decryption).toMatchObject(scope)
      return rows.filter((row) => row.type === where.type && row.category === where.category &&
        row.country === where.country && !row.deletedAt)
    }),
    count: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      expect(entity).toBe(CustomerCompanyIdentifier)
      expect(where).toEqual({ ...scope, companyEntityId, isPrimary: true, deletedAt: null })
      return rows.filter((row) => row.isPrimary && !row.deletedAt).length
    }),
    create: jest.fn((_entity: unknown, fields: Partial<CustomerCompanyIdentifier>) =>
      Object.assign(new CustomerCompanyIdentifier(), { id: randomUUID(), ...fields })),
    persist: jest.fn((row: CustomerCompanyIdentifier) => rows.push(row)),
  }
  em.fork.mockReturnValue(em)
  const container = createContainer()
  container.register({
    em: asValue(em),
    dataEngine: asValue({ markOrmEntityChange: effect }),
    rbacService: asValue({ userHasAllFeaturesWithEntityManager }),
    commandOptimisticLockGuardService: asValue({ enforce }),
  })
  const ctx: CommandRuntimeContext = {
    container, auth: { sub: randomUUID(), tenantId: scope.tenantId, orgId: scope.organizationId },
    organizationScope: null, organizationIds: [scope.organizationId], selectedOrganizationId: scope.organizationId,
    beforeTransactionalWrite: jest.fn(),
  }
  const execute = async (operation: Operation, input: unknown) => command(operation).execute(input, ctx)
  const logged = async (operation: Operation, input: unknown) => {
    const handler = command(operation)
    const result = await execute(operation, input)
    const metadata = (await handler.buildLog!({ input, result, ctx, snapshots: {} }))!
    const logEntry: CommandUndoLogEntry = {
      id: randomUUID(), commandId: handler.id, resourceId: metadata.resourceId, resourceKind: metadata.resourceKind,
      tenantId: metadata.tenantId, organizationId: metadata.organizationId,
      commandPayload: JSON.parse(JSON.stringify({ value: metadata.payload, __redoInput: metadata.redoInput })),
    }
    const undo = async () => {
      await handler.undo!({ ctx, logEntry, input: logEntry.commandPayload })
      logEntry.updatedAt = new Date()
    }
    const redo = async () => handler.redo!({ ctx, logEntry, input: metadata.redoInput })
    return { result, metadata, logEntry, undo, redo }
  }
  return { ctx, em, effect, company, profile, rows, userHasAllFeaturesWithEntityManager, enforce, execute, logged }
}

describe('company identifier commands', () => {
  it('creates an authorized primary, keeps replay values private and queues all three indexes after commit', async () => {
    const { logged, effect, em, userHasAllFeaturesWithEntityManager, ctx, rows, profile, company } = fixture()
    const { result, metadata, undo, redo } = await logged('create', tax)
    const [row] = rows
    expect(result).toEqual({ id: row.id, updatedAt: row.updatedAt })
    expect(row).toMatchObject({ ...scope, companyEntityId, rawValue: tax.value, value: 'DE0042', isPrimary: true })
    expect(profile.taxId).toBe('DE0042')
    expect(company.updatedAt.getTime()).toBeGreaterThan(originalVersion.getTime())
    expect(ctx.beforeTransactionalWrite).toHaveBeenCalledWith(em, tax)
    expect(userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(em, ctx.auth?.sub, ['customers.companies.manage'], scope)
    expect(em.findOne).toHaveBeenCalledWith(CustomerEntity, { ...scope, id: company.id, kind: 'company', deletedAt: null },
      expect.objectContaining({ lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }), scope)
    expect(em.findOne.mock.invocationCallOrder[0]).toBeLessThan(em.find.mock.invocationCallOrder[0])
    expect(em.commit.mock.invocationCallOrder[0]).toBeLessThan(effect.mock.invocationCallOrder[0])
    expect(effect.mock.calls.map(([mark]) => [mark.action, mark.indexer.entityType, mark.identifiers.id])).toEqual([
      ['created', 'customers:customer_company_identifier', row.id],
      ['updated', 'customers:customer_entity', company.id],
      ['updated', 'customers:customer_company_profile', profile.id],
    ])
    const [identifierEvent] = effect.mock.calls[0]
    expect(identifierEvent.events?.buildPayload?.(identifierEvent)).toEqual({ ...scope, id: row.id, companyEntityId })
    expect(metadata).toMatchObject({
      ...scope, resourceId: row.id, resourceKind: 'customers.company.identifier',
      parentResourceKind: 'customers.company', parentResourceId: company.id,
      context: { cacheAliases: expect.arrayContaining(['customers.company']) },
      payload: { undo: { before: null, after: { id: row.id, value: 'DE0042' } } },
      redoInput: { id: row.id },
    })
    expect(metadata.snapshotAfter).toBeUndefined()
    expect(metadata.changes).toBeUndefined()
    expect(JSON.stringify(metadata.payload)).not.toContain('valueHash')
    await undo()
    expect(row.deletedAt).toBeInstanceOf(Date)
    expect(profile.taxId).toBeNull()
    expect(effect.mock.calls.slice(3).map(([mark]) => mark.action)).toEqual(['deleted', 'updated', 'updated'])
    expect((await redo()).id).toBe(row.id)
    expect(rows).toHaveLength(1)
    expect(row.deletedAt).toBeNull()
    expect(profile.taxId).toBe('DE0042')
  })

  it('reserves an unbackfilled legacy VAT ID and never mirrors a long tax value or a registration', async () => {
    const legacy = fixture('PL 009')
    await legacy.execute('create', tax)
    expect(legacy.profile.taxId).toBe('PL 009')
    expect(legacy.rows[0].isPrimary).toBe(false)
    expect(legacy.company.updatedAt).toBe(originalVersion)
    const { execute, rows, profile } = fixture()
    await execute('create', { ...tax, value: 'A'.repeat(128) })
    await execute('create', registration)
    expect(profile.taxId).toBeNull()
    await execute('create', tax)
    expect(rows.map((row) => row.isPrimary)).toEqual([false, false, true])
    expect(profile.taxId).toBe('DE0042')
  })

  it('keeps entered and normalized values out of the public audit fields and the command bus redo input', async () => {
    const { ctx, effect } = fixture()
    const log = jest.fn(async (_input: CommandUndoLogEntry) => null)
    const flush = jest.fn()
    ctx.container.register({
      actionLogService: asValue({ log }),
      dataEngine: asValue({ markOrmEntityChange: effect, flushOrmEntityChanges: flush }),
    })
    const { result } = await new CommandBus().execute<typeof tax, Result>('customers.company_identifiers.create', { ctx, input: tax })
    const { commandPayload, ...visible } = log.mock.calls[0][0]
    expect(Object.keys(result).sort()).toEqual(['id', 'updatedAt'])
    expect(JSON.stringify(visible)).not.toContain(tax.value)
    expect(JSON.stringify(visible)).not.toContain('DE0042')
    expect(commandPayload).toMatchObject({
      undo: { after: { id: result.id, value: 'DE0042', rawValue: tax.value } },
      __redoInput: { id: result.id },
    })
    expect(Object.keys((commandPayload as { __redoInput: object }).__redoInput)).toEqual(['id'])
    expect(flush).toHaveBeenCalledTimes(1)
  })

  it.each([null, 'v2:old-digest'])('detects active exact duplicates even with digest %s, ignoring deleted rows', async (digest) => {
    const { execute, rows, effect } = fixture()
    const { id } = await execute('create', tax)
    rows[0].valueHash = digest
    const duplicate = { ...tax, value: 'DE0042' }
    await expect(execute('create', duplicate)).rejects.toMatchObject({ status: 409, body: { code: 'company_identifier_duplicate' } })
    const other = await execute('create', { ...tax, value: 'DE900' })
    await expect(execute('update', { id: other.id, value: 'DE 0042' })).rejects.toMatchObject({ status: 409 })
    expect(effect).toHaveBeenCalledTimes(6)
    await execute('delete', { id })
    await execute('create', duplicate)
    expect(rows.map((row) => row.isPrimary && !row.deletedAt)).toEqual([false, false, true])
  })

  it('uses the child version after locking and restores verification dates and raw data on undo', async () => {
    const { execute, logged, rows, ctx, em, enforce, profile } = fixture()
    const { id, updatedAt } = await execute('create', tax)
    const row = rows[0]
    row.verifiedAt = originalVersion
    row.verificationSource = 'provider'
    ctx.request = versionRequest(updatedAt)
    const { undo, redo } = await logged('update', { id, value: 'DE-99' })
    expect(row).toMatchObject({ rawValue: 'DE-99', value: 'DE99', verifiedAt: null, verificationSource: null })
    expect(profile.taxId).toBe('DE99')
    expect(em.findOne).toHaveBeenCalledWith(CustomerCompanyIdentifier, { ...scope, companyEntityId, id },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scope)
    expect(enforce).toHaveBeenCalledWith(expect.objectContaining({ resourceId: id, current: updatedAt }))
    ctx.request = undefined
    await undo()
    expect(row).toMatchObject({ rawValue: tax.value, value: 'DE0042', verifiedAt: originalVersion, verificationSource: 'provider' })
    expect(row.verifiedAt).toBeInstanceOf(Date)
    await redo()
    expect(profile.taxId).toBe('DE99')
    expect(row.verificationSource).toBeNull()
  })

  it('edits an unqualified legacy value without inferring a country and requires one to change type', async () => {
    const { execute, rows, profile } = fixture('PL 00')
    const row = Object.assign(new CustomerCompanyIdentifier(), {
      ...scope, id: randomUUID(), companyEntityId, ...legacyTaxIdentifier('PL 00', scope.organizationId),
    })
    rows.push(row)
    await execute('update', { id: row.id, value: '  PL 001  ' })
    expect(row).toMatchObject({ value: 'PL 001', country: null, rawValue: '  PL 001  ' })
    expect(profile.taxId).toBe('PL 001')
    await expect(execute('update', { id: row.id, type: 'eu_vat' })).rejects.toMatchObject({ status: 422 })
    await expect(execute('update', { id: row.id, value: 'A'.repeat(65) })).rejects.toMatchObject({ status: 422 })
    await execute('update', { id: row.id, type: 'eu_vat', country: 'PL' })
    expect(profile.taxId).toBe('PL001')
  })

  it('keeps verification on a no-op, clears it on a spelling change, and never promotes another tax row implicitly', async () => {
    const { execute, rows, profile, effect, company } = fixture()
    const { id } = await execute('create', tax)
    const primaryVersion = company.updatedAt
    await execute('create', { ...tax, value: 'DE038' })
    rows[0].verifiedAt = originalVersion
    await execute('update', { id, value: tax.value })
    expect(rows[0].verifiedAt).toBe(originalVersion)
    expect(effect).toHaveBeenCalledTimes(6)
    expect(company.updatedAt).toEqual(primaryVersion)
    await execute('update', { id, value: 'DE0042' })
    expect(profile.taxId).toBe('DE0042')
    expect(company.updatedAt.getTime()).toBeGreaterThan(primaryVersion.getTime())
    expect(rows[0].verifiedAt).toBeNull()
    await expect(execute('update', { id, value: 'A'.repeat(65) })).rejects.toMatchObject({ status: 422 })
    await execute('update', { id, category: 'registration', type: 'de_hrb' })
    expect(profile.taxId).toBeNull()
    expect(rows.every((row) => !row.isPrimary)).toBe(true)
  })

  it.each(['update', 'delete'] as const)('rejects stale %s and checks access ahead of version errors', async (operation) => {
    const { execute, ctx, rows, effect, userHasAllFeaturesWithEntityManager } = fixture()
    const { id } = await execute('create', registration)
    ctx.request = versionRequest(originalVersion)
    const input = operation === 'update' ? { id, value: 'HRB20' } : { id }
    await expect(execute(operation, input)).rejects.toMatchObject({ status: 409, body: { code: 'optimistic_lock_conflict' } })
    userHasAllFeaturesWithEntityManager.mockResolvedValue(false)
    await expect(execute(operation, input)).rejects.toMatchObject({ status: 403 })
    expect(rows[0]).toMatchObject({ value: 'HRB42', deletedAt: null })
    expect(effect).toHaveBeenCalledTimes(3)
  })

  it.each(['update', 'delete'] as const)('uses only a verified child conflict for %s in the selected lock scope', async (operation) => {
    const { execute, ctx, rows, enforce } = fixture()
    const { id } = await execute('create', registration)
    const reviewed = rows[0].updatedAt
    const conflictId = randomUUID()
    const method = operation === 'update' ? 'PUT' : 'DELETE'
    ctx.selectedOrganizationId = null
    ctx.auth = { ...ctx.auth!, orgId: null }
    ctx.organizationScope = { tenantId: scope.tenantId, selectedId: null, allowedIds: [scope.organizationId], filterIds: [scope.organizationId] }
    const verify = jest.fn(async () => true)
    ctx.container.register({ recordLockService: asValue({ canKeepMineOverrideStaleVersion: verify }) })
    ctx.request = new Request('https://example.test/api/customers/company-identifiers', { method, headers: {
      [OPTIMISTIC_LOCK_HEADER_NAME]: originalVersion.toISOString(),
      'x-om-record-lock-resolution': 'accept_mine', 'x-om-record-lock-conflict-id': conflictId,
      'x-om-record-lock-kind': 'customers.company.identifier', 'x-om-record-lock-resource-id': id,
    } })
    await execute(operation, operation === 'update' ? { id, value: 'HRB20' } : { id })
    expect(verify).toHaveBeenCalledWith(expect.objectContaining({
      method, resourceKind: 'customers.company.identifier', resourceId: id, tenantId: scope.tenantId,
      userId: ctx.auth.sub, organizationId: null, organizationScope: ctx.organizationScope,
      headers: expect.objectContaining({ resolution: 'accept_mine', conflictId }),
    }), reviewed.toISOString())
    expect(enforce).toHaveBeenCalledWith(expect.objectContaining({ current: reviewed, expected: reviewed }))
  })

  it.each(['missing', 'denied', 'unavailable', 'parent', 'other row', 'invalid conflict'])('keeps stale child edits blocked for a %s override', async (scenario) => {
    const { execute, ctx, rows, enforce } = fixture()
    const { id } = await execute('create', registration)
    const verify = jest.fn(async () => {
      if (scenario === 'unavailable') throw new Error('[internal] Service unavailable')
      return scenario !== 'denied'
    })
    if (scenario !== 'missing') ctx.container.register({ recordLockService: asValue({ canKeepMineOverrideStaleVersion: verify }) })
    ctx.request = new Request('https://example.test/api/customers/company-identifiers', { method: 'PUT', headers: {
      [OPTIMISTIC_LOCK_HEADER_NAME]: originalVersion.toISOString(),
      'x-om-record-lock-resolution': 'merged',
      'x-om-record-lock-conflict-id': scenario === 'invalid conflict' ? 'invalid' : randomUUID(),
      'x-om-record-lock-kind': scenario === 'parent' ? 'customers.company' : 'customers.company.identifier',
      'x-om-record-lock-resource-id': scenario === 'other row' ? randomUUID() : id,
    } })
    await expect(execute('update', { id, value: 'HRB20' })).rejects.toMatchObject({
      status: 409, body: { code: 'optimistic_lock_conflict' },
    })
    expect(verify).toHaveBeenCalledTimes(['denied', 'unavailable'].includes(scenario) ? 1 : 0)
    expect(enforce).not.toHaveBeenCalled()
    expect(rows[0].value).toBe('HRB42')
  })

  it('rechecks the actual child edit policy under lock for direct commands and replay', async () => {
    const { ctx, logged, execute, rows, effect, enforce } = fixture()
    let restrictedId: string | null = null
    const hook: AccessScopeFieldHook = {
      governs: (entityId) => entityId === 'customers:customer_company_identifier',
      validateQuery: async () => undefined,
      projectRows: async (_entityId, _subject, records) => records.map((record) =>
        record.id === restrictedId ? { ...record, _access: { canEdit: false } } : record),
    }
    ctx.container.register({ accessScopeFieldHook: asValue(hook) })
    const { result, undo } = await logged('create', tax)
    restrictedId = result.id
    await expect(execute('update', { id: result.id, value: 'DE-99' })).rejects.toMatchObject({ status: 403 })
    await expect(undo()).rejects.toMatchObject({ status: 403 })
    expect(enforce).not.toHaveBeenCalled()
    expect(rows[0]).toMatchObject({ value: 'DE0042', deletedAt: null })
    expect(effect).toHaveBeenCalledTimes(3)
  })

  it('refuses manual verification, primary flags and reparenting, including through direct commands', async () => {
    const { execute, em } = fixture()
    await expect(execute('create', { ...tax, isPrimary: true })).rejects.toThrow()
    await expect(execute('create', { ...tax, verificationSource: 'provider' })).rejects.toThrow()
    await expect(execute('update', { id: randomUUID(), companyEntityId })).rejects.toThrow()
    expect(em.begin).not.toHaveBeenCalled()
  })

  it('aborts replay on child drift or loss of access without overwriting current data', async () => {
    const { execute, logged, profile, rows, userHasAllFeaturesWithEntityManager } = fixture()
    const { id } = await execute('create', tax)
    const { undo } = await logged('update', { id, value: 'DE-01' })
    userHasAllFeaturesWithEntityManager.mockResolvedValue(false)
    await expect(undo()).rejects.toMatchObject({ status: 403 })
    userHasAllFeaturesWithEntityManager.mockResolvedValue(true)
    await execute('update', { id, value: 'DE-02' })
    await expect(undo()).rejects.toMatchObject({ status: 409 })
    expect(rows[0].value).toBe('DE02')
    expect(profile.taxId).toBe('DE02')
  })

  it('treats a versioned edit of an authorized deleted row as a conflict even after preflight', async () => {
    const { execute, ctx } = fixture()
    const { id, updatedAt } = await execute('create', tax)
    await execute('delete', { id })
    await expect(execute('update', { id, value: 'DE900' })).rejects.toMatchObject({ status: 404 })
    ctx.request = versionRequest(updatedAt)
    await expect(execute('update', { id, value: 'DE900' })).rejects.toMatchObject({ status: 409 })
    await expect(execute('delete', { id })).rejects.toMatchObject({ status: 409 })
    await expect(execute('delete', { id: randomUUID() })).rejects.toMatchObject({ status: 404 })
  })

  it('undoes a soft delete but rejects an occupied mirror or a duplicate during restore', async () => {
    const { execute, logged, profile, rows } = fixture()
    const { id } = await execute('create', tax)
    const { undo, redo } = await logged('delete', { id })
    expect(rows[0].deletedAt).toBeInstanceOf(Date)
    expect(profile.taxId).toBeNull()
    await undo()
    expect(rows[0].deletedAt).toBeNull()
    expect(profile.taxId).toBe('DE0042')
    await redo()
    expect(profile.taxId).toBeNull()
    const { id: replacementId } = await execute('create', registration)
    const restoreRegistration = await logged('delete', { id: replacementId })
    await execute('create', registration)
    await expect(restoreRegistration.undo()).rejects.toMatchObject({ status: 409, body: { code: 'company_identifier_duplicate' } })
    const fresh = await execute('create', tax)
    const deleted = await logged('delete', { id: fresh.id })
    await execute('create', { ...tax, value: 'DE-99' })
    await expect(deleted.undo()).rejects.toMatchObject({ status: 409 })
    expect(profile.taxId).toBe('DE99')
  })

  it('translates a concurrent database duplicate and emits nothing on rollback', async () => {
    const { execute, em, effect } = fixture()
    em.flush.mockRejectedValueOnce({ cause: { code: '23505', constraint: 'customer_company_identifiers_active_unique' } })
    await expect(execute('create', tax)).rejects.toMatchObject({ status: 409, body: { code: 'company_identifier_duplicate' } })
    expect(em.rollback).toHaveBeenCalledTimes(1)
    expect(effect).not.toHaveBeenCalled()
  })

  it('redoes an undo that incremented a future child version exactly once', async () => {
    const { rows, logged, execute } = fixture()
    const { id } = await execute('create', tax)
    const previous = Date.now() + 60_000
    rows[0].updatedAt = new Date(previous)
    const { undo, redo, logEntry } = await logged('update', { id, value: 'DE-99' })
    await undo()
    expect(rows[0].updatedAt.getTime()).toBe(previous + 2)
    expect(new Date(logEntry.updatedAt!).getTime()).toBeLessThan(previous)
    const version = rows[0].updatedAt
    rows[0].updatedAt = new Date(previous + 3)
    await expect(redo()).rejects.toMatchObject({ status: 409 })
    rows[0].updatedAt = version
    await redo()
    expect(rows[0].value).toBe('DE99')
  })

  it('rejects redo after an edit and rejects replay outside the recorded scope', async () => {
    const { logged, execute, rows } = fixture()
    const { id } = await execute('create', registration)
    const { undo, redo, logEntry } = await logged('update', { id, value: 'HRB43' })
    await undo()
    await execute('update', { id, value: 'HRB44' })
    await expect(redo()).rejects.toMatchObject({ status: 409 })
    logEntry.organizationId = randomUUID()
    await expect(undo()).rejects.toMatchObject({ status: 409 })
    expect(rows[0].value).toBe('HRB44')
  })

  it.each([true, false])('defers atomic undo effects until the audit transaction commits (success = %s)', async (success) => {
    const { ctx, em, effect, logged, userHasAllFeaturesWithEntityManager } = fixture()
    const { logEntry, metadata } = await logged('create', tax)
    logEntry.contextJson = metadata.context
    effect.mockClear()
    let active = false
    const transaction = companyTransactionFixture()
    const tx = {
      ...em,
      begin: jest.fn(async () => { active = true }),
      isInTransaction: () => active,
      getContext: transaction.getContext,
      commit: jest.fn(async () => {
        active = false
        await transaction.complete('commit')
      }),
      rollback: jest.fn(async () => {
        active = false
        await transaction.complete('rollback')
      }),
    }
    const markUndone = jest.fn(async () => {
      expect(active).toBe(true)
      expect(effect).not.toHaveBeenCalled()
      if (!success) throw new Error('[internal] Audit transaction failed')
    })
    const flush = jest.fn()
    ctx.container.register({
      em: asValue(tx),
      dataEngine: asValue({ markOrmEntityChange: effect, flushOrmEntityChanges: flush }),
      actionLogService: asValue({ findByUndoToken: async () => logEntry, claimForUndo: async () => true, markUndone }),
    })
    const invalidate = jest.spyOn(crudCache, 'invalidateCrudCache').mockResolvedValue()
    try {
      const undo = new CommandBus().undo('undo-token', ctx)
      if (success) {
        await undo
        expect(tx.commit.mock.invocationCallOrder[0]).toBeLessThan(effect.mock.invocationCallOrder[0])
        expect(effect).toHaveBeenCalledTimes(3)
        expect(flush).toHaveBeenCalledTimes(1)
        expect(invalidate).toHaveBeenCalledWith(ctx.container, 'customers.company.identifier',
          { ...scope, id: logEntry.resourceId }, scope.tenantId, expect.any(String), expect.arrayContaining(['customers.company']))
      } else {
        await expect(undo).rejects.toThrow('[internal] Audit transaction failed')
        expect(tx.rollback).toHaveBeenCalledTimes(1)
        expect(invalidate).not.toHaveBeenCalled()
        expect(effect).not.toHaveBeenCalled()
        expect(flush).not.toHaveBeenCalled()
      }
      expect(markUndone).toHaveBeenCalledWith(logEntry.id, expect.any(Object), tx)
      expect(userHasAllFeaturesWithEntityManager).toHaveBeenLastCalledWith(tx, ctx.auth?.sub, ['customers.companies.manage'], scope)
      expect(tx.begin).toHaveBeenCalledTimes(1)
    } finally {
      invalidate.mockRestore()
    }
  })
})
