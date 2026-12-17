/** @jest-environment node */

import { LockMode } from '@mikro-orm/core'
import { asValue, createContainer, InjectionMode } from 'awilix'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { SalesDocumentCreationKey } from '../../data/entities'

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

type RetireResult = { retired: true } | { retired: false; documentId: string }

type LedgerState = { documentKind: 'order' | 'quote'; documentId: string | null; state: 'created' | 'removed' | 'retired' }

function uniqueViolation() {
  return Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'sales_document_creation_keys_scope_key_unique' })
}

function buildHarness(existing: LedgerState | null, insertError: unknown = existing ? uniqueViolation() : null) {
  const transactions: string[] = []
  const tx = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    persist: jest.fn(),
    flush: jest.fn(async () => {
      if (insertError) throw insertError
    }),
    findOne: jest.fn(async () => (existing ? { id: ENTRY_ID, tenantId: TENANT_ID, organizationId: ORG_ID, ...existing } : null)),
    nativeUpdate: jest.fn(async () => 1),
  }
  const forked = {
    transactional: jest.fn(async <T>(work: (trx: typeof tx) => Promise<T>) => {
      transactions.push('tx')
      return work(tx)
    }),
  }
  const em = { fork: jest.fn(() => forked) }
  const container = createContainer({ injectionMode: InjectionMode.PROXY })
  container.register({ em: asValue(em) })
  const transactionalEm = { transactional: jest.fn() }
  const ctx = {
    container,
    auth: null,
    organizationScope: null,
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
    transactionalEm,
  } as unknown as CommandRuntimeContext
  return { ctx, tx, em, transactions, transactionalEm }
}

const input = { tenantId: TENANT_ID, organizationId: ORG_ID, creationKey: '  checkout:attempt-1 ', documentKind: 'order' as const }

describe('sales.documents.retire_creation_key', () => {
  let handler: CommandHandler<unknown, RetireResult>

  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../documentCreationKeys')
    handler = commandRegistry.get<unknown, RetireResult>('sales.documents.retire_creation_key') as CommandHandler<unknown, RetireResult>
    expect(handler).toBeTruthy()
  })

  beforeEach(() => jest.clearAllMocks())

  it('inserts a retired row with no document in its own transaction and answers retired', async () => {
    const harness = buildHarness(null)
    await expect(handler.execute(input, harness.ctx)).resolves.toEqual({ retired: true })
    expect(harness.tx.create).toHaveBeenCalledWith(SalesDocumentCreationKey, {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      creationKey: 'checkout:attempt-1',
      documentKind: 'order',
      documentId: null,
      state: 'retired',
    })
    expect(harness.transactions).toHaveLength(1)
    expect(harness.transactionalEm.transactional).not.toHaveBeenCalled()
    expect(harness.tx.findOne).not.toHaveBeenCalled()
  })

  it('returns the live document of the same kind without retiring it', async () => {
    const harness = buildHarness({ documentKind: 'order', documentId: DOCUMENT_ID, state: 'created' })
    await expect(handler.execute(input, harness.ctx)).resolves.toEqual({ retired: false, documentId: DOCUMENT_ID })
    expect(harness.transactions).toHaveLength(2)
    expect(harness.tx.findOne).toHaveBeenCalledWith(
      SalesDocumentCreationKey,
      { tenantId: TENANT_ID, organizationId: ORG_ID, creationKey: 'checkout:attempt-1' },
      { lockMode: LockMode.PESSIMISTIC_WRITE, disableIdentityMap: true },
    )
    expect(harness.tx.nativeUpdate).not.toHaveBeenCalled()
  })

  it('retires a removed key and keeps its document id', async () => {
    const harness = buildHarness({ documentKind: 'order', documentId: DOCUMENT_ID, state: 'removed' })
    await expect(handler.execute(input, harness.ctx)).resolves.toEqual({ retired: true })
    expect(harness.tx.nativeUpdate).toHaveBeenCalledWith(
      SalesDocumentCreationKey,
      { id: ENTRY_ID, tenantId: TENANT_ID, organizationId: ORG_ID, state: 'removed' },
      { state: 'retired', updatedAt: expect.any(Date) },
    )
  })

  it('answers an already retired key as retired without writing', async () => {
    const harness = buildHarness({ documentKind: 'order', documentId: null, state: 'retired' })
    await expect(handler.execute(input, harness.ctx)).resolves.toEqual({ retired: true })
    expect(harness.tx.nativeUpdate).not.toHaveBeenCalled()
  })

  it('refuses a key of the other kind with 409 document_creation_key_conflict and reports it', async () => {
    const harness = buildHarness({ documentKind: 'quote', documentId: DOCUMENT_ID, state: 'created' })
    await expect(handler.execute(input, harness.ctx)).rejects.toMatchObject({
      status: 409,
      body: { code: 'document_creation_key_conflict' },
    })
    expect(reportTelemetryError).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      code: 'sales.document_creation_key_conflict',
      attributes: { tenantId: TENANT_ID, organizationId: ORG_ID },
    }))
    expect(harness.tx.nativeUpdate).not.toHaveBeenCalled()
  })

  it('rethrows an insert failure that is not a key violation', async () => {
    const failure = new Error('connection reset')
    const harness = buildHarness(null, failure)
    await expect(handler.execute(input, harness.ctx)).rejects.toBe(failure)
    expect(harness.transactions).toHaveLength(1)
  })

  it('refuses a scope outside the caller tenant or organization before any write', async () => {
    const harness = buildHarness(null)
    const scoped = {
      ...harness.ctx,
      auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID },
    } as unknown as CommandRuntimeContext
    await expect(handler.execute({ ...input, tenantId: 'cccccccc-cccc-4ccc-8ccc-000000000000' }, scoped))
      .rejects.toMatchObject({ status: 403 })
    await expect(handler.execute({ ...input, organizationId: 'cccccccc-cccc-4ccc-8ccc-000000000001' }, scoped))
      .rejects.toMatchObject({ status: 403 })
    expect(harness.em.fork).not.toHaveBeenCalled()
  })

  it('fails with an internal error when the scope or the kind is missing', async () => {
    const harness = buildHarness(null)
    await expect(handler.execute({ ...input, organizationId: '' }, harness.ctx)).rejects.toThrow('[internal]')
    await expect(handler.execute({ ...input, documentKind: 'invoice' }, harness.ctx)).rejects.toThrow('[internal]')
    expect(harness.em.fork).not.toHaveBeenCalled()
  })
})
