/** @jest-environment node */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { inspect } from 'node:util'
import { asValue, createContainer, type AwilixContainer } from 'awilix'
import type { CommandLogMetadata, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

const mockIsTenantDataEncryptionEnabled = jest.fn<boolean, []>()
jest.mock('@open-mercato/shared/lib/encryption/toggles', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/toggles'),
  isTenantDataEncryptionEnabled: () => mockIsTenantDataEncryptionEnabled(),
}))

const mockEnsureEncryptionMapFields = jest.fn()
const mockInvalidateEncryptionMapScopes = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/maps', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/maps'),
  ensureEncryptionMapFields: (...args: unknown[]) => mockEnsureEncryptionMapFields(...args),
  invalidateEncryptionMapScopes: (...args: unknown[]) => mockInvalidateEncryptionMapScopes(...args),
}))

const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

const mockLockSummaryEpoch = jest.fn()
jest.mock('../../lib/emailThreadSummaryStore', () => ({
  lockSummaryEpoch: (...args: unknown[]) => mockLockSummaryEpoch(...args),
}))

const mockLockLiveEntityReference = jest.fn()
jest.mock('@open-mercato/shared/lib/entities/reference-lock', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/entities/reference-lock'),
  lockLiveEntityReference: (...args: unknown[]) => mockLockLiveEntityReference(...args),
}))

import { registerCommand } from '@open-mercato/shared/lib/commands'
import { isWorkflowSafeCommandId, listWorkflowSafeCommands } from '@open-mercato/shared/modules/workflows/safe-commands'
import { CustomerEmailThreadSummary } from '../../data/entities'
import type { EmailThreadSummaryCreateCommandInput } from '../../data/validators'
import '../../workflows'
import {
  createEmailThreadSummaryCommand,
  EMAIL_THREAD_SUMMARY_CREATE_COMMAND_ID,
  type EmailThreadSummaryCreateResult,
} from '../emailThreadSummaries'

const registeredCommandIds = (registerCommand as jest.Mock).mock.calls.map(([handler]) => (handler as { id: string }).id)

const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_TENANT_ID = '99999999-9999-4999-8999-999999999999'
const ORGANIZATION_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_ORGANIZATION_ID = '44444444-4444-4444-8444-444444444444'
const USER_ID = '11111111-1111-4111-8111-111111111111'
const ENTITY_ID = '55555555-5555-4555-8555-555555555555'
const SUMMARY_ID = '66666666-6666-4666-8666-666666666666'
const THREAD_KEY = 'thread-key-alpha'
const MESSAGE_SET_DIGEST = 'a'.repeat(64)
const SUMMARY_TEXT = 'ZXQ-MARKER the customer threatens to cancel the renewal unless pricing changes'
const SENTIMENT = 'negative'
const EXPECTED_EPOCH = 4
const SUMMARY_ENTITY_TYPE = 'customers:customer_email_thread_summary'

type TransactionRunner = (transactionEm: unknown) => Promise<unknown>

function buildInput(overrides: Partial<EmailThreadSummaryCreateCommandInput> = {}): EmailThreadSummaryCreateCommandInput {
  return {
    tenantId: TENANT_ID,
    organizationId: ORGANIZATION_ID,
    entityId: ENTITY_ID,
    threadKey: THREAD_KEY,
    messageSetDigest: MESSAGE_SET_DIGEST,
    locale: 'en',
    summary: SUMMARY_TEXT,
    sentiment: SENTIMENT,
    messageCount: 3,
    expectedEpoch: EXPECTED_EPOCH,
    ...overrides,
  }
}

function buildHarness() {
  const transactionEm = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: SUMMARY_ID, ...data })),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    insert: jest.fn(),
    insertMany: jest.fn(),
    upsert: jest.fn(),
    upsertMany: jest.fn(),
    nativeInsert: jest.fn(),
    execute: jest.fn(),
    getConnection: jest.fn(),
    getKysely: jest.fn(),
  }
  const connectionExecute = jest.fn(async (): Promise<Array<Record<string, unknown>>> => [])
  const forkedEm = {
    transactional: jest.fn(async (run: TransactionRunner) => run(transactionEm)),
    getConnection: jest.fn(() => ({ execute: connectionExecute })),
    create: jest.fn(),
    persist: jest.fn(),
    flush: jest.fn(),
    insert: jest.fn(),
    upsert: jest.fn(),
    nativeInsert: jest.fn(),
    execute: jest.fn(),
  }
  const rootEm = { fork: jest.fn(() => forkedEm) }
  const encryptionService = {
    getEncryptedFieldNames: jest.fn(async (): Promise<string[]> => ['summary']),
    invalidateMap: jest.fn(async () => undefined),
  }
  return { transactionEm, connectionExecute, forkedEm, rootEm, encryptionService }
}

type Harness = ReturnType<typeof buildHarness>

function buildContainer(harness: Harness, options: { withEncryptionService?: boolean } = {}): AwilixContainer {
  const container = createContainer()
  container.register({ em: asValue(harness.rootEm) })
  if (options.withEncryptionService) {
    container.register({ tenantEncryptionService: asValue(harness.encryptionService) })
  }
  return container
}

function buildCtx(container: AwilixContainer, overrides: Partial<CommandRuntimeContext> = {}): CommandRuntimeContext {
  return {
    container,
    auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORGANIZATION_ID },
    organizationScope: null,
    selectedOrganizationId: ORGANIZATION_ID,
    organizationIds: [ORGANIZATION_ID],
    ...overrides,
  } as unknown as CommandRuntimeContext
}

function execute(
  harness: Harness,
  options: {
    input?: Partial<EmailThreadSummaryCreateCommandInput>
    ctx?: Partial<CommandRuntimeContext>
    withEncryptionService?: boolean
  } = {},
): Promise<EmailThreadSummaryCreateResult> {
  const container = buildContainer(harness, { withEncryptionService: options.withEncryptionService })
  return Promise.resolve(createEmailThreadSummaryCommand.execute(buildInput(options.input), buildCtx(container, options.ctx)))
}

function expectNothingPersisted(harness: Harness): void {
  expect(harness.transactionEm.create).not.toHaveBeenCalled()
  expect(harness.transactionEm.persist).not.toHaveBeenCalled()
  expect(harness.transactionEm.flush).not.toHaveBeenCalled()
}

function postgresError(code: string, message: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(message), { code, ...extra })
}

async function captureRejection(run: Promise<unknown>): Promise<unknown> {
  try {
    await run
  } catch (error) {
    return error
  }
  throw new Error('[internal] expected the command to reject')
}

beforeEach(() => {
  mockIsTenantDataEncryptionEnabled.mockReset().mockReturnValue(false)
  mockEnsureEncryptionMapFields.mockReset().mockResolvedValue([])
  mockInvalidateEncryptionMapScopes.mockReset().mockResolvedValue(undefined)
  mockLockLiveEntityReference.mockReset().mockResolvedValue(true)
  mockLockSummaryEpoch.mockReset().mockResolvedValue(EXPECTED_EPOCH)
})

describe('customers.email_thread_summaries.create — registration', () => {
  it('registers under the documented command id', () => {
    expect(EMAIL_THREAD_SUMMARY_CREATE_COMMAND_ID).toBe('customers.email_thread_summaries.create')
    expect(createEmailThreadSummaryCommand.id).toBe(EMAIL_THREAD_SUMMARY_CREATE_COMMAND_ID)
    expect(registeredCommandIds).toContain(EMAIL_THREAD_SUMMARY_CREATE_COMMAND_ID)
  })
})

describe('customers.email_thread_summaries.create — insert under the epoch lock', () => {
  it('creates the row through create + persist + flush on the transaction em when the epoch matches', async () => {
    const harness = buildHarness()

    const result = await execute(harness)

    expect(result).toEqual({ id: SUMMARY_ID, inserted: true })
    expect(harness.rootEm.fork).toHaveBeenCalledTimes(1)
    expect(harness.forkedEm.transactional).toHaveBeenCalledTimes(1)
    expect(mockLockSummaryEpoch).toHaveBeenCalledTimes(1)
    expect(mockLockSummaryEpoch).toHaveBeenCalledWith(harness.transactionEm, TENANT_ID)

    expect(harness.transactionEm.create).toHaveBeenCalledTimes(1)
    expect(harness.transactionEm.create).toHaveBeenCalledWith(CustomerEmailThreadSummary, {
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      entityId: ENTITY_ID,
      threadKey: THREAD_KEY,
      messageSetDigest: MESSAGE_SET_DIGEST,
      locale: 'en',
      summary: SUMMARY_TEXT,
      sentiment: SENTIMENT,
      messageCount: 3,
    })
    const created = harness.transactionEm.create.mock.results[0].value
    expect(harness.transactionEm.persist).toHaveBeenCalledTimes(1)
    expect(harness.transactionEm.persist).toHaveBeenCalledWith(created)
    expect(harness.transactionEm.flush).toHaveBeenCalledTimes(1)

    const lockOrder = mockLockSummaryEpoch.mock.invocationCallOrder[0]
    const createOrder = harness.transactionEm.create.mock.invocationCallOrder[0]
    const persistOrder = harness.transactionEm.persist.mock.invocationCallOrder[0]
    const flushOrder = harness.transactionEm.flush.mock.invocationCallOrder[0]
    expect(lockOrder).toBeLessThan(createOrder)
    expect(createOrder).toBeLessThan(persistOrder)
    expect(persistOrder).toBeLessThan(flushOrder)
  })

  it('never writes through a raw insert, an upsert or the outer em', async () => {
    const harness = buildHarness()

    await execute(harness)

    expect(harness.transactionEm.insert).not.toHaveBeenCalled()
    expect(harness.transactionEm.insertMany).not.toHaveBeenCalled()
    expect(harness.transactionEm.upsert).not.toHaveBeenCalled()
    expect(harness.transactionEm.upsertMany).not.toHaveBeenCalled()
    expect(harness.transactionEm.nativeInsert).not.toHaveBeenCalled()
    expect(harness.transactionEm.execute).not.toHaveBeenCalled()
    expect(harness.transactionEm.getConnection).not.toHaveBeenCalled()
    expect(harness.transactionEm.getKysely).not.toHaveBeenCalled()
    expect(harness.forkedEm.create).not.toHaveBeenCalled()
    expect(harness.forkedEm.persist).not.toHaveBeenCalled()
    expect(harness.forkedEm.flush).not.toHaveBeenCalled()
    expect(harness.forkedEm.insert).not.toHaveBeenCalled()
    expect(harness.forkedEm.upsert).not.toHaveBeenCalled()
    expect(harness.forkedEm.nativeInsert).not.toHaveBeenCalled()
    expect(harness.forkedEm.execute).not.toHaveBeenCalled()
  })

  it('persists nothing and answers stale when the customer was deleted or merged away', async () => {
    const harness = buildHarness()
    mockLockLiveEntityReference.mockResolvedValue(false)

    expect(await execute(harness)).toEqual({ id: null, inserted: false, reason: 'stale' })
    expect(mockLockLiveEntityReference).toHaveBeenCalledWith(
      harness.transactionEm,
      { entityId: 'customers:customer_entity', recordId: ENTITY_ID, tenantId: TENANT_ID, organizationId: ORGANIZATION_ID },
      expect.any(Function),
    )
    expectNothingPersisted(harness)
  })

  it.each([EXPECTED_EPOCH + 1, EXPECTED_EPOCH - 1, 0])(
    'persists nothing and answers stale when the locked epoch is %s instead of the expected one',
    async (currentEpoch) => {
      const harness = buildHarness()
      mockLockSummaryEpoch.mockResolvedValue(currentEpoch)

      const result = await execute(harness)

      expect(result).toEqual({ id: null, inserted: false, reason: 'stale' })
      expect(harness.forkedEm.transactional).toHaveBeenCalledTimes(1)
      expectNothingPersisted(harness)
    },
  )

  it('rejects an input that fails the command schema before touching the database', async () => {
    const harness = buildHarness()

    await expect(execute(harness, { input: { messageSetDigest: 'not-a-hash' } })).rejects.toMatchObject({ name: 'ZodError' })
    await expect(execute(harness, { input: { messageCount: 13 } })).rejects.toMatchObject({ name: 'ZodError' })

    expect(harness.rootEm.fork).not.toHaveBeenCalled()
    expect(harness.forkedEm.transactional).not.toHaveBeenCalled()
  })
})

describe('customers.email_thread_summaries.create — database errors', () => {
  it('answers a lost race without a reason when the transaction raises a unique violation', async () => {
    const harness = buildHarness()
    harness.forkedEm.transactional.mockRejectedValueOnce(
      postgresError('23505', 'duplicate key value violates unique constraint "customer_email_thread_summaries_key_uq"'),
    )

    const result = await execute(harness)

    expect(result).toEqual({ id: null, inserted: false })
    expect(result).not.toHaveProperty('reason')
  })

  it('answers a lost race when the unique violation surfaces from the flush inside the transaction', async () => {
    const harness = buildHarness()
    harness.transactionEm.flush.mockRejectedValueOnce(postgresError('23505', 'duplicate key value'))

    const result = await execute(harness)

    expect(result).toEqual({ id: null, inserted: false })
    expect(result).not.toHaveProperty('reason')
  })

  it.each(['40001', '40P01', '55P03'])('answers stale for the contention code %s', async (code) => {
    const harness = buildHarness()
    harness.forkedEm.transactional.mockRejectedValueOnce(postgresError(code, 'contention'))

    const result = await execute(harness)

    expect(result).toEqual({ id: null, inserted: false, reason: 'stale' })
  })

  it('rethrows an aborted transaction as a store failure, so it reaches error reporting', async () => {
    const harness = buildHarness()
    harness.forkedEm.transactional.mockRejectedValueOnce(postgresError('25P02', 'current transaction is aborted'))

    const rejection = await captureRejection(execute(harness))

    expect(rejection).toBeInstanceOf(Error)
    const failure = rejection as Error & { code?: string }
    expect(failure.message).toBe('[internal] email_thread_summary_insert_failed')
    expect(failure.code).toBe('25P02')
  })

  it('rethrows any other failure as a fixed internal error that carries only the code', async () => {
    const harness = buildHarness()
    const driverError = postgresError(
      '23514',
      `new row for relation "customer_email_thread_summaries" violates check constraint: ${SUMMARY_TEXT}`,
      {
        detail: `Failing row contains (${SUMMARY_ID}, ${SUMMARY_TEXT}, ${SENTIMENT}).`,
        parameters: [SUMMARY_TEXT, SENTIMENT],
        query: `insert into "customer_email_thread_summaries" ("summary") values ('${SUMMARY_TEXT}')`,
      },
    )
    harness.transactionEm.flush.mockRejectedValueOnce(driverError)

    const rejection = await captureRejection(execute(harness))

    expect(rejection).toBeInstanceOf(Error)
    expect(rejection).not.toBe(driverError)
    const failure = rejection as Error & { code?: unknown; cause?: unknown }
    expect(failure.message).toBe('[internal] email_thread_summary_insert_failed')
    expect(failure.code).toBe('23514')
    expect(failure.cause).toBeUndefined()
    expect(Object.keys(failure)).toEqual(['code'])
    expect(failure.message).not.toContain(SUMMARY_TEXT)
    expect(failure.stack ?? '').not.toContain(SUMMARY_TEXT)
    expect(JSON.stringify({ ...failure })).not.toContain(SUMMARY_TEXT)
    expect(inspect(failure, { depth: null, showHidden: true })).not.toContain(SUMMARY_TEXT)
    expect(inspect(failure, { depth: null, showHidden: true })).not.toContain('ZXQ-MARKER')
  })

  it('marks the code as unknown when the failure carries none', async () => {
    const harness = buildHarness()
    harness.forkedEm.transactional.mockRejectedValueOnce(new Error(`connection lost while writing ${SUMMARY_TEXT}`))

    const rejection = await captureRejection(execute(harness))

    const failure = rejection as Error & { code?: unknown }
    expect(failure.message).toBe('[internal] email_thread_summary_insert_failed')
    expect(failure.code).toBe('unknown')
    expect(inspect(failure, { depth: null, showHidden: true })).not.toContain(SUMMARY_TEXT)
  })
})

describe('customers.email_thread_summaries.create — encryption map self-heal', () => {
  it('proceeds without consulting the encryption service when tenant encryption is disabled', async () => {
    const harness = buildHarness()
    mockIsTenantDataEncryptionEnabled.mockReturnValue(false)

    const result = await execute(harness, { withEncryptionService: true })

    expect(result).toEqual({ id: SUMMARY_ID, inserted: true })
    expect(harness.encryptionService.getEncryptedFieldNames).not.toHaveBeenCalled()
    expect(harness.connectionExecute).not.toHaveBeenCalled()
    expect(mockEnsureEncryptionMapFields).not.toHaveBeenCalled()
  })

  it('proceeds when the encryption service is not registered', async () => {
    const harness = buildHarness()
    mockIsTenantDataEncryptionEnabled.mockReturnValue(true)

    const result = await execute(harness, { withEncryptionService: false })

    expect(result).toEqual({ id: SUMMARY_ID, inserted: true })
    expect(harness.connectionExecute).not.toHaveBeenCalled()
    expect(mockEnsureEncryptionMapFields).not.toHaveBeenCalled()
  })

  it('proceeds without a self-heal when the map already covers summary', async () => {
    const harness = buildHarness()
    mockIsTenantDataEncryptionEnabled.mockReturnValue(true)
    harness.encryptionService.getEncryptedFieldNames.mockResolvedValue(['summary'])

    const result = await execute(harness, { withEncryptionService: true })

    expect(result).toEqual({ id: SUMMARY_ID, inserted: true })
    expect(harness.encryptionService.getEncryptedFieldNames).toHaveBeenCalledTimes(1)
    expect(harness.encryptionService.getEncryptedFieldNames).toHaveBeenCalledWith(
      SUMMARY_ENTITY_TYPE,
      TENANT_ID,
      ORGANIZATION_ID,
      { ignoreRuntimeHealth: true, em: harness.forkedEm },
    )
    expect(harness.connectionExecute).not.toHaveBeenCalled()
    expect(mockEnsureEncryptionMapFields).not.toHaveBeenCalled()
  })

  it('proceeds without a self-heal when the tenant has no active encryption maps at all', async () => {
    const harness = buildHarness()
    mockIsTenantDataEncryptionEnabled.mockReturnValue(true)
    harness.encryptionService.getEncryptedFieldNames.mockResolvedValue([])
    harness.connectionExecute.mockResolvedValue([])

    const result = await execute(harness, { withEncryptionService: true })

    expect(result).toEqual({ id: SUMMARY_ID, inserted: true })
    expect(harness.connectionExecute).toHaveBeenCalledTimes(1)
    expect(harness.connectionExecute).toHaveBeenCalledWith(expect.stringContaining('"encryption_maps"'), [
      TENANT_ID,
      ORGANIZATION_ID,
    ])
    expect(mockEnsureEncryptionMapFields).not.toHaveBeenCalled()
  })

  it('materializes a missing map for the summary field, invalidates it and then inserts', async () => {
    const harness = buildHarness()
    const materializedScopes = [{ entityId: SUMMARY_ENTITY_TYPE, tenantId: TENANT_ID, organizationId: ORGANIZATION_ID }]
    mockIsTenantDataEncryptionEnabled.mockReturnValue(true)
    harness.encryptionService.getEncryptedFieldNames.mockResolvedValueOnce([]).mockResolvedValueOnce(['summary'])
    harness.connectionExecute.mockResolvedValue([{ exists: 1 }])
    mockEnsureEncryptionMapFields.mockResolvedValue(materializedScopes)

    const result = await execute(harness, { withEncryptionService: true })

    expect(result).toEqual({ id: SUMMARY_ID, inserted: true })
    expect(mockEnsureEncryptionMapFields).toHaveBeenCalledTimes(1)
    expect(mockEnsureEncryptionMapFields).toHaveBeenCalledWith(harness.forkedEm, {
      entityId: SUMMARY_ENTITY_TYPE,
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      fields: [{ field: 'summary' }],
    })
    expect(mockInvalidateEncryptionMapScopes).toHaveBeenCalledWith(harness.encryptionService, materializedScopes)
    expect(harness.encryptionService.getEncryptedFieldNames).toHaveBeenCalledTimes(2)
    expect(mockEnsureEncryptionMapFields.mock.invocationCallOrder[0]).toBeLessThan(
      harness.forkedEm.transactional.mock.invocationCallOrder[0],
    )
    expect(harness.transactionEm.flush).toHaveBeenCalledTimes(1)
  })

  it('refuses with encryption_unavailable and opens no transaction when the map still cannot be verified', async () => {
    const harness = buildHarness()
    mockIsTenantDataEncryptionEnabled.mockReturnValue(true)
    harness.encryptionService.getEncryptedFieldNames.mockResolvedValue([])
    harness.connectionExecute.mockResolvedValue([{ exists: 1 }])
    mockEnsureEncryptionMapFields.mockResolvedValue([
      { entityId: SUMMARY_ENTITY_TYPE, tenantId: TENANT_ID, organizationId: ORGANIZATION_ID },
    ])

    const result = await execute(harness, { withEncryptionService: true })

    expect(result).toEqual({ id: null, inserted: false, reason: 'encryption_unavailable' })
    expect(mockEnsureEncryptionMapFields).toHaveBeenCalledTimes(1)
    expect(harness.forkedEm.transactional).not.toHaveBeenCalled()
    expect(mockLockSummaryEpoch).not.toHaveBeenCalled()
    expectNothingPersisted(harness)
  })

  it('refuses with encryption_unavailable and opens no transaction when the self-heal itself fails', async () => {
    const harness = buildHarness()
    mockIsTenantDataEncryptionEnabled.mockReturnValue(true)
    harness.encryptionService.getEncryptedFieldNames.mockResolvedValue([])
    harness.connectionExecute.mockResolvedValue([{ exists: 1 }])
    mockEnsureEncryptionMapFields.mockRejectedValue(
      Object.assign(new Error('permission denied for table encryption_maps'), { code: '42501' }),
    )

    const result = await execute(harness, { withEncryptionService: true })

    expect(result).toEqual({ id: null, inserted: false, reason: 'encryption_unavailable' })
    expect(mockReportError).toHaveBeenCalledTimes(1)
    expect(mockReportError).toHaveBeenCalledWith(new Error('[internal] email_thread_summary_encryption_map_failed'), {
      module: 'customers',
      code: 'customers.email_thread_summary_encryption_map_failed',
      attributes: { errorName: 'Error', code: '42501' },
    })
    expect(harness.forkedEm.transactional).not.toHaveBeenCalled()
    expectNothingPersisted(harness)
  })
})

describe('customers.email_thread_summaries.create — scope enforcement', () => {
  it('rejects a context authenticated for another tenant', async () => {
    const harness = buildHarness()

    await expect(
      execute(harness, { ctx: { auth: { sub: USER_ID, tenantId: OTHER_TENANT_ID, orgId: ORGANIZATION_ID } as CommandRuntimeContext['auth'] } }),
    ).rejects.toMatchObject({ status: 403 })

    expect(harness.rootEm.fork).not.toHaveBeenCalled()
    expect(harness.forkedEm.transactional).not.toHaveBeenCalled()
  })

  it('rejects a context whose selected organization differs from the target', async () => {
    const harness = buildHarness()

    await expect(
      execute(harness, {
        ctx: {
          auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: OTHER_ORGANIZATION_ID } as CommandRuntimeContext['auth'],
          selectedOrganizationId: OTHER_ORGANIZATION_ID,
          organizationIds: [OTHER_ORGANIZATION_ID],
        },
      }),
    ).rejects.toMatchObject({ status: 403 })

    expect(harness.rootEm.fork).not.toHaveBeenCalled()
    expect(harness.forkedEm.transactional).not.toHaveBeenCalled()
  })

  it('rejects a resolved organization scope that does not allow the target organization', async () => {
    const harness = buildHarness()

    await expect(
      execute(harness, {
        ctx: {
          organizationScope: {
            tenantId: TENANT_ID,
            selectedId: OTHER_ORGANIZATION_ID,
            allowedIds: [OTHER_ORGANIZATION_ID],
            filterIds: [OTHER_ORGANIZATION_ID],
          } as CommandRuntimeContext['organizationScope'],
        },
      }),
    ).rejects.toMatchObject({ status: 403 })

    expect(harness.forkedEm.transactional).not.toHaveBeenCalled()
  })

  it('accepts a resolved organization scope that allows the target organization', async () => {
    const harness = buildHarness()

    const result = await execute(harness, {
      ctx: {
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: ORGANIZATION_ID,
          allowedIds: [ORGANIZATION_ID],
          filterIds: [ORGANIZATION_ID],
        } as CommandRuntimeContext['organizationScope'],
      },
    })

    expect(result).toEqual({ id: SUMMARY_ID, inserted: true })
  })
})

describe('customers.email_thread_summaries.create — result and audit log hygiene', () => {
  const ctx = buildCtx(createContainer())

  async function buildLog(result: EmailThreadSummaryCreateResult): Promise<CommandLogMetadata | null | undefined> {
    const builder = createEmailThreadSummaryCommand.buildLog
    if (!builder) throw new Error('[internal] the command must define buildLog')
    return builder({ input: buildInput(), result, ctx, snapshots: {} })
  }

  it('never returns the summary or the sentiment from execute', async () => {
    const harness = buildHarness()

    const result = await execute(harness)

    expect(Object.keys(result).sort()).toEqual(['id', 'inserted'])
    expect(result).not.toHaveProperty('summary')
    expect(result).not.toHaveProperty('sentiment')
    expect(JSON.stringify(result)).not.toContain(SUMMARY_TEXT)
    expect(JSON.stringify(result)).not.toContain(SENTIMENT)
  })

  it.each<EmailThreadSummaryCreateResult>([
    { id: null, inserted: false },
    { id: null, inserted: false, reason: 'stale' },
    { id: null, inserted: false, reason: 'encryption_unavailable' },
  ])('skips the audit log for the non-inserted result %j', async (result) => {
    expect(await buildLog(result)).toEqual({ skipLog: true })
  })

  it('writes a non-replayable, ids-only audit entry for an inserted summary', async () => {
    const metadata = await buildLog({ id: SUMMARY_ID, inserted: true })

    expect(metadata).toMatchObject({
      resourceKind: 'customers.email_thread_summary',
      resourceId: SUMMARY_ID,
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      replayable: false,
    })
    expect(metadata?.skipLog).not.toBe(true)
    expect(metadata?.snapshotAfter).toEqual({
      id: SUMMARY_ID,
      entityId: ENTITY_ID,
      threadKey: THREAD_KEY,
      messageCount: 3,
    })
    expect(metadata).not.toHaveProperty('snapshotBefore')
    const serialized = JSON.stringify(metadata)
    expect(serialized).not.toContain(SUMMARY_TEXT)
    expect(serialized).not.toContain('ZXQ-MARKER')
    expect(serialized).not.toContain(SENTIMENT)
  })

  it('declares no undo, redo or snapshot capture that could retain the summary', () => {
    expect(createEmailThreadSummaryCommand.undo).toBeUndefined()
    expect(createEmailThreadSummaryCommand.captureAfter).toBeUndefined()
    expect(Reflect.get(createEmailThreadSummaryCommand, 'prepare')).toBeUndefined()
    expect(Reflect.get(createEmailThreadSummaryCommand, 'redo')).toBeUndefined()
  })
})

describe('customers.email_thread_summaries.create — absent from every safe-command allowlist', () => {
  const packagesRoot = resolve(__dirname, '..', '..', '..', '..', '..', '..')
  const workspaceRoot = resolve(packagesRoot, '..')
  const COMMAND_ID = 'customers.email_thread_summaries.create'
  const COMMAND_ID_CONSTANT = 'EMAIL_THREAD_SUMMARY_CREATE_COMMAND_ID'
  const SOURCE_FILE = /\.(ts|tsx|mts|cts|js|mjs|cjs|json)$/
  const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/

  const requiredAllowlistSources = [
    'packages/shared/src/modules/workflows/safe-commands.ts',
    'packages/core/src/modules/workflows/lib/workflow-command-enablement.ts',
    'packages/core/src/modules/workflows/lib/activity-executor.ts',
    'packages/core/src/modules/customers/workflows.ts',
    'packages/core/src/modules/customers/ai-agents.ts',
    'packages/core/src/modules/customers/ai-tools.ts',
    'packages/core/src/modules/messages/lib/actions.ts',
    'packages/scheduler/src/modules/scheduler/lib/scheduler-safe-commands.ts',
  ]
  const optionalAllowlistSources = [
    'packages/enterprise/src/modules/agent_orchestrator/lib/runtime/actionVocabulary.ts',
  ]

  function listDirectories(directory: string): string[] {
    if (!existsSync(directory)) return []
    return readdirSync(directory)
      .map((entry) => join(directory, entry))
      .filter((entry) => statSync(entry).isDirectory())
  }

  function listSourceFiles(directory: string, recursive: boolean): string[] {
    if (!existsSync(directory)) return []
    const files: string[] = []
    for (const entry of readdirSync(directory)) {
      if (entry === '__tests__' || entry === '__integration__' || entry === 'node_modules') continue
      const full = join(directory, entry)
      const stats = statSync(full)
      if (stats.isDirectory()) {
        if (recursive) files.push(...listSourceFiles(full, true))
        continue
      }
      if (SOURCE_FILE.test(entry) && !TEST_FILE.test(entry)) files.push(full)
    }
    return files
  }

  function toRepoRelative(file: string): string {
    return relative(workspaceRoot, file).split('\\').join('/')
  }

  function mentionsCommand(file: string): boolean {
    const source = readFileSync(file, 'utf8')
    return source.includes(COMMAND_ID) || source.includes(COMMAND_ID_CONSTANT)
  }

  const moduleDirectories = [packagesRoot, join(workspaceRoot, 'apps')]
    .flatMap((root) => listDirectories(root))
    .flatMap((workspace) => listDirectories(join(workspace, 'src', 'modules')))

  it('is not a workflow UPDATE_ENTITY candidate, which is also the agent action vocabulary', () => {
    const workflowSafeCommandIds = listWorkflowSafeCommands().map((definition) => definition.commandId)

    expect(workflowSafeCommandIds).toEqual(expect.arrayContaining(['customers.deals.update']))
    expect(workflowSafeCommandIds).not.toContain(COMMAND_ID)
    expect(workflowSafeCommandIds.filter((commandId) => commandId.includes('email_thread_summar'))).toEqual([])
    expect(isWorkflowSafeCommandId(COMMAND_ID)).toBe(false)
  })

  it.each(requiredAllowlistSources)('is not named in %s', (file) => {
    const full = join(workspaceRoot, file)

    expect(existsSync(full)).toBe(true)
    expect(mentionsCommand(full)).toBe(false)
  })

  it('is not named in the optional allowlist sources that are present', () => {
    const present = optionalAllowlistSources.map((file) => join(workspaceRoot, file)).filter((file) => existsSync(file))

    expect(present.filter(mentionsCommand).map(toRepoRelative)).toEqual([])
  })

  it('is not named in any module-root declaration file or AI tool pack of any workspace', () => {
    const declarationFiles = moduleDirectories.flatMap((moduleDirectory) => [
      ...listSourceFiles(moduleDirectory, false),
      ...listSourceFiles(join(moduleDirectory, 'ai-tools'), true),
      ...listSourceFiles(join(moduleDirectory, 'ai-agents'), true),
    ])

    expect(moduleDirectories.length).toBeGreaterThan(20)
    expect(declarationFiles.map(toRepoRelative)).toEqual(
      expect.arrayContaining([
        'packages/core/src/modules/customers/workflows.ts',
        'packages/core/src/modules/sales/workflows.ts',
        'packages/core/src/modules/catalog/workflows.ts',
        'packages/core/src/modules/customers/ai-agents.ts',
      ]),
    )
    expect(declarationFiles.filter(mentionsCommand).map(toRepoRelative)).toEqual([])
  })

  it('is not named anywhere in the scheduler package', () => {
    const schedulerFiles = listSourceFiles(join(packagesRoot, 'scheduler', 'src'), true)

    expect(schedulerFiles.length).toBeGreaterThan(5)
    expect(schedulerFiles.filter(mentionsCommand).map(toRepoRelative)).toEqual([])
  })

  it('is referenced inside the customers module only by the command itself and its route', () => {
    const customersFiles = listSourceFiles(join(packagesRoot, 'core', 'src', 'modules', 'customers'), true)

    expect(customersFiles.filter(mentionsCommand).map(toRepoRelative).sort()).toEqual([
      'packages/core/src/modules/customers/api/interactions/[id]/thread-summary/route.ts',
      'packages/core/src/modules/customers/commands/emailThreadSummaries.ts',
    ])
  })
})
