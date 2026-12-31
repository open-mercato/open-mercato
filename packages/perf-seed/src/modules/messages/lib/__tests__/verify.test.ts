const findWithDecryptionMock = jest.fn()
const countScopedRowsMock = jest.fn()
const selectRowsByIdsMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/shared/lib/perfSeed', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/perfSeed')
  return {
    ...actual,
    countScopedRows: (...args: unknown[]) => countScopedRowsMock(...args),
    selectRowsByIds: (...args: unknown[]) => selectRowsByIdsMock(...args),
  }
})

import { createHash } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { PerfSeedDb } from '@open-mercato/shared/lib/perfSeed'
import { Message, MessageExternalParticipant } from '@open-mercato/core/modules/messages/data/entities'
import { buildBatch, parseAnchorDate, planThread } from '../generator'
import { PERF_PROFILES } from '../profile'
import { batchCounts } from '../run'
import { emptyManifestCounts, type GeneratorContext, type MessageSeedTable } from '../types'
import { captureTableCounts, sampleThreadIndices, verifySeed } from '../verify'

const SCOPE = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

const OWNERS = [
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
]

const ORIGINAL_ENCRYPTION = process.env.TENANT_DATA_ENCRYPTION

function makeCtx(): GeneratorContext {
  return {
    profile: PERF_PROFILES['perf-v1'],
    tier: 'XS',
    seed: 42,
    anchor: parseAnchorDate('2026-11-26'),
    scope: SCOPE,
    threadCount: 12,
    refs: { owners: OWNERS },
    hashToken: (raw) => createHash('sha256').update(raw).digest('hex'),
  }
}

beforeEach(() => {
  findWithDecryptionMock.mockReset()
  countScopedRowsMock.mockReset()
  selectRowsByIdsMock.mockReset()
})

afterEach(() => {
  if (ORIGINAL_ENCRYPTION === undefined) delete process.env.TENANT_DATA_ENCRYPTION
  else process.env.TENANT_DATA_ENCRYPTION = ORIGINAL_ENCRYPTION
})

describe('messages perfSeed verify', () => {
  it('uses tenant scope for tenant-only tables and parent predicates for child tables without scope columns', async () => {
    countScopedRowsMock.mockResolvedValue(0)
    await captureTableCounts({} as PerfSeedDb, SCOPE, null)

    const calls = new Map(
      countScopedRowsMock.mock.calls.map((call) => [call[1] as MessageSeedTable, call[3] as Record<string, unknown>]),
    )
    expect(calls.get('messages')).toMatchObject({ scopeMode: 'org' })
    expect(calls.get('message_channel_inbox_states')).toMatchObject({
      scopeMode: 'org',
      includeDeleted: true,
    })
    expect(calls.get('message_recipients')).toHaveProperty('predicate')
    expect(calls.get('message_objects')).toHaveProperty('predicate')
    expect(calls.get('message_access_tokens')).toHaveProperty('predicate')
    expect(calls.get('message_external_recipient_days')).toMatchObject({ scopeMode: 'tenant' })
    expect(calls.get('message_external_email_windows')).toMatchObject({ scopeMode: 'tenant' })
  })

  it('passes when counts, decrypted jsonb/text round-trips, and ciphertext at rest all match', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const dek = generateDek()
    const ctx = makeCtx()
    const batch = buildBatch(ctx, 0, ctx.threadCount)
    const expected = batchCounts(batch)
    const baseline = emptyManifestCounts()

    countScopedRowsMock.mockImplementation(async (_db: unknown, table: MessageSeedTable) => expected[table])

    findWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === Message) {
        return batch.rows.messages.map((row) => ({
          id: row.id,
          type: row.type,
          status: row.status,
          priority: row.priority,
          subject: row.subject,
          body: row.body,
          externalEmail: row.external_email,
          externalName: row.external_name,
          actionData: row.action_data ? JSON.parse(String(row.action_data)) : null,
          actionResult: row.action_result ? JSON.parse(String(row.action_result)) : null,
        }))
      }
      if (entity === MessageExternalParticipant) {
        return batch.rows.message_external_participants.map((row) => ({
          id: row.id,
          role: row.role,
          email: row.email,
          name: row.name,
          deliveryStatus: row.delivery_status,
        }))
      }
      return []
    })

    const seal = (value: unknown) =>
      value === null || value === undefined ? null : encryptWithAesGcm(String(value), dek).value

    selectRowsByIdsMock.mockImplementation(async (_db: unknown, table: string) => {
      if (table === 'messages') {
        return batch.rows.messages.map((row) => ({
          ...row,
          subject: seal(row.subject),
          body: seal(row.body),
          external_email: seal(row.external_email),
          external_name: seal(row.external_name),
          action_data: seal(row.action_data),
          action_result: seal(row.action_result),
        }))
      }
      return batch.rows.message_external_participants.map((row) => ({
        ...row,
        email: seal(row.email),
        name: seal(row.name),
      }))
    })

    const service = {
      getEncryptedFieldNames: jest.fn(async (entityId: string) =>
        entityId === 'messages:message'
          ? ['subject', 'body', 'external_email', 'external_name', 'action_data', 'action_result']
          : ['email', 'name'],
      ),
    } as unknown as TenantDataEncryptionService

    const result = await verifySeed({
      ctx,
      db: {} as PerfSeedDb,
      em: {} as EntityManager,
      service,
      expected,
      baseline,
    })

    expect(result.ok).toBe(true)
    expect(result.failures).toEqual([])
    expect(result.checked.counts).toBe(9)
    expect(result.checked.rows).toBe(
      batch.rows.messages.length + batch.rows.message_external_participants.length,
    )
  })

  it('reports count mismatches and plaintext stored at rest when encryption is enabled', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const ctx = makeCtx()
    const batch = buildBatch(ctx, 0, ctx.threadCount)
    const expected = batchCounts(batch)
    const baseline = emptyManifestCounts()

    countScopedRowsMock.mockImplementation(async (_db: unknown, table: MessageSeedTable) =>
      table === 'messages' ? expected[table] - 1 : expected[table],
    )

    findWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === Message) {
        return batch.rows.messages.map((row) => ({
          id: row.id,
          type: row.type,
          status: row.status,
          priority: row.priority,
          subject: row.subject,
          body: row.body,
          externalEmail: row.external_email,
          externalName: row.external_name,
          actionData: row.action_data,
          actionResult: row.action_result,
        }))
      }
      return batch.rows.message_external_participants.map((row) => ({
        id: row.id,
        role: row.role,
        email: row.email,
        name: row.name,
        deliveryStatus: row.delivery_status,
      }))
    })

    // Return plaintext raw rows while encryption is enabled
    selectRowsByIdsMock.mockImplementation(async (_db: unknown, table: string) =>
      table === 'messages' ? batch.rows.messages : batch.rows.message_external_participants,
    )

    const service = {
      getEncryptedFieldNames: jest.fn(async (entityId: string) =>
        entityId === 'messages:message' ? ['subject', 'action_data'] : ['email'],
      ),
    } as unknown as TenantDataEncryptionService

    const result = await verifySeed({
      ctx,
      db: {} as PerfSeedDb,
      em: {} as EntityManager,
      service,
      expected,
      baseline,
    })

    expect(result.ok).toBe(false)
    expect(result.failures.some((line) => line.includes('count messages:'))).toBe(true)
    expect(result.failures.some((line) => line.includes('messages.subject: stored as plaintext'))).toBe(
      true,
    )
    expect(result.failures.some((line) => line.includes('messages.action_data: stored as plaintext'))).toBe(
      true,
    )
    expect(
      result.failures.some((line) =>
        line.includes('message_external_participants.email: stored as plaintext'),
      ),
    ).toBe(true)
  })

  it('sampleThreadIndices stratifies across channel modes and message types on Tiers XS/S/M/L', () => {
    const ctx = makeCtx()
    for (const tierCount of [250, 2_500, 15_000, 50_000]) {
      const sampled = sampleThreadIndices(tierCount, 50)
      expect(sampled).toHaveLength(50)
      const plans = sampled.map((threadIndex) => planThread(ctx, threadIndex))
      const channelModes = new Set(plans.map((plan) => plan.channelMode))
      const messageTypes = new Set(plans.map((plan) => plan.messageType))
      expect(channelModes.has('internal')).toBe(true)
      expect(channelModes.has('internal_with_email')).toBe(true)
      expect(channelModes.has('public_outbound')).toBe(true)
      expect(channelModes.has('public_inbound_channel')).toBe(true)
      expect(messageTypes.has('default')).toBe(true)
      expect(messageTypes.has('messages.defaultWithObjects')).toBe(true)
      expect(plans.some((plan) => plan.hasExternalParticipants)).toBe(true)
    }
  })
})
