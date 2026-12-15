import { randomUUID } from 'crypto'
import { PhoneCall, PhoneCallTranscriptVersion } from '@open-mercato/core/modules/phone_calls/data/entities'

const emitPhoneCallsEventMock = jest.fn(async () => {})

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/phone_calls/events', () => ({
  emitPhoneCallsEvent: (...args: unknown[]) => emitPhoneCallsEventMock(...args),
}))

import {
  computeTranscriptContentHash,
  eraseTranscriptsCommand,
  normalizeTranscriptSegments,
  recordTranscriptCommand,
} from '@open-mercato/core/modules/phone_calls/commands/transcripts'
import { recordTranscriptSchema } from '@open-mercato/core/modules/phone_calls/data/validators'

const tenantId = '22222222-2222-4222-8222-222222222222'
const organizationId = '33333333-3333-4333-8333-333333333333'
const otherTenantId = '55555555-5555-4555-8555-555555555555'
const userId = '44444444-4444-4444-8444-444444444444'
const phoneCallId = '66666666-6666-4666-8666-666666666666'

type Row = Record<string, unknown> & { id: string }

function matches(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (value === null) return row[key] === null || row[key] === undefined
    return row[key] === value
  })
}

function createFakeEm() {
  const calls: Row[] = [{
    id: phoneCallId,
    tenantId,
    organizationId,
    deletedAt: null,
    activeTranscriptVersionId: null,
    __entity: PhoneCall,
  }]
  const versions: Row[] = []
  const pending: Row[] = []
  const lockModes: unknown[] = []
  const em: Record<string, unknown> = {
    fork() {
      return em
    },
    async findOne(entity: unknown, where: Record<string, unknown>, options?: { lockMode?: unknown }) {
      if (entity === PhoneCall) {
        lockModes.push(options?.lockMode)
        return calls.find((row) => matches(row, where)) ?? null
      }
      if (entity === PhoneCallTranscriptVersion) return versions.find((row) => matches(row, where)) ?? null
      return null
    },
    async find(entity: unknown, where: Record<string, unknown>) {
      if (entity !== PhoneCallTranscriptVersion) return []
      return versions.filter((row) => matches(row, where))
    },
    create(entity: unknown, data: Record<string, unknown>) {
      return { id: randomUUID(), deletedAt: null, __entity: entity, ...data } as Row
    },
    persist(row: Row) {
      pending.push(row)
    },
    async nativeDelete(entity: unknown, where: Record<string, unknown>) {
      if (entity !== PhoneCallTranscriptVersion) return 0
      let removed = 0
      for (let index = versions.length - 1; index >= 0; index -= 1) {
        if (matches(versions[index], where)) {
          versions.splice(index, 1)
          removed += 1
        }
      }
      return removed
    },
    async flush() {
      while (pending.length) {
        const row = pending.shift() as Row
        if (row.__entity === PhoneCallTranscriptVersion && !versions.includes(row)) versions.push(row)
      }
    },
    async begin() {},
    async commit() {},
    async rollback() {},
  }
  return { em, calls, versions, lockModes }
}

function createCtx(em: Record<string, unknown>, scopeTenantId = tenantId) {
  return {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        throw new Error(`[internal] unexpected dependency: ${name}`)
      },
    } as never,
    auth: { sub: userId, tenantId: scopeTenantId, orgId: organizationId } as never,
    organizationScope: null,
    selectedOrganizationId: organizationId,
    organizationIds: [organizationId],
  }
}

function recordInput(overrides: Record<string, unknown> = {}) {
  return {
    tenantId,
    organizationId,
    phoneCallId,
    providerKey: 'voice-agent',
    language: 'en',
    segments: [
      { role: 'agent', speaker: 'Agent', startSec: 0, endSec: 2.5, text: 'Hello, how can I help?' },
      { role: 'caller', startSec: 3, text: 'I need to change my order.' },
    ],
    metadata: { model: 'demo' },
    ...overrides,
  }
}

function logEntryFor(log: Record<string, unknown>) {
  return {
    commandPayload: { __redoInput: log.redoInput, ...(log.payload as Record<string, unknown>) },
    snapshotAfter: log.snapshotAfter,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe('phone_calls.transcript.record', () => {
  it('writes version 1, moves the active pointer under a row lock and emits ids only', async () => {
    const { em, calls, versions, lockModes } = createFakeEm()
    const result = await recordTranscriptCommand.execute(recordInput(), createCtx(em))

    expect(result).toMatchObject({ version: 1, created: true, previousActiveVersionId: null })
    expect(versions).toHaveLength(1)
    expect(versions[0]).toMatchObject({
      id: result.versionId,
      version: 1,
      segmentCount: 2,
      text: 'Hello, how can I help?\nI need to change my order.',
      providerKey: 'voice-agent',
      language: 'en',
    })
    expect(calls[0].activeTranscriptVersionId).toBe(result.versionId)
    expect(lockModes.length).toBeGreaterThan(0)
    expect(lockModes.every((mode) => mode !== undefined)).toBe(true)

    expect(emitPhoneCallsEventMock).toHaveBeenCalledWith('phone_calls.transcript.recorded', {
      phoneCallId,
      versionId: result.versionId,
      version: 1,
      providerKey: 'voice-agent',
      segmentCount: 2,
      tenantId,
      organizationId,
    })
  })

  it('treats identical content as a no-op and new content as the next version', async () => {
    const { em, calls, versions } = createFakeEm()
    const ctx = createCtx(em)
    const first = await recordTranscriptCommand.execute(recordInput(), ctx)
    emitPhoneCallsEventMock.mockClear()

    const same = await recordTranscriptCommand.execute(recordInput({ metadata: { model: 'other' } }), ctx)
    expect(same).toMatchObject({ versionId: first.versionId, version: 1, created: false })
    expect(versions).toHaveLength(1)
    expect(emitPhoneCallsEventMock).not.toHaveBeenCalled()

    const second = await recordTranscriptCommand.execute(
      recordInput({ segments: [{ role: 'caller', startSec: 0, text: 'Different words.' }] }),
      ctx,
    )
    expect(second).toMatchObject({ version: 2, created: true, previousActiveVersionId: first.versionId })
    expect(versions).toHaveLength(2)
    expect(calls[0].activeTranscriptVersionId).toBe(second.versionId)
  })

  it('keeps the provider text when one is sent', async () => {
    const { em, versions } = createFakeEm()
    await recordTranscriptCommand.execute(recordInput({ text: 'Provider supplied text' }), createCtx(em))
    expect(versions[0].text).toBe('Provider supplied text')
  })

  it('fails with a not-found error for an unknown call', async () => {
    const { em } = createFakeEm()
    await expect(
      recordTranscriptCommand.execute(recordInput({ phoneCallId: randomUUID() }), createCtx(em)),
    ).rejects.toMatchObject({ status: 404 })
  })

  it('refuses a write outside the caller tenant', async () => {
    const { em, versions } = createFakeEm()
    await expect(recordTranscriptCommand.execute(recordInput(), createCtx(em, otherTenantId))).rejects.toBeTruthy()
    expect(versions).toHaveLength(0)
  })

  it('keeps transcript content out of the audit entry and the redo input', async () => {
    const { em } = createFakeEm()
    const ctx = createCtx(em)
    const input = recordInput()
    const result = await recordTranscriptCommand.execute(input, ctx)
    const log = await recordTranscriptCommand.buildLog!({ input: recordTranscriptSchema.parse(input), result, ctx, snapshots: {} })

    const serialized = JSON.stringify(log)
    expect(serialized).not.toContain('change my order')
    expect(serialized).not.toContain('Hello, how can I help')
    expect(log).toMatchObject({
      resourceKind: 'phone_calls.phone_call',
      resourceId: phoneCallId,
      replayable: true,
      redoInput: { phoneCallId, tenantId, organizationId },
      snapshotAfter: { phoneCallId, versionId: result.versionId, version: 1, previousActiveVersionId: null },
    })

    const noop = await recordTranscriptCommand.execute(input, ctx)
    const noopLog = await recordTranscriptCommand.buildLog!({ input: recordTranscriptSchema.parse(input), result: noop, ctx, snapshots: {} })
    expect(noopLog).toMatchObject({ replayable: false })
  })

  it('undo soft-deletes the new version and restores the previous pointer, redo restores it', async () => {
    const { em, calls, versions } = createFakeEm()
    const ctx = createCtx(em)
    const first = await recordTranscriptCommand.execute(recordInput(), ctx)
    const secondInput = recordInput({ segments: [{ role: 'caller', startSec: 0, text: 'Second take.' }] })
    const second = await recordTranscriptCommand.execute(secondInput, ctx)
    const log = await recordTranscriptCommand.buildLog!({
      input: recordTranscriptSchema.parse(secondInput),
      result: second,
      ctx,
      snapshots: {},
    })
    const logEntry = logEntryFor(log as Record<string, unknown>)

    await recordTranscriptCommand.undo!({ input: recordTranscriptSchema.parse(secondInput), ctx, logEntry })
    expect(calls[0].activeTranscriptVersionId).toBe(first.versionId)
    expect(versions.find((row) => row.id === second.versionId)?.deletedAt).toBeInstanceOf(Date)

    const redone = await recordTranscriptCommand.redo!({ input: recordTranscriptSchema.parse(secondInput), ctx, logEntry })
    expect(redone).toMatchObject({ versionId: second.versionId, created: true })
    expect(calls[0].activeTranscriptVersionId).toBe(second.versionId)
    expect(versions.find((row) => row.id === second.versionId)?.deletedAt).toBeNull()

    const third = await recordTranscriptCommand.execute(
      recordInput({ segments: [{ role: 'caller', startSec: 0, text: 'Third take.' }] }),
      ctx,
    )
    expect(third.version).toBe(3)
  })

  it('numbers past an undone version so the unique version index never collides', async () => {
    const { em } = createFakeEm()
    const ctx = createCtx(em)
    const firstInput = recordInput()
    const first = await recordTranscriptCommand.execute(firstInput, ctx)
    const log = await recordTranscriptCommand.buildLog!({ input: recordTranscriptSchema.parse(firstInput), result: first, ctx, snapshots: {} })
    await recordTranscriptCommand.undo!({ input: recordTranscriptSchema.parse(firstInput), ctx, logEntry: logEntryFor(log as Record<string, unknown>) })

    const again = await recordTranscriptCommand.execute(firstInput, ctx)
    expect(again).toMatchObject({ version: 2, created: true })
  })

  it('undo after an erase is a no-op', async () => {
    const { em, calls, versions } = createFakeEm()
    const ctx = createCtx(em)
    const input = recordInput()
    const result = await recordTranscriptCommand.execute(input, ctx)
    const log = await recordTranscriptCommand.buildLog!({ input: recordTranscriptSchema.parse(input), result, ctx, snapshots: {} })
    await eraseTranscriptsCommand.execute({ tenantId, organizationId, phoneCallId }, ctx)

    await recordTranscriptCommand.undo!({ input: recordTranscriptSchema.parse(input), ctx, logEntry: logEntryFor(log as Record<string, unknown>) })
    expect(versions).toHaveLength(0)
    expect(calls[0].activeTranscriptVersionId).toBeNull()
  })
})

describe('phone_calls.transcript.erase', () => {
  it('hard-deletes every version, clears the pointer and emits the count', async () => {
    const { em, calls, versions } = createFakeEm()
    const ctx = createCtx(em)
    await recordTranscriptCommand.execute(recordInput(), ctx)
    await recordTranscriptCommand.execute(recordInput({ segments: [{ role: 'caller', startSec: 0, text: 'Again.' }] }), ctx)
    emitPhoneCallsEventMock.mockClear()

    const result = await eraseTranscriptsCommand.execute({ tenantId, organizationId, phoneCallId }, ctx)
    expect(result).toEqual({ phoneCallId, versionCount: 2 })
    expect(versions).toHaveLength(0)
    expect(calls[0].activeTranscriptVersionId).toBeNull()
    expect(emitPhoneCallsEventMock).toHaveBeenCalledWith('phone_calls.transcript.erased', {
      phoneCallId,
      versionCount: 2,
      tenantId,
      organizationId,
    })

    const log = await eraseTranscriptsCommand.buildLog!({
      input: { tenantId, organizationId, phoneCallId },
      result,
      ctx,
      snapshots: {},
    })
    expect(log).toMatchObject({ replayable: false, resourceId: phoneCallId })
    expect(eraseTranscriptsCommand.undo).toBeUndefined()
  })

  it('fails with a not-found error for an unknown call', async () => {
    const { em } = createFakeEm()
    await expect(
      eraseTranscriptsCommand.execute({ tenantId, organizationId, phoneCallId: randomUUID() }, createCtx(em)),
    ).rejects.toMatchObject({ status: 404 })
  })
})

describe('transcript content hash', () => {
  it('is stable for equal segments and sensitive to any change', () => {
    const segments = normalizeTranscriptSegments(recordTranscriptSchema.parse(recordInput()).segments)
    const again = normalizeTranscriptSegments(recordTranscriptSchema.parse(recordInput()).segments)
    expect(computeTranscriptContentHash(segments)).toBe(computeTranscriptContentHash(again))
    const changed = segments.map((segment, index) => (index === 0 ? { ...segment, startSec: 0.5 } : segment))
    expect(computeTranscriptContentHash(changed)).not.toBe(computeTranscriptContentHash(segments))
  })

  it('rejects oversized transcripts at the validator', () => {
    const tooMany = Array.from({ length: 5001 }, (_, index) => ({ role: 'caller', startSec: index, text: 'x' }))
    expect(() => recordTranscriptSchema.parse(recordInput({ segments: tooMany }))).toThrow()
    expect(() => recordTranscriptSchema.parse(recordInput({
      segments: [{ role: 'caller', startSec: 0, text: 'x'.repeat(10001) }],
    }))).toThrow()
  })
})

describe('transcript encryption fail-closed guard', () => {
  const originalEncryptionFlag = process.env.TENANT_DATA_ENCRYPTION

  afterEach(() => {
    if (originalEncryptionFlag === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalEncryptionFlag
  })

  it('fails closed when an encrypted tenant is missing the transcript encryption map and cannot materialize it', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const { em, versions } = createFakeEm()
    const encryptionService = {
      getEncryptedFieldNames: jest.fn(async (entityId: string) => {
        if (entityId === 'phone_calls:phone_call') return ['raw_snapshot', 'provider_facts', 'recording_url']
        return []
      }),
      invalidateMap: jest.fn(async () => undefined),
    }
    const ctx = {
      container: {
        resolve: (name: string) => {
          if (name === 'em') return em
          if (name === 'tenantEncryptionService') return encryptionService
          throw new Error(`[internal] unexpected dependency: ${name}`)
        },
      } as never,
      auth: { sub: userId, tenantId, orgId: organizationId } as never,
      organizationScope: null,
      selectedOrganizationId: organizationId,
      organizationIds: [organizationId],
    }

    await expect(recordTranscriptCommand.execute(recordInput(), ctx)).rejects.toMatchObject({ status: 503 })
    expect(versions).toHaveLength(0)
  })
})
