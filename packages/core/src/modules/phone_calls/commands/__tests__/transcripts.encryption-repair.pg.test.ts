/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { Pool, type PoolClient } from 'pg'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { PhoneCall, PhoneCallTranscriptVersion } from '../../data/entities'

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/phone_calls/events', () => ({
  emitPhoneCallsEvent: jest.fn(async () => undefined),
}))

import { recordTranscriptCommand } from '../transcripts'

const postgresUrl = process.env.OM_ENCRYPTION_BACKFILL_PG_URL
const describePostgres = postgresUrl ? describe : describe.skip

const TRANSCRIPT_ENTITY_ID = 'phone_calls:phone_call_transcript_version'
const PHONE_CALL_ENTITY_ID = 'phone_calls:phone_call'

type MapRow = {
  id: string
  entity_id: string
  tenant_id: string | null
  organization_id: string | null
  fields_json: Array<{ field: string; hashField?: string | null }> | null
  is_active: boolean
  deleted_at: Date | null
}

describePostgres('phone_calls.transcript.record encryption map repair against PostgreSQL', () => {
  let pool: Pool
  let client: PoolClient
  let tenantId: string
  let organizationId: string
  let phoneCallId: string
  let userId: string
  const originalEncryptionFlag = process.env.TENANT_DATA_ENCRYPTION

  beforeAll(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    pool = new Pool({
      connectionString: postgresUrl,
      max: 1,
      connectionTimeoutMillis: 5_000,
      query_timeout: 10_000,
    })
  })

  beforeEach(async () => {
    tenantId = randomUUID()
    organizationId = randomUUID()
    phoneCallId = randomUUID()
    userId = randomUUID()
    client = await pool.connect()
    await client.query('BEGIN')
    const schema = `transcript_enc_repair_${randomUUID().replaceAll('-', '')}`
    await client.query(`CREATE SCHEMA "${schema}"`)
    await client.query(`SET LOCAL search_path TO "${schema}"`)
    await client.query('SET LOCAL statement_timeout = 5000')
    await client.query(`CREATE TABLE encryption_maps (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      entity_id text NOT NULL,
      tenant_id uuid,
      organization_id uuid,
      fields_json jsonb,
      is_active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      deleted_at timestamptz
    )`)
    await client.query(`CREATE UNIQUE INDEX encryption_maps_scope_unique
      ON encryption_maps (entity_id, tenant_id, organization_id)
      NULLS NOT DISTINCT WHERE deleted_at IS NULL`)
  })

  afterEach(async () => {
    if (client) {
      await client.query('ROLLBACK')
      client.release()
    }
  })

  afterAll(async () => {
    await pool.end()
    if (originalEncryptionFlag === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalEncryptionFlag
  })

  function createPgBackedHarness() {
    const calls: Array<Record<string, unknown> & { id: string }> = [
      {
        id: phoneCallId,
        tenantId,
        organizationId,
        deletedAt: null,
        activeTranscriptVersionId: null,
        __entity: PhoneCall,
      },
    ]
    const versions: Array<Record<string, unknown> & { id: string }> = []
    const pending: Array<Record<string, unknown> & { id: string }> = []

    const execute = async (statement: string, params: readonly unknown[] = []) => {
      let idx = 0
      const sql = statement.replace(/\?/g, () => `$${++idx}`)
      return (await client.query(sql, [...params])).rows
    }

    const em: Record<string, unknown> = {
      fork() {
        return em
      },
      execute,
      getConnection() {
        return { execute }
      },
      async transactional(cb: (trx: typeof em) => Promise<unknown>) {
        return cb(em)
      },
      async findOne(entity: unknown, where: Record<string, unknown>) {
        const list = entity === PhoneCall ? calls : entity === PhoneCallTranscriptVersion ? versions : []
        return list.find((row) => Object.entries(where).every(([k, v]) => (v === null ? row[k] == null : row[k] === v))) ?? null
      },
      async find(entity: unknown, where: Record<string, unknown>) {
        if (entity !== PhoneCallTranscriptVersion) return []
        return versions.filter((row) => Object.entries(where).every(([k, v]) => (v === null ? row[k] == null : row[k] === v)))
      },
      create(entity: unknown, data: Record<string, unknown>) {
        return { id: randomUUID(), deletedAt: null, __entity: entity, ...data }
      },
      persist(row: Record<string, unknown> & { id: string }) {
        pending.push(row)
      },
      async begin() {},
      async commit() {},
      async rollback() {},
    }

    const encryptionService = new TenantDataEncryptionService(em as unknown as EntityManager, {
      kms: {
        isHealthy: () => true,
        getTenantDek: async (targetTenantId) => ({
          tenantId: targetTenantId,
          key: Buffer.alloc(32, 9).toString('base64'),
          fetchedAt: Date.now(),
        }),
        createTenantDek: async () => null,
      },
    })

    em.flush = async () => {
      while (pending.length) {
        const row = pending.shift()!
        if (row.__entity === PhoneCallTranscriptVersion && !versions.includes(row)) {
          const encrypted = await encryptionService.encryptEntityPayload(
            TRANSCRIPT_ENTITY_ID,
            {
              language: row.language,
              segments: row.segments,
              text: row.text,
              metadata: row.metadata,
            },
            tenantId,
            organizationId,
            { em: em as unknown as EntityManager },
          )
          Object.assign(row, encrypted)
          versions.push(row)
        }
      }
    }

    const ctx = {
      container: {
        hasRegistration: (name: string) => name === 'em' || name === 'tenantEncryptionService',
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

    return { em, encryptionService, ctx, versions }
  }

  test.each(['organization', 'tenant'] as const)(
    'repairs partial custom %s transcript map in PostgreSQL without dropping custom fields or shadowing tenant inheritance',
    async (scopeKind) => {
      const targetOrgId = scopeKind === 'organization' ? organizationId : null
      await client.query(
        `INSERT INTO encryption_maps (entity_id, tenant_id, organization_id, fields_json, is_active)
         VALUES ($1, $2, $3, $4::jsonb, true), ($5, $2, $3, $6::jsonb, true)`,
        [
          PHONE_CALL_ENTITY_ID,
          tenantId,
          targetOrgId,
          JSON.stringify([{ field: 'raw_snapshot' }, { field: 'provider_facts' }, { field: 'recording_url' }]),
          TRANSCRIPT_ENTITY_ID,
          JSON.stringify([
            { field: 'language', hashField: 'language_hash' },
            { field: 'segments', hashField: 'segments_hash' },
            { field: 'text' },
          ]),
        ],
      )

      const { em, encryptionService, ctx, versions } = createPgBackedHarness()

      const legacyCiphertext = await encryptionService.encryptEntityPayload(
        TRANSCRIPT_ENTITY_ID,
        { language: 'pl-PL', segments: [{ text: 'Earlier call' }], text: 'Earlier call', metadata: { before: true } },
        tenantId,
        organizationId,
        { em: em as unknown as EntityManager },
      )
      expect(isEncryptedPayloadShape(legacyCiphertext.language)).toBe(true)

      const result = await recordTranscriptCommand.execute(
        {
          tenantId,
          organizationId,
          phoneCallId,
          providerKey: 'voice-agent',
          language: 'fr-FR',
          segments: [{ role: 'caller', startSec: 0, text: 'Secret transcript line' }],
          metadata: { providerSecret: 'classified' },
        },
        ctx,
      )
      expect(result.created).toBe(true)

      const rows = (
        await client.query<MapRow>(
          `SELECT id, entity_id, tenant_id, organization_id, fields_json, is_active, deleted_at
           FROM encryption_maps
           WHERE entity_id = $1 AND deleted_at IS NULL
           ORDER BY organization_id NULLS FIRST`,
          [TRANSCRIPT_ENTITY_ID],
        )
      ).rows

      expect(rows).toHaveLength(1)
      expect(rows[0].organization_id).toBe(targetOrgId)
      expect(rows[0].fields_json).toEqual([
        { field: 'language', hashField: 'language_hash' },
        { field: 'segments', hashField: 'segments_hash' },
        { field: 'text' },
        { field: 'metadata' },
      ])

      const decryptedLegacy = await encryptionService.decryptEntityPayload(
        TRANSCRIPT_ENTITY_ID,
        legacyCiphertext,
        tenantId,
        organizationId,
        { em: em as unknown as EntityManager },
      )
      expect(decryptedLegacy.language).toBe('pl-PL')
      expect(decryptedLegacy.text).toBe('Earlier call')

      expect(versions).toHaveLength(1)
      expect(isEncryptedPayloadShape(versions[0].language)).toBe(true)
      expect(isEncryptedPayloadShape(versions[0].segments)).toBe(true)
      expect(isEncryptedPayloadShape(versions[0].text)).toBe(true)
      expect(isEncryptedPayloadShape(versions[0].metadata)).toBe(true)

      const decryptedNew = await encryptionService.decryptEntityPayload(
        TRANSCRIPT_ENTITY_ID,
        {
          language: versions[0].language,
          segments: versions[0].segments,
          text: versions[0].text,
          metadata: versions[0].metadata,
        },
        tenantId,
        organizationId,
        { em: em as unknown as EntityManager },
      )
      expect(decryptedNew.language).toBe('fr-FR')
      expect(JSON.parse(String(decryptedNew.metadata))).toEqual({ providerSecret: 'classified' })
    },
  )

  it('materializes missing transcript map for an encrypted tenant without losing active global rules', async () => {
    await client.query(
      `INSERT INTO encryption_maps (entity_id, tenant_id, organization_id, fields_json, is_active)
       VALUES ($1, $2, $3, $4::jsonb, true), ($5, null, null, $6::jsonb, true)`,
      [
        PHONE_CALL_ENTITY_ID,
        tenantId,
        organizationId,
        JSON.stringify([{ field: 'raw_snapshot' }]),
        TRANSCRIPT_ENTITY_ID,
        JSON.stringify([{ field: 'language', hashField: 'global_lang_hash' }]),
      ],
    )

    const { ctx } = createPgBackedHarness()
    const result = await recordTranscriptCommand.execute(
      {
        tenantId,
        organizationId,
        phoneCallId,
        providerKey: 'voice-agent',
        language: 'es-ES',
        segments: [{ role: 'caller', startSec: 0, text: 'Global rule preserved' }],
        metadata: { ok: true },
      },
      ctx,
    )
    expect(result.created).toBe(true)

    const orgRows = (
      await client.query<MapRow>(
        `SELECT id, entity_id, tenant_id, organization_id, fields_json, is_active, deleted_at
         FROM encryption_maps
         WHERE entity_id = $1 AND tenant_id = $2 AND organization_id = $3 AND deleted_at IS NULL`,
        [TRANSCRIPT_ENTITY_ID, tenantId, organizationId],
      )
    ).rows
    expect(orgRows).toHaveLength(1)
    expect(orgRows[0].fields_json).toEqual([
      { field: 'language', hashField: 'global_lang_hash' },
      { field: 'segments' },
      { field: 'text' },
      { field: 'metadata' },
    ])
  })
})
