/** @jest-environment node */

import { LockMode } from '@mikro-orm/core'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { SalesDocumentCreationKey } from '../../data/entities'
import {
  DOCUMENT_CREATION_KEY_DOCUMENT_UNIQUE,
  DOCUMENT_CREATION_KEY_SCOPE_UNIQUE,
  answerRecordedDocumentCreationKey,
  findDocumentCreationKey,
  isDocumentCreationKeyViolation,
  lockDocumentCreationKey,
  markDocumentCreationKeysRemoved,
  recordDocumentCreationKey,
  resolveDocumentCreationKeyReplay,
  restoreDocumentCreationKey,
} from '../documentCreationKeys'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (em: { findOne: (...args: unknown[]) => unknown }, ...args: unknown[]) => em.findOne(...args.slice(0, 3)),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: jest.fn(),
}))

const TENANT_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const ORG_ID = 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb'
const DOCUMENT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const ENTRY_ID = 'dddddddd-dddd-4ddd-9ddd-dddddddddddd'
const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }

type Entry = Pick<SalesDocumentCreationKey, 'id' | 'documentKind' | 'documentId' | 'state' | 'tenantId' | 'organizationId'>

function entry(overrides: Partial<Entry> = {}): Entry {
  return {
    id: ENTRY_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    documentKind: 'order',
    documentId: DOCUMENT_ID,
    state: 'created',
    ...overrides,
  }
}

function buildEm(found: Entry | null = null) {
  return {
    findOne: jest.fn().mockResolvedValue(found),
    nativeUpdate: jest.fn(async () => 1),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
  }
}

describe('document creation key helpers', () => {
  beforeEach(() => jest.clearAllMocks())

  it('recognises a unique violation on either ledger index by shape and constraint name', () => {
    const driverError = (constraint: string) => Object.assign(new Error('duplicate key'), { code: '23505', constraint })
    expect(isDocumentCreationKeyViolation(driverError(DOCUMENT_CREATION_KEY_SCOPE_UNIQUE))).toBe(true)
    expect(isDocumentCreationKeyViolation(driverError(DOCUMENT_CREATION_KEY_DOCUMENT_UNIQUE))).toBe(true)
    expect(isDocumentCreationKeyViolation({ cause: { code: '23505', constraint: DOCUMENT_CREATION_KEY_SCOPE_UNIQUE } })).toBe(true)
    expect(isDocumentCreationKeyViolation(driverError('sales_orders_number_unique'))).toBe(false)
    expect(isDocumentCreationKeyViolation(Object.assign(new Error('fk'), { code: '23503', constraint: DOCUMENT_CREATION_KEY_SCOPE_UNIQUE }))).toBe(false)
    expect(isDocumentCreationKeyViolation(null)).toBe(false)
  })

  it('locks the exact scoped opaque key on the document transaction before a claim', async () => {
    const execute = jest.fn(async () => undefined)
    const em = { isInTransaction: () => true, execute }
    await lockDocumentCreationKey(em as never, { ...scope, creationKey: 'opaque:key:with:separators' })
    expect(execute).toHaveBeenCalledWith('select pg_advisory_xact_lock(hashtextextended(?, 0))', [
      JSON.stringify(['sales.document.creation', TENANT_ID, ORG_ID, 'opaque:key:with:separators']),
    ])
  })

  it('refuses to acquire a transaction key lock outside a transaction', async () => {
    const execute = jest.fn()
    await expect(lockDocumentCreationKey({ isInTransaction: () => false, execute } as never, { ...scope, creationKey: 'key' }))
      .rejects.toThrow('requires the document transaction')
    expect(execute).not.toHaveBeenCalled()
  })

  it('reads the ledger by tenant, organization and key, forwarding the read options', async () => {
    const em = buildEm()
    await findDocumentCreationKey(em as never, { ...scope, creationKey: 'k1' }, { disableIdentityMap: true })
    expect(em.findOne).toHaveBeenCalledWith(
      SalesDocumentCreationKey,
      { tenantId: TENANT_ID, organizationId: ORG_ID, creationKey: 'k1' },
      { disableIdentityMap: true },
    )
  })

  it('maps a replay by kind and state only', () => {
    expect(resolveDocumentCreationKeyReplay(entry(), 'order')).toBe('duplicate')
    expect(resolveDocumentCreationKeyReplay(entry({ state: 'removed' }), 'order')).toBe('retired')
    expect(resolveDocumentCreationKeyReplay(entry({ state: 'retired', documentId: null }), 'order')).toBe('retired')
    expect(resolveDocumentCreationKeyReplay(entry(), 'quote')).toBe('conflict')
    expect(resolveDocumentCreationKeyReplay(entry({ state: 'retired', documentKind: 'quote' }), 'order')).toBe('conflict')
  })

  it('answers a recorded key with its document id or the matching 409', async () => {
    await expect(answerRecordedDocumentCreationKey(entry() as never, 'order')).resolves.toBe(DOCUMENT_ID)
    await expect(answerRecordedDocumentCreationKey(entry({ state: 'removed' }) as never, 'order'))
      .rejects.toMatchObject({ status: 409, body: { code: 'document_creation_key_retired' } })
    await expect(answerRecordedDocumentCreationKey(entry() as never, 'quote'))
      .rejects.toMatchObject({ status: 409, body: { code: 'document_creation_key_conflict' } })
    expect(reportTelemetryError).toHaveBeenCalledWith(expect.anything(), {
      module: 'sales',
      code: 'sales.document_creation_key_conflict',
      attributes: { tenantId: TENANT_ID, organizationId: ORG_ID },
    })
  })

  it('records a created row and flushes it at once so a concurrent key surfaces as 23505 here', async () => {
    const em = buildEm()
    await recordDocumentCreationKey(em as never, { ...scope, creationKey: 'k1', documentKind: 'quote', documentId: DOCUMENT_ID })
    expect(em.create).toHaveBeenCalledWith(SalesDocumentCreationKey, {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      creationKey: 'k1',
      documentKind: 'quote',
      documentId: DOCUMENT_ID,
      state: 'created',
    })
    expect(em.persist).toHaveBeenCalledTimes(1)
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('marks only created keys of the given documents removed, scoped, and skips an empty list', async () => {
    const em = buildEm()
    await markDocumentCreationKeysRemoved(em as never, { ...scope, documentKind: 'order', documentIds: [DOCUMENT_ID, DOCUMENT_ID, ''] })
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      SalesDocumentCreationKey,
      { tenantId: TENANT_ID, organizationId: ORG_ID, documentKind: 'order', documentId: { $in: [DOCUMENT_ID] }, state: 'created' },
      { state: 'removed', updatedAt: expect.any(Date) },
    )
    em.nativeUpdate.mockClear()
    await markDocumentCreationKeysRemoved(em as never, { ...scope, documentKind: 'order', documentIds: [] })
    expect(em.nativeUpdate).not.toHaveBeenCalled()
  })

  it('restores nothing for an unkeyed document and reads the row under a lock outside the identity map', async () => {
    const em = buildEm(null)
    await restoreDocumentCreationKey(em as never, { ...scope, documentKind: 'quote', documentId: DOCUMENT_ID })
    expect(em.findOne).toHaveBeenCalledWith(
      SalesDocumentCreationKey,
      { tenantId: TENANT_ID, organizationId: ORG_ID, documentKind: 'quote', documentId: DOCUMENT_ID },
      { lockMode: LockMode.PESSIMISTIC_WRITE, disableIdentityMap: true },
    )
    expect(em.nativeUpdate).not.toHaveBeenCalled()
  })

  it('sets a removed key back to created', async () => {
    const em = buildEm(entry({ state: 'removed' }))
    await restoreDocumentCreationKey(em as never, { ...scope, documentKind: 'order', documentId: DOCUMENT_ID })
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      SalesDocumentCreationKey,
      { id: ENTRY_ID, tenantId: TENANT_ID, organizationId: ORG_ID, state: 'removed' },
      { state: 'created', updatedAt: expect.any(Date) },
    )
  })

  it('leaves a created key as it is', async () => {
    const em = buildEm(entry())
    await restoreDocumentCreationKey(em as never, { ...scope, documentKind: 'order', documentId: DOCUMENT_ID })
    expect(em.nativeUpdate).not.toHaveBeenCalled()
  })

  it('refuses to restore a retired key with 409 document_creation_key_retired', async () => {
    const em = buildEm(entry({ state: 'retired' }))
    await expect(restoreDocumentCreationKey(em as never, { ...scope, documentKind: 'order', documentId: DOCUMENT_ID }))
      .rejects.toMatchObject({ status: 409, body: { code: 'document_creation_key_retired' } })
    expect(em.nativeUpdate).not.toHaveBeenCalled()
  })
})
