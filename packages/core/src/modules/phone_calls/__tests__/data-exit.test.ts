import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
  type DataExitContext,
} from '@open-mercato/shared/modules/data-exit'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import phoneCallsDataExit from '../data-exit'
import phoneCallsEncryptionMaps from '../encryption'
import phoneCallsPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

type SnapshotTable = {
  name: string
  columns: Record<string, { type: string }>
}

function toSnake(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .replace(/__+/g, '_')
    .toLowerCase()
}

function loadPhoneCallsOrmAndSnapshot() {
  const entitiesPath = path.resolve(__dirname, '../data/entities.ts')
  const snapshotPath = path.resolve(__dirname, '../migrations/.snapshot-open-mercato.json')
  const src = fs.readFileSync(entitiesPath, 'utf8')
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as { tables: SnapshotTable[] }
  const snapshotByTable = new Map(snapshot.tables.map((table) => [table.name, table]))

  const entityRe = /@Entity\(\{\s*tableName:\s*['"]([^'"]+)['"]\s*\}\)[\s\S]*?export class (\w+)/g
  const entities: Array<{ entityId: string; className: string; tableName: string; table: SnapshotTable }> = []
  let match: RegExpExecArray | null
  while ((match = entityRe.exec(src)) !== null) {
    const [, tableName, className] = match
    const table = snapshotByTable.get(tableName)
    if (!table) {
      throw new Error(`Missing migration snapshot table for ${className} (${tableName})`)
    }
    entities.push({
      entityId: `phone_calls:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

function createEncryptionService() {
  const key = crypto.randomBytes(32).toString('base64')
  const em = {
    execute: jest.fn(async (sql: string, params: unknown[] = []) => {
      const entityId = /entity_id = \?/.test(sql) ? params[0] : null
      return phoneCallsEncryptionMaps
        .filter((entry) => entityId === null || entry.entityId === entityId)
        .map((entry) => ({ entity_id: entry.entityId, fields_json: entry.fields }))
    }),
  }
  const kms: KmsService = {
    isHealthy: () => true,
    getTenantDek: async (tenantId) => ({ tenantId, key, fetchedAt: Date.now() }),
    createTenantDek: async (tenantId) => ({ tenantId, key, fetchedAt: Date.now() }),
  }
  return new TenantDataEncryptionService(em as never, { kms })
}

function createEnumeratorContext(
  execute: jest.Mock,
  scope: { tenantId: string; organizationId: string | null } = { tenantId: TENANT_ID, organizationId: ORG_ID },
  signal: AbortSignal = new AbortController().signal,
): DataExitContext {
  return {
    scope,
    mode: 'plain',
    cursor: null,
    em: { getConnection: () => ({ execute }) } as never,
    container: {} as never,
    signal,
    readRows: jest.fn(),
  }
}

describe('phone_calls data-exit GDPR return declaration', () => {
  const previousEnabled = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(() => {
    if (previousEnabled === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = previousEnabled
  })

  it('validates against the shared Data Exit contract and preserves standard Data Exit and erasure registration', () => {
    const validated = validateDataExitDeclaration('phone_calls', phoneCallsDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'phone_calls', declaration: phoneCallsDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('phone_calls')

    expect(validated.strategies).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects?.map((source) => source.id)).toEqual([
      'phone_calls.provider_recordings',
    ])

    expect(phoneCallsPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'phone_calls.calls',
        handler: 'phoneCallsPrivacyHandler',
        capabilities: ['export', 'erase'],
      }),
      expect.objectContaining({
        id: 'phone_calls.transcripts',
        handler: 'phoneCallsTranscriptPrivacyHandler',
        capabilities: ['export'],
      }),
    ])
  })

  it('covers 100% of phone_calls ORM entities and migration snapshot tables with safe columns', () => {
    const { entities, snapshotTables } = loadPhoneCallsOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(3)

    const declaredEntities = phoneCallsDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual(entities.map((entry) => entry.entityId).sort())

    for (const entry of entities) {
      const physicalColumns = new Set(Object.keys(entry.table.columns))
      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(field).not.toBe('recording_url')
        expect(field).not.toBe('raw_snapshot')
        expect(field).not.toBe('provider_facts')
        expect(field).not.toBe('metadata')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toMatch(/^jsonb?$/)
      }
    }
  })

  it('projects decrypted phone_call and participant fields while omitting recording_url tokens, raw_snapshot, provider_facts, metadata, and tenant_id', async () => {
    const encryption = createEncryptionService()

    const encryptedCall = await encryption.encryptEntityPayload(
      'phone_calls:phone_call',
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        provider_key: 'tillio',
        integration_id: 'tillio-prod',
        external_call_id: 'call-ext-42',
        external_conversation_id: 'conv-ext-9',
        direction: 'inbound',
        status: 'completed',
        started_at: '2026-12-10T10:00:00.000Z',
        answered_at: '2026-12-10T10:00:04.000Z',
        ended_at: '2026-12-10T10:03:04.000Z',
        duration_seconds: 180,
        recording_url: 'https://recordings.example.com/call-42.wav?token=MUST_NOT_LEAK',
        recording_attachment_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        active_transcript_version_id: null,
        active_summary_version_id: null,
        communication_projection_id: null,
        provider_facts: { queue: 'vip', secretHeader: 'x' },
        raw_snapshot: { caller: '+48123456789', recording_token: 'secret' },
        ingest_status: 'complete',
        last_ingested_at: '2026-12-10T10:04:00.000Z',
        created_at: '2026-12-10T10:04:00.000Z',
        updated_at: '2026-12-10T10:04:00.000Z',
        deleted_at: null,
      },
      TENANT_ID,
      ORG_ID,
    )
    expect(isEncryptedPayloadShape(encryptedCall.recording_url)).toBe(true)

    const decryptedCall = await encryption.decryptEntityPayload(
      'phone_calls:phone_call',
      encryptedCall,
      TENANT_ID,
      ORG_ID,
    )
    const callProjected = projectGdprReturnRecord(
      decryptedCall,
      phoneCallsDataExit.gdprReturn!.entities!['phone_calls:phone_call'],
    )
    expect(callProjected.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      organization_id: ORG_ID,
      provider_key: 'tillio',
      integration_id: 'tillio-prod',
      external_call_id: 'call-ext-42',
      external_conversation_id: 'conv-ext-9',
      direction: 'inbound',
      status: 'completed',
      started_at: '2026-12-10T10:00:00.000Z',
      answered_at: '2026-12-10T10:00:04.000Z',
      ended_at: '2026-12-10T10:03:04.000Z',
      duration_seconds: 180,
      recording_attachment_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
      active_transcript_version_id: null,
      active_summary_version_id: null,
      communication_projection_id: null,
      ingest_status: 'complete',
      last_ingested_at: '2026-12-10T10:04:00.000Z',
      created_at: '2026-12-10T10:04:00.000Z',
      updated_at: '2026-12-10T10:04:00.000Z',
      deleted_at: null,
    })
    expect(callProjected.omittedFields).toEqual([
      'provider_facts',
      'raw_snapshot',
      'recording_url',
      'tenant_id',
    ])

    const encryptedParticipant = await encryption.encryptEntityPayload(
      'phone_calls:phone_call_participant',
      {
        id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        phone_call_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        provider_participant_id: 'p-1',
        role: 'caller',
        phone_number: '+48123456789',
        display_name: 'Jan Kowalski',
        email: 'jan@example.com',
        metadata: { personId: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1', rawProviderSip: 'sip:secret@pbx' },
        created_at: '2026-12-10T10:04:00.000Z',
        updated_at: '2026-12-10T10:04:00.000Z',
      },
      TENANT_ID,
      ORG_ID,
    )
    expect(isEncryptedPayloadShape(encryptedParticipant.phone_number)).toBe(true)
    expect(isEncryptedPayloadShape(encryptedParticipant.display_name)).toBe(true)
    expect(isEncryptedPayloadShape(encryptedParticipant.email)).toBe(true)

    const decryptedParticipant = await encryption.decryptEntityPayload(
      'phone_calls:phone_call_participant',
      encryptedParticipant,
      TENANT_ID,
      ORG_ID,
    )
    const participantProjected = projectGdprReturnRecord(
      decryptedParticipant,
      phoneCallsDataExit.gdprReturn!.entities!['phone_calls:phone_call_participant'],
    )
    expect(participantProjected.projected).toEqual({
      id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
      organization_id: ORG_ID,
      phone_call_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      provider_participant_id: 'p-1',
      role: 'caller',
      phone_number: '+48123456789',
      display_name: 'Jan Kowalski',
      email: 'jan@example.com',
      created_at: '2026-12-10T10:04:00.000Z',
      updated_at: '2026-12-10T10:04:00.000Z',
    })
    expect(participantProjected.omittedFields).toEqual(['metadata', 'tenant_id'])
  })

  it('returns empty refs when all calls are mirrored or have no remote recording_url, and surfaces unresolved when unmirrored provider recordings exist', async () => {
    const source = phoneCallsDataExit.gdprReturn!.externalObjects![0]
    expect(source.id).toBe('phone_calls.provider_recordings')

    const orgExec = jest.fn(async () => [{ count: '0' }])
    const orgRefs = await source.enumerate(createEnumeratorContext(orgExec, { tenantId: TENANT_ID, organizationId: ORG_ID }))
    expect(orgRefs).toEqual([])
    expect(orgExec).toHaveBeenCalledWith(
      expect.stringContaining('where "tenant_id" = ? and "organization_id" = ? and "recording_url" is not null'),
      [TENANT_ID, ORG_ID],
    )

    const tenantExec = jest.fn(async () => [{ count: 0 }])
    const tenantRefs = await source.enumerate(createEnumeratorContext(tenantExec, { tenantId: TENANT_ID, organizationId: null }))
    expect(tenantRefs).toEqual([])
    expect(tenantExec).toHaveBeenCalledWith(
      expect.stringContaining('where "tenant_id" = ? and "recording_url" is not null'),
      [TENANT_ID],
    )

    const unresolvedExec = jest.fn(async () => [{ count: '2' }])
    await expect(
      source.enumerate(createEnumeratorContext(unresolvedExec, { tenantId: TENANT_ID, organizationId: ORG_ID })),
    ).rejects.toThrow('[internal] phone_calls_provider_recordings_unresolved')

    await expect(
      source.enumerate(createEnumeratorContext(jest.fn(), { tenantId: 'not-a-uuid', organizationId: ORG_ID })),
    ).rejects.toThrow('[internal] phone_calls_provider_recordings_invalid_scope')

    const aborted = new AbortController()
    aborted.abort()
    await expect(
      source.enumerate(createEnumeratorContext(jest.fn(), { tenantId: TENANT_ID, organizationId: ORG_ID }, aborted.signal)),
    ).rejects.toThrow('[internal] phone_calls_provider_recordings_aborted')
  })
})
